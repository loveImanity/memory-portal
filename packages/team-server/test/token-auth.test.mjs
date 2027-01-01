import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTeamServer} from './support/synthetic-server.mjs';

const message = '当前已关闭自动注册，请联系team-server管理员获取访问凭证';
const card = {
  shareScope: 'shareable',
  kind: 'fact',
  title: 'Runtime release',
  content: 'Uses Node 24',
  applicability: 'example',
  sourceType: 'user_assertion',
  createdAt: 1,
};
const evidence = {evidenceId: 'e1', sourceKind: 'user_assertion', observedAt: 1, excerpt: 'Uses Node 24'};

function dir(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'membridge-auth-'));
  t.after(() => rmSync(dataDir, {recursive: true, force: true}));
  return dataDir;
}
async function withServer(config, run) {
  const server = createTeamServer(config);
  try {
    const {port} = await server.listen();
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    await server.close();
  }
}
function post(base, path, body, token) {
  return fetch(base + path, {
    method: 'POST',
    headers: {'content-type': 'application/json', ...(token ? {authorization: `Bearer ${token}`} : {})},
    body: JSON.stringify(body),
  });
}
const request = (base, token, projectId, operation, input = {}) =>
  post(base, '/v4', {teamId: 'sample', projectId, operation, input}, token);

test('registration is enabled by default and a token survives restart with registration disabled', async t => {
  const dataDir = dir(t);
  const token = await withServer({dataDir}, async base => {
    const res = await post(base, '/v4/register', {});
    assert.equal(res.status, 201);
    const {token} = await res.json();
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    return token;
  });
  await withServer({dataDir, allowRegistration: false}, async base => {
    const res = await post(base, '/v4/register', {});
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), {ok: false, error: {code: 'registration_disabled', message}});
    const facts = await request(base, token, 'api', 'facts');
    assert.equal(facts.status, 200);
    assert.deepEqual(await facts.json(), {ok: true, revision: '0', result: {revision: '0'}});
  });
});

test('one credential can use all projects without mixing their cards', async t => {
  await withServer({dataDir: dir(t), tokens: ['preissued-credential-example-01']}, async base => {
    const token = 'preissued-credential-example-01';
    const write = async (projectId, cardId) => {
      const res = await request(base, token, projectId, 'execute', {
        operationId: 'same-id',
        action: 'add',
        cardId,
        payload: {card, evidence: [evidence]},
      });
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };
    const [a, b] = await Promise.all([write('api', 'card-api'), write('web', 'card-web')]);
    assert.equal(a.cardId, 'card-api');
    assert.equal(b.cardId, 'card-web');
    const hit = (await (await request(base, token, 'api', 'search', {query: ''})).json()).result.items;
    assert.equal(hit.length, 1);
    assert.equal(hit[0].cardId, 'card-api');
    assert.equal(hit[0].evidence[0].sourceKind, 'user_assertion');
    assert.equal(Object.hasOwn(hit[0].evidence[0], 'locator'), false);
    assert.equal(Object.hasOwn(hit[0].evidence[0], 'ref'), false);
  });
});

test('bad tokens do not open projects and identity is not accepted in data requests', async t => {
  const dataDir = dir(t);
  const token = 'preissued-credential-example-01';
  await withServer({dataDir, tokens: [token]}, async base => {
    assert.equal((await request(base, 'wrong', 'secret', 'facts')).status, 401);
    assert.equal((await post(base, '/v4', {operation: 'facts', teamId: 't', projectId: 'p', input: {}, expectedPrincipalId: 'sy'}, token)).status, 400);
    assert.ok(!readdirSync(dataDir).some(name => /^[0-9a-f]{64}\.sqlite$/.test(name)));
  });
});
