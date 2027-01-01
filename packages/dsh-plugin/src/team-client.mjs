import {boundedJson} from './model.mjs';
import {MemoryError, check, exact, id, object} from './domain.mjs';
import {normalizeTeamEndpoint, resolveUsername, validTeamToken} from './team-credentials.mjs';
import {displayProjectId} from './workspace-config.mjs';

const MAX_BODY = 65536;
const MAX_RESPONSE = 1024 * 1024;
const ALLOWED_SUFFIXES = new Set(['', '/projects']);
const ALLOWED_ACTIONS = new Set(['add', 'observe', 'feedback', 'link']);

// Keep the remote wire code for existing consumers, but never use that code as
// proof of a local grant decision. Status comes from the HTTP response itself.
export class TeamResponseError extends MemoryError {
  constructor(code, status) {
    super(code);
    this.status = status;
  }
}

/** Project routing is independent of the single Host credential. */
export class TeamClient {
  #endpoint;
  #token;
  #username;
  #scope;
  #fetch;
  #timeout;
  #assertActor;

  constructor({endpoint, token, username, teamId, projectId, fetch: transport = globalThis.fetch, timeoutMs = 5000, assertActor}) {
    this.#assertActor = assertActor;
    this.#endpoint = normalizeTeamEndpoint(endpoint);
    this.#username = username;
    check(typeof token === 'function' || token === '' || validTeamToken(token), 'missing_token');
    id(teamId);
    id(projectId);
    this.#token = token;
    this.#scope = {teamId, projectId};
    this.#fetch = transport;
    this.#timeout = timeoutMs;
  }

  async #post(suffix, payload, signal) {
    check(ALLOWED_SUFFIXES.has(suffix), 'invalid_request');
    let body = JSON.stringify(payload);
    check(Buffer.byteLength(body) <= MAX_BODY, 'too_large');
    signal?.throwIfAborted();
    const token = typeof this.#token === 'function' ? await this.#token(signal) : this.#token;
    signal?.throwIfAborted();
    check(token === '' || validTeamToken(token), 'missing_token');
    const username = token === '' ? resolveUsername(this.#username) : undefined;
    if (token === '') {
      // Bind the declared name to the original request, not caller-owned objects after the await.
      body = JSON.stringify({...JSON.parse(body), username});
      check(Buffer.byteLength(body) <= MAX_BODY, 'too_large');
    }
    this.#assertActor?.({token, username});
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(this.#timeout);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response;
    try {
      response = await this.#fetch(this.#endpoint + suffix, {
        method: 'POST',
        headers: {...(token !== '' ? {authorization: 'Bearer ' + token} : {}), 'content-type': 'application/json'},
        body,
        redirect: 'error',
        signal: combined,
      });
    } catch {
      throw new MemoryError(combined.aborted ? 'request_aborted' : 'transport_unknown');
    }
    if (!response.ok) {
      let code;
      try {
        const parsedError = await boundedJson(response, 4096);
        code = parsedError?.error?.code;
      } catch {
        /* Fall back to HTTP status code below. */
      }
      throw new TeamResponseError(
        typeof code === 'string' && /^[a-z0-9_]{1,80}$/.test(code) ? code : 'remote_http_' + response.status,
        response.status,
      );
    }
    const parsed = await boundedJson(response, MAX_RESPONSE);
    check(parsed?.ok === true, 'invalid_response');
    return parsed;
  }

  async #call(operation, input, signal) {
    const parsed = await this.#post('', {...this.#scope, operation, input}, signal);
    check(typeof parsed.revision === 'string', 'invalid_response');
    return parsed.result;
  }

  async projects(signal) {
    let after;
    const names = [];
    for (let pageNo = 0; pageNo < 5; pageNo++) {
      const page = await this.#post('/projects', {teamId: this.#scope.teamId, after, limit: 100}, signal);
      check(Array.isArray(page.projects) && page.projects.length <= 100, 'invalid_response');
      let last = after;
      for (const wire of page.projects) {
        check(typeof wire === 'string' && wire.length <= 128 && (!last || wire > last), 'invalid_response');
        last = wire;
        const name = displayProjectId(wire);
        if (name !== undefined) names.push(name);
      }
      if (page.next === null) return {projects: names, truncated: false};
      check(page.projects.length === 100 && page.next === last, 'invalid_response');
      after = last;
    }
    signal?.throwIfAborted();
    return {projects: names, truncated: true};
  }

  async facts(signal) {
    return this.#call('facts', {}, signal);
  }

  async status(cardIds, signal) {
    check(Array.isArray(cardIds) && cardIds.length >= 1 && cardIds.length <= 100, 'invalid_shape');
    return this.#call('status', {cardIds}, signal);
  }

  async search(query, options = {}, signal) {
    check(typeof query === 'string' && query.length <= 512, 'invalid_query');
    check(object(options), 'invalid_shape');
    exact(options, ['limit', 'cursor']);
    const limit = options.limit ?? 5;
    check(Number.isInteger(limit) && limit >= 1 && limit <= 10, 'invalid_limit');
    return this.#call('search', {
      query,
      limit,
      ...(options.cursor !== undefined ? {cursor: options.cursor} : {}),
    }, signal);
  }

  async browse({query, page, limit, filter}, signal) {
    const input = typeof query === 'string' ? {query} : this.#encodeSemantic(query);
    const {result, revision} = await this.#post('', {...this.#scope, operation: 'browse', input: {...input, page, limit, filter}}, signal);
    check(typeof revision === 'string' && revision.length > 0, 'invalid_response');
    check(Number.isSafeInteger(result?.total) && Number.isSafeInteger(result.matched) && result.total >= result.matched && result.matched >= 0, 'invalid_response');
    check(result.page === Math.min(page, Math.ceil(result.matched / limit) || 1) && Array.isArray(result.items) &&
      result.items.length === Math.min(limit, result.matched - (result.page - 1) * limit), 'invalid_response');
    return {...result, revision};
  }

  async semanticSearch(queryObject, signal) {
    check(object(queryObject), 'invalid_shape');
    exact(queryObject, ['fingerprint', 'dimensions', 'vectors', 'threshold', 'limit', 'cursor']);
    const {limit = 5, cursor} = queryObject;
    check(Number.isInteger(limit) && limit >= 1 && limit <= 10, 'invalid_limit');
    if (cursor !== undefined) check(typeof cursor === 'string', 'invalid_cursor');
    return this.#call('semanticSearch', {...this.#encodeSemantic(queryObject), limit, ...(cursor !== undefined ? {cursor} : {})}, signal);
  }

  #encodeSemantic({fingerprint, dimensions = 768, vectors, threshold = 0.74}) {
    check(typeof fingerprint === 'string' && fingerprint.length > 0 && fingerprint.length <= 1024, 'invalid_fingerprint');
    check(dimensions === 768, 'invalid_dimensions');
    check(Array.isArray(vectors) && vectors.length > 0 && vectors.length <= 15, 'invalid_vectors');
    check(typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= -1 && threshold <= 1, 'invalid_threshold');
    const encoded = vectors.map(vector => {
      check((Array.isArray(vector) || ArrayBuffer.isView(vector)) && vector.length === 768, 'invalid_dimensions');
      check(Array.from(vector).every(x => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= 1) && Math.hypot(...vector) > 0, 'invalid_vector');
      const bytes = Buffer.alloc(3072);
      for (let i = 0; i < 768; i++) bytes.writeFloatLE(vector[i], i * 4);
      return bytes.toString('base64');
    });
    return {fingerprint, dimensions: 768, vectors: encoded, threshold};
  }

  async detail(cardId, options = {}, signal) {
    check(object(options), 'invalid_shape');
    exact(options, ['revision', 'cursor']);
    return this.#call('detail', {
      cardId,
      ...(options.revision !== undefined ? {revision: options.revision} : {}),
      ...(options.cursor !== undefined ? {cursor: options.cursor} : {}),
    }, signal);
  }

  async execute(command, signal) {
    check(object(command), 'invalid_shape');
    exact(command, ['operationId', 'action', 'cardId', 'entityId', 'payload']);
    check(ALLOWED_ACTIONS.has(command.action), 'invalid_operation');
    return this.#call('execute', command, signal);
  }
}
