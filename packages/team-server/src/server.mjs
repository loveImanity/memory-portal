import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {MemoryStore, projectAdminCard, TEAM_FORMAT} from './store.mjs';
import {MemoryError, check, declaredActorId, exact, id, object, validateEntity} from './domain.mjs';
import {openFormat} from './format.mjs';
import {openTokenRegistry} from './token-registry.mjs';
import {createAdminHandler} from './admin-api.mjs';
import {localEmbedding} from './local-embedding.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const MAX_BODY = 65536;
const MAX_RESPONSE = 1024 * 1024;
const REGISTRATION_DISABLED = '当前已关闭自动注册，请联系team-server管理员获取访问凭证';

function status(error) {
  if (error.code === 'unauthorized') return 401;
  if (error.code === 'forbidden' || error.code === 'registration_disabled' || error.code === 'blocked') return 403;
  if (error.code === 'not_found') return 404;
  if (error.code === 'unsupported_protocol') return 410;
  if (error.code === 'too_large') return 413;
  if (error.code === 'registration_rate_limit') return 429;
  if (/conflict/.test(error.code ?? '')) return 409;
  return error instanceof MemoryError ? 400 : 500;
}

async function readJson(req, max) {
  check(req.headers['content-type']?.split(';')[0].trim().toLowerCase() === 'application/json', 'invalid_content_type');
  check(Number(req.headers['content-length'] ?? 0) <= max, 'too_large');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    check(size <= max, 'too_large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new MemoryError('invalid_json');
  }
}

// Rebuild the in-memory catalog once from existing v4 team metadata, not card bodies.
function existingScopes(dataDir) {
  const files = readdirSync(dataDir, {withFileTypes: true})
    .filter(f => f.isFile() && /^[a-f0-9]{64}\.sqlite$/.test(f.name));
  check(files.length <= 4096, 'too_large');
  const scopes = new Map();
  for (const file of files) {
    let db;
    try {
      db = new DatabaseSync(join(dataDir, file.name), {readOnly: true});
      const format = db.prepare("SELECT value FROM meta WHERE key='format'").get()?.value;
      if (format !== TEAM_FORMAT) continue;
      const {kind, teamId, projectId} = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='scope'").get().value);
      id(teamId);
      id(projectId);
      const key = teamId + '\0' + projectId;
      if (kind === 'team' && file.name === hash(key) + '.sqlite') scopes.set(key, {teamId, projectId});
    } catch {
      /* Ignore foreign or unreadable partitions. */
    } finally {
      db?.close();
    }
  }
  return scopes;
}

export function createTeamServer({
  dataDir,
  tokens = [],
  allowRegistration = true,
  allowAnonymous = false,
  admin,
  embedding = localEmbedding,
}) {
  check(typeof allowRegistration === 'boolean', 'invalid_registration_setting');
  check(typeof allowAnonymous === 'boolean', 'invalid_anonymous_setting');
  // Validate or initialize the dedicated v4 directory before opening any SQLite file.
  openFormat(dataDir, 'team');

  const stores = new Map();
  const recovery = new Map();
  const lifetime = new AbortController();
  let scopes;

  // Lazy recovery yields between bounded batches, at most three passes per revision.
  function recover(store) {
    let state = recovery.get(store);
    if (!state) {
      state = {cursor: '', passes: 0};
      recovery.set(store, state);
    }
    if (closed || state.running) return;
    if (state.revision !== store.revision) {
      state.cursor = '';
      state.passes = 0;
      state.done = false;
      state.revision = store.revision;
    }
    if (state.done || state.passes >= 3) return;
    state.running = (async () => {
      while (!closed && !state.done && state.passes < 3) {
        try {
          const result = await store.backfill(embedding, {limit: 20, cursor: state.cursor, signal: lifetime.signal});
          state.cursor = result.cursor ?? '';
          if (result.cursor === null) state.passes++;
          state.done = !result.incomplete;
        } catch {
          state.passes++;
          state.cursor = '';
        }
        if (!closed && !state.done && state.passes < 3) await yieldTurn();
      }
    })().finally(() => {
      state.running = undefined;
    });
  }

  function projects(body) {
    exact(body, ['teamId', 'after', 'limit']);
    const {teamId, after, limit = 100} = body;
    id(teamId);
    if (after !== undefined) id(after);
    check(Number.isSafeInteger(limit) && limit > 0 && limit <= 100, 'invalid_limit');
    scopes ??= existingScopes(dataDir);
    const names = [...scopes.values()]
      .filter(s => s.teamId === teamId && (!after || s.projectId > after))
      .map(s => s.projectId)
      .sort();
    return {ok: true, projects: names.slice(0, limit), next: names.length > limit ? names[limit - 1] : null};
  }

  function getStore(teamId, projectId) {
    const key = teamId + '\0' + projectId;
    if (!stores.has(key)) {
      stores.set(key, new MemoryStore({filename: join(dataDir, hash(key) + '.sqlite'), scope: {kind: 'team', teamId, projectId}}));
    }
    scopes?.set(key, {teamId, projectId});
    return stores.get(key);
  }

  const dispatchAdmin = createAdminHandler({
    admin,
    getStore: (...scope) => {
      const store = getStore(...scope);
      const state = recovery.get(store);
      if (state) {
        state.done = false;
        state.passes = 0;
        state.cursor = '';
        state.revision = undefined;
      }
      return store;
    },
    projectCard: projectAdminCard,
  });

  const credentials = openTokenRegistry(dataDir, tokens, dispatchAdmin.credentialDigests);
  let credits = 60;
  let last = performance.now();
  let closed = false;

  const server = createServer(async (req, res) => {
    if (await dispatchAdmin(req, res)) return;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    const disconnected = new AbortController();
    const cancelRequest = () => disconnected.abort(new MemoryError('request_aborted'));
    const responseClosed = () => {
      if (!res.writableFinished) cancelRequest();
    };
    req.once('aborted', cancelRequest);
    res.once('close', responseClosed);
    if (req.aborted || res.destroyed) cancelRequest();
    const requestSignal = AbortSignal.any([lifetime.signal, disconnected.signal]);
    try {
      if (/^\/v3(?:\/|\?|$)/.test(req.url ?? '')) {
        throw new MemoryError('unsupported_protocol');
      }
      check(req.method === 'POST' && ['/v4', '/v4/register', '/v4/access', '/v4/projects'].includes(req.url), 'invalid_request');
      check(req.headers.origin === undefined, 'forbidden');
      if (req.url === '/v4/access') {
        exact(await readJson(req, 1024), []);
        res.end(JSON.stringify({ok: true, anonymous: allowAnonymous}));
        return;
      }
      if (req.url === '/v4/register') {
        check(allowRegistration, 'registration_disabled');
        exact(await readJson(req, 1024), []);
        const now = performance.now();
        credits = Math.min(60, credits + (now - last) / 1000);
        last = now;
        check(credits >= 1, 'registration_rate_limit');
        credits--;
        const token = credentials.issue();
        res.statusCode = 201;
        res.end(JSON.stringify({ok: true, token}));
        return;
      }
      const authorization = req.headers.authorization ?? '';
      const declared = allowAnonymous && req.headers.authorization === undefined;
      const receiptId = authorization.startsWith('Bearer ') ? credentials.authenticate(authorization.slice(7)) : undefined;
      check(declared || receiptId, 'unauthorized');
      const catalog = req.url === '/v4/projects';
      const body = await readJson(req, catalog ? 1024 : MAX_BODY);
      let actor = {id: receiptId, type: 'member'};
      if (declared) {
        const username = body?.username;
        actor = {id: declaredActorId(username), type: 'declared', username};
        delete body.username; // Authenticated requests still reject this field via exact().
      }
      if (catalog) {
        res.end(JSON.stringify(projects(body)));
        return;
      }
      exact(body, ['teamId', 'projectId', 'operation', 'input']);
      id(body.teamId);
      id(body.projectId);
      check(object(body.input), 'invalid_input');
      check(['facts', 'status', 'browse', 'search', 'semanticSearch', 'detail', 'execute'].includes(body.operation), 'invalid_operation');
      check(!closed, 'server_closed');
      check(declared || credentials.authenticate(authorization.slice(7)) === receiptId, 'unauthorized');
      const store = getStore(body.teamId, body.projectId);
      recover(store);

      let result;
      switch (body.operation) {
        case 'facts':
          exact(body.input, []);
          result = {revision: store.revision};
          break;
        case 'status':
          exact(body.input, ['cardIds']);
          result = store.status(body.input.cardIds, actor);
          break;
        case 'search':
          exact(body.input, ['query', 'limit', 'cursor']);
          result = store.search(body.input.query, actor, {
            limit: body.input.limit ?? 5,
            ...(body.input.cursor !== undefined ? {cursor: body.input.cursor} : {}),
          });
          break;
        case 'browse':
        case 'semanticSearch': {
          const browsing = body.operation === 'browse';
          if (browsing && typeof body.input.query === 'string') {
            exact(body.input, ['query', 'page', 'limit', 'filter']);
            result = store.browse(body.input, actor);
            break;
          }
          exact(body.input, ['fingerprint', 'dimensions', 'vectors', 'threshold', 'limit', ...(browsing ? ['page', 'filter'] : ['cursor'])]);
          const {fingerprint, dimensions, vectors, threshold = 0.74, limit = 5, cursor} = body.input;
          check(fingerprint === embedding.fingerprint, 'model_mismatch');
          check(dimensions === 768, 'invalid_dimensions');
          check(Array.isArray(vectors) && vectors.length > 0 && vectors.length <= 15, 'invalid_vectors');
          check(typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= -1 && threshold <= 1, 'invalid_threshold');
          if (!browsing) check(Number.isInteger(limit) && limit >= 1 && limit <= 10, 'invalid_limit');
          const decoded = vectors.map(value => {
            check(typeof value === 'string' && value.length === 4096, 'invalid_vector');
            const bytes = Buffer.from(value, 'base64');
            check(bytes.length === 3072 && bytes.toString('base64') === value, 'invalid_vector');
            const vector = Array.from({length: 768}, (_, i) => bytes.readFloatLE(i * 4));
            check(vector.every(x => Number.isFinite(x) && Math.abs(x) <= 1) && Math.hypot(...vector) > 0, 'invalid_vector');
            return vector;
          });
          if (browsing) {
            result = store.browse({query: {fingerprint, vectors: decoded}, threshold, page: body.input.page, limit, filter: body.input.filter}, actor);
            break;
          }
          result = store.semanticSearch(
            {fingerprint, vectors: decoded},
            actor,
            {threshold, limit, ...(cursor !== undefined ? {cursor} : {})},
          );
          break;
        }
        case 'detail':
          exact(body.input, ['cardId', 'revision', 'cursor']);
          result = store.detail(body.input.cardId, actor, {
            ...(body.input.revision !== undefined ? {revision: body.input.revision} : {}),
            ...(body.input.cursor !== undefined ? {cursor: body.input.cursor} : {}),
          });
          break;
        case 'execute': {
          const peek = store.peekReceipt(body.input, actor);
          if (peek.hit) {
            result = peek.receipt;
            break;
          }
          let prepared;
          if (body.input.action === 'add') {
            check(body.input.entityId === undefined, 'invalid_shape');
            const validatedPayload = validateEntity(body.input.payload);
            check(Object.hasOwn(validatedPayload, 'card') && Object.hasOwn(validatedPayload, 'evidence'), 'invalid_shape');
            prepared = await store.prepare(body.input, embedding, requestSignal);
            check(!closed, 'server_closed');
            requestSignal.throwIfAborted();
            check(!res.destroyed, 'request_aborted');
            check(declared || credentials.authenticate(authorization.slice(7)) === receiptId, 'unauthorized');
          }
          result = store.execute(body.input, actor, {prepared});
          break;
        }
      }
      const payload = JSON.stringify({ok: true, revision: store.revision, result});
      check(Buffer.byteLength(payload) <= MAX_RESPONSE, 'too_large');
      res.end(payload);
    } catch (error) {
      res.statusCode = status(error);
      const code = error instanceof MemoryError ? error.code : 'internal_error';
      res.end(JSON.stringify({
        ok: false,
        error: {
          code,
          ...(code === 'registration_disabled' ? {message: REGISTRATION_DISABLED} : {}),
        },
      }));
    } finally {
      req.off('aborted', cancelRequest);
      res.off('close', responseClosed);
    }
  });

  server.requestTimeout = 15000;
  server.headersTimeout = 10000;

  async function close() {
    if (closed) return;
    closed = true;
    lifetime.abort();
    try {
      if (server.listening) {
        server.closeIdleConnections();
        await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
      }
    } finally {
      await Promise.allSettled([...recovery.values()].map(state => state.running));
      dispatchAdmin.clearSessions();
      try {
        for (const store of stores.values()) store.close();
      } finally {
        stores.clear();
        credentials.close();
      }
    }
  }

  return {
    async listen({host = '127.0.0.1', port = 0} = {}) {
      check(!closed, 'server_closed');
      check(!allowAnonymous || ['127.0.0.1', '::1'].includes(host), 'anonymous_loopback_required');
      let onError;
      try {
        dispatchAdmin.checkBind(host);
        await new Promise((resolve, reject) => {
          onError = reject;
          server.once('error', onError);
          server.listen(port, host, resolve);
        });
        return server.address();
      } catch (error) {
        if (!server.listening) await close();
        throw error;
      } finally {
        if (onError) server.off('error', onError);
      }
    },
    close,
  };
}
