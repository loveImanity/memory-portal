import {test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTeamServer} from './support/synthetic-server.mjs';

const scope = {teamId: 'acme', projectId: 'api'};
const origin = 'http://127.0.0.1:9876';
const agentToken = 'preissued-agent-token-1234567890';
const credential = (role, token = `management-${role}-1234567890`) => ({token, principalId: role, memberships: [{...scope, role}]});
const admin = {origin, credentials: ['reader', 'contributor', 'reviewer'].map(role => credential(role))};
const card = {
  shareScope: 'shareable',
  kind: 'fact',
  title: 'Runtime',
  content: 'Node is required',
  applicability: 'api',
  sourceType: 'user_assertion',
  createdAt: 1,
};
const evidence = {evidenceId: 'e1', sourceKind: 'user_assertion', observedAt: 1, excerpt: 'Node required'};
const bearer = token => ({authorization: `Bearer ${token}`});
const ok = result => ({ok: true, result});
const error = code => ({ok: false, error: {code}});

async function body(response, status = 200) {
  assert.equal(response.status, status);
  return response.json();
}

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'team-admin-'));
  const apps = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(dataDir, {recursive: true, force: true});
  });
  function create(options) {
    const app = createTeamServer({dataDir, tokens: [agentToken], admin, ...options});
    apps.push(app);
    return app;
  }
  async function start(options = {}) {
    const app = create(options);
    const {port} = await app.listen();
    const request = (path, {method = 'POST', payload, headers = {}} = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {...(payload === undefined ? {} : {'content-type': 'application/json'}), ...headers},
      body: JSON.stringify(payload),
    });
    const api = (path, args) => request(`/admin/api/${path}`, args);
    const login = token => api('session', {headers: {origin: options.admin?.origin ?? origin}, payload: {token}});
    async function session(role) {
      const response = await login(credential(role).token);
      assert.deepEqual(await body(response), ok(null));
      return response.headers.get('set-cookie').split(';')[0];
    }
    const agent = (operation, input = {}, headers = {}, partition = scope) => request('/v4', {
      payload: {...partition, operation, input},
      headers: {...bearer(agentToken), ...headers},
    });
    return {app, request, api, agent, login, session};
  }
  return {dataDir, create, start};
}

test('admin routes are unavailable by default without changing the v4 contract', async t => {
  const {start} = fixture(t);
  const {agent, login, request} = await start({admin: undefined, allowRegistration: false});
  const response = await login(credential('reader').token);
  assert.deepEqual(await body(response, 404), error('not_found'));
  assert.equal(response.headers.get('set-cookie'), null);
  assert.deepEqual(await body(await agent('facts')), {ok: true, revision: '0', result: {revision: '0'}});
  assert.deepEqual(await body(await request('/v4/register', {payload: {}}), 403), {
    ok: false,
    error: {
      code: 'registration_disabled',
      message: '当前已关闭自动注册，请联系team-server管理员获取访问凭证',
    },
  });
});

test('management and Agent credentials cannot cross authentication boundaries', async t => {
  const {start} = fixture(t);
  const {app, api, agent, login, request} = await start();
  const receipt = await body(await request('/v4/register', {payload: {}}), 201);
  assert.deepEqual(receipt, {ok: true, token: receipt.token});
  assert.match(receipt.token, /^[A-Za-z0-9_-]{43}$/);
  for (const token of [agentToken, receipt.token]) assert.deepEqual(await body(await login(token), 401), error('unauthorized'));
  const token = credential('reader').token;
  assert.deepEqual(await body(await agent('facts', {}, bearer(token)), 401), error('unauthorized'));
  assert.deepEqual(await body(await agent('facts', {}, {origin}), 403), error('forbidden'));
  assert.deepEqual(await body(await request('/v4/register', {headers: {origin}, payload: {}}), 403), error('forbidden'));
  assert.deepEqual(await body(await api('projects', {method: 'GET', headers: bearer(token)}), 401), error('unauthorized'));
  const response = await login(token);
  assert.deepEqual(await body(response), ok(null));
  const header = response.headers.get('set-cookie');
  assert.match(header, /^team_admin_session=[A-Za-z0-9_-]{43}; Path=\/admin; HttpOnly; SameSite=Strict; Max-Age=28800$/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  const cookie = header.split(';')[0];
  assert.deepEqual(await body(await agent('facts', {}, {authorization: '', cookie}), 401), error('unauthorized'));
  await app.close();
  const restarted = await start({allowRegistration: false});
  assert.deepEqual(await body(await restarted.agent('facts', {}, bearer(receipt.token))), {ok: true, revision: '0', result: {revision: '0'}});
  assert.deepEqual(await body(await restarted.login(receipt.token), 401), error('unauthorized'));
  assert.deepEqual(await body(await restarted.api('projects', {method: 'GET', headers: {cookie}}), 401), error('unauthorized'));
});

test('configuration rejects invalid origins and roles, duplicate grants, and shared credentials', async t => {
  const {create, start} = fixture(t);
  for (const badOrigin of ['http://memory.example', 'https://memory.example/admin']) {
    assert.throws(() => create({admin: {...admin, origin: badOrigin}}), {code: 'invalid_admin_origin'});
  }
  const reader = credential('reader');
  assert.throws(() => create({admin: {...admin, credentials: [credential('owner')]}}), {code: 'invalid_role'});
  assert.throws(() => create({admin: {...admin, credentials: [{...reader, memberships: [...reader.memberships, {...scope, role: 'reviewer'}]}]}}), {code: 'duplicate_membership'});
  assert.throws(() => create({admin: {...admin, credentials: [reader, credential('reviewer', reader.token)]}}), {code: 'duplicate_token'});
  assert.throws(() => create({admin: {...admin, credentials: [credential('reader', agentToken)]}}), {code: 'shared_token'});
  const live = await start({admin: undefined});
  const {token} = await body(await live.request('/v4/register', {payload: {}}), 201);
  await live.app.close();
  assert.throws(() => create({admin: {...admin, credentials: [credential('reader', token)]}}), {code: 'shared_token'});
  const valid = await start();
  assert.deepEqual(await body(await valid.agent('facts', {}, bearer(token))), {ok: true, revision: '0', result: {revision: '0'}});
});

test('Agent issuance skips a generated value reserved for management', async t => {
  const reserved = Buffer.alloc(32, 1);
  const fallback = Buffer.alloc(32, 2);
  const {start} = fixture(t);
  const {request} = await start({admin: {...admin, credentials: [credential('reader', reserved.toString('base64url'))]}});
  t.mock.method(crypto, 'randomBytes', () => candidates.shift());
  const candidates = [reserved, fallback];
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await body(await request('/v4/register', {payload: {}}), 201), {ok: true, token: fallback.toString('base64url')});
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('HTTPS origin sets Secure and HTTP management is restricted to a loopback bind', async t => {
  const {create, start} = fixture(t);
  const app = create();
  await assert.rejects(app.listen({host: '0.0.0.0'}), {code: 'admin_loopback_required'});
  const {login} = await start({admin: {...admin, origin: 'https://memory.example'}});
  const response = await login(credential('reader').token);
  assert.deepEqual(await body(response), ok(null));
  assert.match(response.headers.get('set-cookie'), /; Secure$/);
});

test('scope and role checks precede project access', async t => {
  const {start, dataDir} = fixture(t);
  const {api, session} = await start();
  const cookie = await session('reader');
  for (const [path, fields] of [
    ['list', {}],
    ['detail', {cardId: 'card'}],
    ['visibility', {cardId: 'card', blocked: true, expectedStateVersion: 0}],
    ['feedback', {cardId: 'card', verdict: 'support', comment: 'check'}],
  ]) {
    for (const target of [{...scope, projectId: 'other'}, {...scope, teamId: 'other'}]) {
      assert.deepEqual(await body(await api(path, {headers: {cookie, origin}, payload: {...target, ...fields}}), 403), error('forbidden'));
    }
  }
  assert.deepEqual(await body(await api('visibility', {
    headers: {cookie, origin},
    payload: {...scope, cardId: 'card', blocked: true, expectedStateVersion: 0},
  }), 403), error('forbidden'));
  assert.deepEqual(await body(await api('feedback', {
    headers: {cookie, origin},
    payload: {...scope, cardId: 'card', verdict: 'support', comment: 'reader cannot write'},
  }), 403), error('forbidden'));
  assert.deepEqual(readdirSync(dataDir).sort(), ['credentials.sqlite', 'portal-format.json']);
});

test('project, list and detail envelopes are role scoped and use the v4 card projection', async t => {
  const {start} = fixture(t);
  const {api, agent, session} = await start();
  const receipt = await body(await agent('execute', {
    operationId: 'new-1',
    action: 'add',
    cardId: 'card-1',
    payload: {card, evidence: [evidence]},
  }));
  assert.deepEqual(receipt, {ok: true, revision: '1', result: {operationId: 'new-1', cardId: 'card-1', revision: 1}});
  const current = (await body(await agent('detail', {cardId: 'card-1'}))).result.items[0];
  assert.equal(current.isMine, true);
  assert.equal(Object.hasOwn(current, 'authorId'), false);
  assert.equal(Object.hasOwn(current, 'evidenceAuthors'), false);
  assert.deepEqual(current.evidence, [evidence]);
  const {isMine, ...adminCard} = current;
  for (const role of ['reader', 'contributor', 'reviewer']) {
    const headers = {cookie: await session(role)};
    assert.deepEqual(await body(await api('projects', {method: 'GET', headers})), ok([{...scope, role}]));
    const read = (path, fields) => api(path, {headers, payload: {...scope, ...fields}});
    assert.deepEqual(await body(await read('list', {query: 'node', status: 'normal', page: 1, pageSize: 20})), ok({
      items: [{cardId: 'card-1', title: 'Runtime', shareScope: 'shareable', blocked: false, stateVersion: 0, revision: 1}],
      total: 1,
    }));
    assert.deepEqual(await body(await read('detail', {cardId: 'card-1'})), ok({
      card: adminCard,
      blocked: false,
      stateVersion: 0,
      audit: [],
      feedbackAudit: [],
    }));
    assert.deepEqual(await body(await read('detail', {cardId: 'missing'})), ok(null));
  }
});

test('management toggles and feedback persist separately, gate v4 reads, and restore visibility', async t => {
  const {start} = fixture(t);
  let live = await start();
  await body(await live.agent('execute', {
    operationId: 'new-1',
    action: 'add',
    cardId: 'card-1',
    payload: {card, evidence: [evidence]},
  }));
  await body(await live.agent('execute', {
    operationId: 'obs-1',
    action: 'observe',
    cardId: 'card-1',
    payload: {evidence: [{evidenceId: 'e2', sourceKind: 'tool', observedAt: 2, excerpt: 'second proof'}]},
  }));
  const detail = async revision => body(await live.agent('detail', {cardId: 'card-1', ...(revision !== undefined ? {revision} : {})}));
  const search = async () => body(await live.agent('search', {query: 'Runtime'}));
  const head = await detail();
  const history = await detail(1);
  const hits = await search();
  const toggle = (cookie, blocked, expectedStateVersion) => live.api('visibility', {
    headers: {cookie, origin},
    payload: {...scope, cardId: 'card-1', blocked, expectedStateVersion},
  });
  const cookie = await live.session('contributor');
  const shield = await body(await toggle(cookie, true, 0));
  assert.equal(typeof shield.result.audit[0].at, 'number');
  assert.deepEqual(shield, ok({blocked: true, stateVersion: 1, audit: [{actorId: 'contributor', at: shield.result.audit[0].at, blocked: true}]}));
  assert.deepEqual(await body(await toggle(cookie, false, 0), 409), error('state_version_conflict'));
  const fbRes = await body(await live.api('feedback', {
    headers: {cookie, origin},
    payload: {...scope, cardId: 'card-1', verdict: 'support', basis: 'user', comment: 'Checked manually'},
  }));
  assert.equal(fbRes.result.feedback.actorType, 'human');
  assert.equal(fbRes.result.feedback.actorId, 'contributor');
  assert.equal(fbRes.result.audit.length, 1);

  await live.app.close();
  live = await start();
  assert.deepEqual((await detail()).result.items, []);
  assert.deepEqual((await detail(1)).result.items, []);
  assert.deepEqual((await search()).result.items, []);
  const reviewer = await live.session('reviewer');
  const adminDetail = (await body(await live.api('detail', {headers: {cookie: reviewer}, payload: {...scope, cardId: 'card-1'}}))).result;
  assert.equal(adminDetail.blocked, true);
  assert.equal(adminDetail.stateVersion, 1);
  assert.equal(adminDetail.audit.length, 1);
  assert.equal(adminDetail.feedbackAudit.length, 1);
  assert.equal(adminDetail.card.feedbacks.length, 1);
  const restored = await body(await toggle(reviewer, false, 1));
  assert.equal(restored.result.stateVersion, 2);
  assert.equal((await detail()).result.items[0].feedbacks.length, 1);
  assert.deepEqual((await detail(1)).result.items, history.result.items);
  assert.equal((await search()).result.items.length, hits.result.items.length);
  assert.equal(head.result.items[0].content, card.content);
});

test('login, logout, visibility and feedback require exact Origin; POST fields and JSON are strict', async t => {
  const {start} = fixture(t);
  const {api, session} = await start();
  const cookie = await session('contributor');
  for (const value of [undefined, 'http://127.0.0.1:9877', 'null']) {
    const headers = value === undefined ? {cookie} : {cookie, origin: value};
    for (const [path, method, payload] of [
      ['session', 'POST', {token: credential('reader').token}],
      ['session', 'DELETE'],
      ['visibility', 'POST', {...scope, cardId: 'card', blocked: true, expectedStateVersion: 0}],
      ['feedback', 'POST', {...scope, cardId: 'card', verdict: 'support', comment: 'nope'}],
    ]) {
      const response = await api(path, {method, headers, payload});
      assert.deepEqual(await body(response, 403), error('forbidden'));
      assert.equal(response.headers.get('set-cookie'), null);
    }
  }
  assert.deepEqual(await body(await api('session', {headers: {origin, 'content-type': 'text/plain'}, payload: {token: credential('reader').token}}), 400), error('invalid_content_type'));
  assert.deepEqual(await body(await api('list', {headers: {cookie}, payload: {...scope, extra: true}}), 400), error('invalid_shape'));
});

test('session expiry is eight hours from login, not from last use', async t => {
  const {start} = fixture(t);
  const {api, session} = await start();
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const headers = {cookie: await session('reader')};
  now += 8 * 60 * 60 * 1000 - 1;
  assert.deepEqual(await body(await api('projects', {method: 'GET', headers})), ok([{...scope, role: 'reader'}]));
  now++;
  assert.deepEqual(await body(await api('projects', {method: 'GET', headers}), 401), error('unauthorized'));
});

test('logout revokes only the current session', async t => {
  const {start} = fixture(t);
  const {api, session} = await start();
  const cookie = await session('reader');
  const other = await session('reader');
  const logout = await api('session', {method: 'DELETE', headers: {cookie, origin}});
  assert.deepEqual(await body(logout), ok(null));
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
  assert.deepEqual(await body(await api('projects', {method: 'GET', headers: {cookie}}), 401), error('unauthorized'));
  assert.deepEqual(await body(await api('projects', {method: 'GET', headers: {cookie: other}})), ok([{...scope, role: 'reader'}]));
});
