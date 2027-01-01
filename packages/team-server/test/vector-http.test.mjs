import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createTeamServer} from '../src/server.mjs';
import {TeamClient} from '../../dsh-plugin/src/team-client.mjs';
import {MemoryStore} from '../src/store.mjs';

const token = 'synthetic-credential-12345678';
const vector = Array.from({length: 768}, (_, i) => (i === 0 ? 1 : 0));
const provider = {fingerprint: 'synthetic-v1', dimensions: 768, embed: async () => [vector]};
const card = {
  shareScope: 'shareable',
  kind: 'fact',
  title: 'Synthetic title',
  content: 'Synthetic content',
  applicability: 'tests',
  sourceType: 'user_assertion',
  createdAt: 1,
};
const evidence = {evidenceId: 'proof', sourceKind: 'user_assertion', observedAt: 1, excerpt: 'proof'};
const addCmd = (operationId, cardId, cardOverrides = {}) => ({
  operationId,
  action: 'add',
  cardId,
  payload: {card: {...card, ...cardOverrides}, evidence: [evidence]},
});
const partition = dir => join(dir, createHash('sha256').update('team\0project').digest('hex') + '.sqlite');
const query = () => ({fingerprint: provider.fingerprint, vectors: [vector]});
function wire() {
  const bytes = Buffer.alloc(3072);
  bytes.writeFloatLE(1, 0);
  return {fingerprint: provider.fingerprint, dimensions: 768, vectors: [bytes.toString('base64')]};
}

async function fixture(t, embedding = provider, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vector-http-'));
  const app = createTeamServer({dataDir: dir, tokens: [token], embedding, ...options});
  t.after(async () => {
    await app.close();
    rmSync(dir, {recursive: true, force: true});
  });
  const {port} = await app.listen();
  const endpoint = `http://127.0.0.1:${port}/v4`;
  const client = new TeamClient({endpoint, token, teamId: 'team', projectId: 'project'});
  const raw = async (input, extra = {}, credential = token) => {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {'content-type': 'application/json', authorization: 'Bearer ' + credential},
      body: JSON.stringify({teamId: 'team', projectId: 'project', operation: 'semanticSearch', input, ...extra}),
    });
    return {status: response.status, ...await response.json()};
  };
  return {dir, app, endpoint, client, raw};
}

test('HTTP client sends only vectors and retrieves prepared card without lexical fallback', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'vector-http-'));
  const app = createTeamServer({dataDir: dir, tokens: [token], embedding: provider});
  t.after(async () => {
    await app.close();
    rmSync(dir, {recursive: true, force: true});
  });
  const {port} = await app.listen();
  let lastWire;
  const client = new TeamClient({
    endpoint: `http://127.0.0.1:${port}/v4`,
    token,
    teamId: 'team',
    projectId: 'project',
    fetch: async (url, options) => {
      lastWire = options.body;
      return fetch(url, options);
    },
  });
  const receipt = await client.execute(addCmd('one', 'card-one'));
  const result = await client.semanticSearch({fingerprint: 'synthetic-v1', vectors: [vector], threshold: 0.8, limit: 10});
  assert.equal(result.items[0].cardId, receipt.cardId);
  assert.equal(result.incomplete, false);
  assert.equal(lastWire.includes('Synthetic'), false);
  const opposite = vector.map(x => -x);
  assert.deepEqual((await client.semanticSearch({fingerprint: 'synthetic-v1', vectors: [opposite], threshold: 0.8})).items, []);
});

test('vector wire rejects malformed model, dimensions, values, count, fields and oversized bodies', async t => {
  const {raw} = await fixture(t);
  for (const [patch, code] of [
    [{fingerprint: 'wrong'}, 'model_mismatch'],
    [{dimensions: 767}, 'invalid_dimensions'],
    [{vectors: []}, 'invalid_vectors'],
    [{vectors: Array(16).fill(wire().vectors[0])}, 'too_large'],
    [{vectors: ['!'.repeat(4096)]}, 'invalid_vector'],
    [{vectors: [Buffer.alloc(3072).toString('base64')]}, 'invalid_vector'],
    [{threshold: 2}, 'invalid_threshold'],
    [{threshold: '0.8'}, 'invalid_threshold'],
    [{limit: 0}, 'invalid_limit'],
    [{limit: 11}, 'invalid_limit'],
    [{query: 'secret plaintext'}, 'invalid_shape'],
  ]) {
    const result = await raw({...wire(), ...patch});
    assert.equal(result.ok, false);
    assert.equal(result.error.code, code);
  }
  const nan = Buffer.alloc(3072);
  nan.writeFloatLE(NaN, 0);
  assert.equal((await raw({...wire(), vectors: [nan.toString('base64')]})).error.code, 'invalid_vector');
  assert.equal((await raw(wire(), {}, 'invalid-credential-1234567')).status, 401);
  assert.equal((await raw({...wire(), vectors: Array(15).fill(wire().vectors[0])})).ok, true);
});

test('multi-chunk matching preserves scope, isMine and visibility without plaintext query', async t => {
  const {client, raw, dir} = await fixture(t);
  const receipt = await client.execute(addCmd('write', 'card-1'));
  const opposite = vector.map(x => -x);
  const found = await client.semanticSearch({...query(), vectors: [opposite, vector]});
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].isMine, true);
  assert.equal('authorId' in found.items[0], false);
  assert.equal('evidenceAuthors' in found.items[0], false);
  assert.deepEqual((await raw(wire(), {projectId: 'other'})).result.items, []);
  const store = new MemoryStore({filename: partition(dir), scope: {kind: 'team', teamId: 'team', projectId: 'project'}});
  try {
    store.setVisibility(receipt.cardId, {blocked: true, expectedStateVersion: 0}, {id: 'reviewer', role: 'reviewer'});
  } finally {
    store.close();
  }
  assert.deepEqual((await client.semanticSearch(query())).items, []);
});

test('revoked credential during preparation cannot commit', async t => {
  let unblock;
  let started;
  const ready = new Promise(resolve => (started = resolve));
  const {endpoint, dir} = await fixture(t, {
    ...provider,
    embed: async () => { started(); await new Promise(resolve => (unblock = resolve)); return [vector]; },
  });
  const registered = await fetch(endpoint + '/register', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: '{}',
  }).then(r => r.json());
  const client = new TeamClient({endpoint, token: registered.token, teamId: 'team', projectId: 'project'});
  const pending = client.execute(addCmd('revoked', 'card-revoked'));
  await ready;
  const db = new DatabaseSync(join(dir, 'credentials.sqlite'));
  db.exec('DELETE FROM credentials');
  db.close();
  unblock();
  await assert.rejects(pending, {code: 'unauthorized'});
});

test('pending index is lazily recovered in bounded batches and failures stop retrying', async t => {
  let calls = 0;
  const {client, dir} = await fixture(t, {...provider, embed: async () => { calls++; throw Error('private diagnostic'); }});
  const store = new MemoryStore({filename: partition(dir), scope: {kind: 'team', teamId: 'team', projectId: 'project'}});
  try {
    store.execute(addCmd('legacy', 'card-legacy'), {id: 'legacy', type: 'member'});
  } finally {
    store.close();
  }
  assert.equal(calls, 0);
  for (let i = 0; i < 8; i++) {
    assert.equal((await client.semanticSearch(query())).incomplete, true);
  }
  assert.equal(calls, 3);
});

test('pending write after empty scope recovers on subsequent access', async t => {
  let fail = true;
  const {client} = await fixture(t, {...provider, embed: async () => { if (fail) throw Error('unavailable'); return [vector]; }});
  await client.facts();
  await client.execute(addCmd('pending', 'card-pending'));
  fail = false;
  await client.facts();
  const result = await client.semanticSearch(query());
  assert.equal(result.incomplete, false);
  assert.equal(result.items.length, 1);
});

test('one scope access continues recovery beyond one batch without more requests', async t => {
  let calls = 0;
  let completed;
  const recovered = new Promise(resolve => (completed = resolve));
  const {client, dir} = await fixture(t, {...provider, embed: async () => { if (++calls === 21) completed(); return [vector]; }});
  const store = new MemoryStore({filename: partition(dir), scope: {kind: 'team', teamId: 'team', projectId: 'project'}});
  try {
    for (let i = 0; i < 21; i++) {
      store.execute(addCmd('legacy-' + i, 'card-' + i, {title: 'Legacy ' + i}), {id: 'legacy', type: 'member'});
    }
  } finally {
    store.close();
  }
  assert.equal(calls, 0);
  await client.facts();
  await Promise.race([
    recovered,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(Error('recovery stopped at one batch')), 1000);
      timer.unref();
    }),
  ]);
  const page1 = await client.semanticSearch({...query(), limit: 10});
  assert.equal(page1.items.length, 10);
  assert.equal(page1.incomplete, false);
});

test('shutdown cancels an outstanding write without committing', async t => {
  let started;
  const ready = new Promise(resolve => (started = resolve));
  const {client, app, dir} = await fixture(t, {
    ...provider,
    embed: async (_text, signal) => {
      started();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
      return [vector];
    },
  });
  const pending = client.execute(addCmd('shutdown', 'card-shutdown'));
  const rejected = assert.rejects(pending);
  await ready;
  await app.close();
  await rejected;
  const store = new MemoryStore({filename: partition(dir), scope: {kind: 'team', teamId: 'team', projectId: 'project'}});
  try {
    assert.equal(store.revision, '0');
  } finally {
    store.close();
  }
});

test('client disconnect during preparation cannot commit after a noncooperative embed completes', async t => {
  let entered;
  let release;
  let embeddingSignal;
  const ready = new Promise(resolve => (entered = resolve));
  const latch = new Promise(resolve => (release = resolve));
  const {client} = await fixture(t, {
    ...provider,
    embed: async (_text, signal) => { embeddingSignal = signal; entered(); await latch; return [vector]; },
  });
  const abort = new AbortController();
  const pending = client.execute(addCmd('disconnected', 'card-disconnected'), abort.signal);
  const rejected = assert.rejects(pending, {code: 'request_aborted'});
  await ready;
  abort.abort();
  await rejected;
  await new Promise(resolve => setTimeout(resolve, 50));
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await client.facts()).revision, '0');
  assert.equal(embeddingSignal.aborted, true);
});

test('disconnect leaves independently started partition recovery running', async t => {
  let recoveryEntered;
  let writeEntered;
  let release;
  let recoverySignal;
  const recovering = new Promise(resolve => (recoveryEntered = resolve));
  const writing = new Promise(resolve => (writeEntered = resolve));
  const latch = new Promise(resolve => (release = resolve));
  const {client, dir} = await fixture(t, {
    ...provider,
    embed: async (text, signal) => {
      if (text.includes('Legacy recovery')) { recoverySignal = signal; recoveryEntered(); } else writeEntered();
      await latch;
      return [vector];
    },
  });
  const store = new MemoryStore({filename: partition(dir), scope: {kind: 'team', teamId: 'team', projectId: 'project'}});
  try {
    store.execute(addCmd('legacy', 'card-legacy', {title: 'Legacy recovery'}), {id: 'legacy', type: 'member'});
  } finally {
    store.close();
  }
  const abort = new AbortController();
  const rejected = assert.rejects(client.execute(addCmd('cancelled', 'card-cancelled'), abort.signal), {code: 'request_aborted'});
  await Promise.all([recovering, writing]);
  abort.abort();
  await rejected;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(recoverySignal.aborted, false);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await client.facts()).revision, '1');
  const found = await client.semanticSearch(query());
  assert.equal(found.incomplete, false);
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].title, 'Legacy recovery');
});

test('shutdown aborts pending recovery before closing its SQLite handle', async t => {
  let started;
  const ready = new Promise(resolve => (started = resolve));
  const {client, app, dir} = await fixture(t, {
    ...provider,
    embed: async (_text, signal) => {
      started();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
      return [vector];
    },
  });
  let store = new MemoryStore({filename: partition(dir), scope: {kind: 'team', teamId: 'team', projectId: 'project'}});
  store.execute(addCmd('legacy', 'card-legacy'), {id: 'legacy', type: 'member'});
  store.close();
  await client.facts();
  await ready;
  await app.close();
  store = new MemoryStore({filename: partition(dir), scope: {kind: 'team', teamId: 'team', projectId: 'project'}});
  try {
    assert.equal(store.semanticSearch(query(), {id: 'legacy', type: 'member'}).incomplete, true);
  } finally {
    store.close();
  }
});

test('completed recovery skips rescans until authorized visibility access invalidates it', async t => {
  const original = MemoryStore.prototype.backfill;
  let scans = 0;
  t.mock.method(MemoryStore.prototype, 'backfill', function (...args) {
    scans++;
    return original.apply(this, args);
  });
  const origin = 'http://127.0.0.1:9876';
  const adminToken = 'synthetic-admin-token-123456';
  const {client, endpoint, dir} = await fixture(t, provider, {
    admin: {origin, credentials: [{token: adminToken, principalId: 'reviewer', memberships: [{teamId: 'team', projectId: 'project', role: 'reviewer'}]}]},
  });
  const store = new MemoryStore({filename: partition(dir), scope: {kind: 'team', teamId: 'team', projectId: 'project'}});
  try {
    store.execute(addCmd('hidden', 'card-hidden'), {id: 'legacy', type: 'member'});
    store.setVisibility('card-hidden', {blocked: true, expectedStateVersion: 0}, {id: 'reviewer', role: 'reviewer'});
  } finally {
    store.close();
  }
  await client.facts();
  await client.facts();
  await client.semanticSearch(query());
  assert.equal(scans, 1);
  const api = endpoint.replace(/\/v4$/, '/admin/api/');
  const login = await fetch(api + 'session', {method: 'POST', headers: {origin, 'content-type': 'application/json'}, body: JSON.stringify({token: adminToken})});
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const shown = await fetch(api + 'visibility', {
    method: 'POST',
    headers: {origin, cookie, 'content-type': 'application/json'},
    body: JSON.stringify({teamId: 'team', projectId: 'project', cardId: 'card-hidden', blocked: false, expectedStateVersion: 1}),
  });
  assert.equal(shown.status, 200);
  await client.facts();
  const result = await client.semanticSearch(query());
  assert.equal(result.incomplete, false);
  assert.equal(result.items.length, 1);
  assert.equal(scans, 2);
});

test('semantic client uses dynamic read-only credential authorization and never downgrades errors', async () => {
  let grants = 0;
  let sends = 0;
  const client = new TeamClient({
    endpoint: 'http://127.0.0.1:1/v4',
    teamId: 'team',
    projectId: 'project',
    token: async () => { grants++; throw Error('grant revoked'); },
    fetch: async () => { sends++; },
  });
  await assert.rejects(client.semanticSearch(query()), /grant revoked/);
  assert.equal(grants, 1);
  assert.equal(sends, 0);
  const old = new TeamClient({
    endpoint: 'http://127.0.0.1:1/v4',
    teamId: 'team',
    projectId: 'project',
    token,
    fetch: async (_url, options) => {
      sends++;
      assert.equal(JSON.parse(options.body).operation, 'semanticSearch');
      return new Response(JSON.stringify({ok: false, error: {code: 'invalid_operation'}}), {status: 400});
    },
  });
  await assert.rejects(old.semanticSearch(query()), {code: 'invalid_operation'});
  assert.equal(sends, 1);
});
