import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTeamServer} from './support/synthetic-server.mjs';

const token = 'fixture-preview-credential-01';
const makeCard = (content = 'Fixture only') => ({
  shareScope: 'shareable',
  kind: 'fact',
  title: 'Preview',
  content,
  applicability: 'Local',
  sourceType: 'user_assertion',
  createdAt: 1,
});
const makeEvidence = (evidenceId = 'ev-1', excerpt = 'Fixture only') => ({
  evidenceId,
  sourceKind: 'user_assertion',
  observedAt: 1,
  excerpt,
});

async function fixture(t, allowAnonymous = false) {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-preview-'));
  let app;
  let base;
  const restart = async () => {
    await app?.close();
    app = createTeamServer({dataDir, allowAnonymous, tokens: [token], allowRegistration: false});
    base = 'http://127.0.0.1:' + (await app.listen()).port + '/v4';
  };
  t.after(async () => {
    await app?.close();
    rmSync(dataDir, {recursive: true, force: true});
  });
  await restart();
  async function post(path, body, headers = {}) {
    if (allowAnonymous && !Object.hasOwn(headers, 'authorization') && ['', '/projects'].includes(path)) {
      body = {username: 'fixture', ...body};
    }
    const r = await fetch(base + path, {
      method: 'POST',
      headers: {'content-type': 'application/json', ...headers},
      body: JSON.stringify(body),
    });
    return {status: r.status, ...await r.json()};
  }
  const call = (operation, input = {}, projectId = 'demo', teamId = 'default', headers = {}) =>
    post('', {operation, input, teamId, projectId}, headers);
  return {post, call, restart, dataDir};
}

test('capabilities distinguish required auth; project names require the same access as data', async t => {
  const {post, call} = await fixture(t);
  assert.deepEqual(await post('/access', {}), {status: 200, ok: true, anonymous: false});
  assert.equal((await call('facts')).status, 401);
  assert.equal((await post('/projects', {teamId: 'default'})).status, 401);
  const headers = {authorization: 'Bearer ' + token};
  await call('facts', {}, 'demo', 'default', headers);
  assert.deepEqual((await post('/projects', {teamId: 'default'}, headers)).projects, ['demo']);
});

test('opt-in anonymous loopback supports read/write without registration, never downgrades bad tokens', async t => {
  const {post, call} = await fixture(t, true);
  assert.equal((await post('/access', {})).anonymous, true);
  assert.equal((await post('/register', {})).error.code, 'registration_disabled');
  const command = {operationId: 'test-1', action: 'add', cardId: 'preview-1', payload: {card: makeCard(), evidence: [makeEvidence()]}};
  const first = await call('execute', command);
  assert.equal(first.result.cardId, 'preview-1');
  assert.deepEqual(await call('execute', command), first);
  assert.equal((await call('detail', {cardId: 'preview-1', revision: 1})).result.items[0].content, 'Fixture only');
  assert.equal((await call('search', {query: ''})).result.items.length, 1);
  for (const authorization of ['', 'Bearer invalid', 'Basic invalid']) {
    assert.equal((await call('facts', {}, 'demo', 'default', {authorization})).status, 401);
    assert.equal((await post('/projects', {teamId: 'default'}, {authorization})).status, 401);
  }
  for (const path of ['/access', '/projects', '']) {
    assert.equal((await post(path, {}, {origin: 'https://example.invalid'})).status, 403);
  }
});

const scope = {teamId: 'default', projectId: 'demo'};
const asUser = (post, username, operation, input) => post('', {...scope, username, operation, input});
const addCmd = (operationId, cardId, evidenceId) => ({
  operationId,
  action: 'add',
  cardId,
  payload: {card: makeCard(), evidence: [makeEvidence(evidenceId)]},
});

test('declared names isolate receipts and isMine across restarts without transferring ownership', async t => {
  const {post, restart} = await fixture(t, true);
  const alice = '研发 甲';
  const bob = '研发乙';
  const a = await asUser(post, alice, 'execute', addCmd('same', 'card-a', 'ev-a'));
  assert.equal(a.status, 200);
  const b = await asUser(post, bob, 'execute', addCmd('same', 'card-b', 'ev-b'));
  assert.equal(b.status, 200);
  await restart();
  assert.deepEqual((await asUser(post, alice, 'execute', addCmd('same', 'card-a', 'ev-a'))).result, a.result);
  const search = await asUser(post, alice, 'search', {query: 'Preview'});
  assert.equal(search.result.items.find(x => x.cardId === 'card-a').isMine, true);
  assert.equal(search.result.items.find(x => x.cardId === 'card-b').isMine, false);
  const obs = await asUser(post, bob, 'execute', {
    operationId: 'obs-b',
    action: 'observe',
    cardId: 'card-a',
    payload: {evidence: [makeEvidence('ev-b2', 'bob proof')]},
  });
  assert.equal(obs.status, 200);
  assert.equal((await asUser(post, alice, 'status', {cardIds: ['card-a']})).result.items[0].isMine, true);
  assert.equal((await asUser(post, bob, 'status', {cardIds: ['card-a']})).result.items[0].isMine, false);
  assert.equal((await asUser(post, bob, 'detail', {cardId: 'card-a', revision: 1})).result.items[0].evidence.length, 1);
});

test('unnamed requests and conflicting auth fields are rejected; declared names cannot spoof Bearer users', async t => {
  const {post, call} = await fixture(t, true);
  for (const username of [undefined, '', ' x', 'a\nb', 'a\u200bb', 'X'.repeat(129), 1, null]) {
    assert.equal((await asUser(post, username, 'facts', {})).status, 400);
    assert.equal((await post('/projects', {teamId: 'default', username})).status, 400);
  }
  const headers = {authorization: `Bearer ${token}`};
  const first = await call('execute', addCmd('auth-op', 'auth-card', 'ev-auth'), 'demo', 'default', headers);
  assert.equal(first.status, 200);
  assert.equal((await asUser(post, 'alice', 'detail', {cardId: 'auth-card'})).result.items[0].isMine, false);
  assert.equal((await asUser(post, 'alice', 'status', {cardIds: ['auth-card']})).result.items[0].isMine, false);
  assert.equal((await post('', {...scope, username: 'alice', operation: 'facts', input: {}}, headers)).status, 400);
});

test('foreign non-empty directory is rejected without touching its files', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-foreign-'));
  t.after(() => rmSync(dataDir, {recursive: true, force: true}));
  writeFileSync(join(dataDir, 'legacy.sqlite-wal'), 'old wal');
  assert.throws(() => createTeamServer({dataDir, allowAnonymous: true}), {code: 'incompatible_library'});
});

test('project catalog survives restart, paginates by team without creating new partitions or exposing cards', async t => {
  const {call, post, restart, dataDir} = await fixture(t, true);
  for (const project of ['z', 'a', 'b']) await call('facts', {}, project);
  await call('facts', {}, 'other', 'different');
  await restart();
  writeFileSync(join(dataDir, 'f'.repeat(64) + '.sqlite'), 'not a database');
  const first = await post('/projects', {teamId: 'default', limit: 2});
  assert.deepEqual(first, {status: 200, ok: true, projects: ['a', 'b'], next: 'b'});
  assert.deepEqual(await post('/projects', {teamId: 'default', after: first.next}), {status: 200, ok: true, projects: ['z'], next: null});
  assert.deepEqual((await post('/projects', {teamId: 'empty'})).projects, []);
  assert.equal((await post('/projects', {teamId: 'default', limit: 0})).status, 400);
});

test('a typo cannot enable anonymous mode and a preview cannot bind a wildcard address', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-bind-'));
  t.after(() => rmSync(dataDir, {recursive: true, force: true}));
  assert.throws(() => createTeamServer({dataDir, allowAnonymous: 'false'}), {code: 'invalid_anonymous_setting'});
  const app = createTeamServer({dataDir, allowAnonymous: true});
  try {
    await assert.rejects(app.listen({host: '0.0.0.0'}), {code: 'anonymous_loopback_required'});
  } finally {
    await app.close();
  }
});
