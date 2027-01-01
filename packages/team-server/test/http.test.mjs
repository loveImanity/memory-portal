import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTeamServer} from './support/synthetic-server.mjs';

const firstToken = 'first-synthetic-credential';
const secondToken = 'second-synthetic-credential';
const evidence = {evidenceId: 'node', sourceKind: 'user_assertion', observedAt: 1, excerpt: 'Node 24 required'};
const card = {
  shareScope: 'shareable',
  kind: 'fact',
  title: 'Runtime Node 24',
  content: 'Node 24 is required',
  applicability: 'example',
  sourceType: 'user_assertion',
  createdAt: 1,
};

async function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'membridge-http-'));
  const app = createTeamServer({dataDir, tokens: [firstToken, secondToken]});
  t.after(async () => {
    await app.close();
    rmSync(dataDir, {recursive: true, force: true});
  });
  const {port} = await app.listen();
  const url = `http://127.0.0.1:${port}/v4`;
  const post = (token, operation, input = {}, options = {}) => fetch(url, {
    method: 'POST',
    headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json', ...options.headers},
    body: options.raw ?? JSON.stringify({teamId: 'team', projectId: 'project', operation, input, ...options.fields}),
  });
  const call = async (...args) => {
    const response = await post(...args);
    const body = await response.json();
    return {status: response.status, ...body};
  };
  return {post, call};
}

test('another authenticated client can append proof and feedback without mutating body or ownership', async t => {
  const {call} = await fixture(t);
  const {result: first} = await call(firstToken, 'execute', {
    operationId: 'first',
    action: 'add',
    cardId: 'card-1',
    payload: {card, evidence: [evidence]},
  });
  assert.equal((await call(firstToken, 'search', {query: 'Node'})).result.items[0].isMine, true);
  assert.equal((await call(secondToken, 'detail', {cardId: first.cardId})).result.items[0].isMine, false);
  const obs = await call(secondToken, 'execute', {
    operationId: 'obs-1',
    action: 'observe',
    cardId: first.cardId,
    payload: {evidence: [{evidenceId: 'fixed', sourceKind: 'tool', observedAt: 2, excerpt: 'Node 26 observed'}]},
  });
  assert.equal(obs.result.revision, 2);
  const head = (await call(firstToken, 'detail', {cardId: first.cardId})).result.items[0];
  assert.equal(head.content, card.content);
  assert.equal(head.isMine, true);
  assert.equal(head.evidence.length, 2);
  assert.ok(!Object.hasOwn(head, 'authorId') && !Object.hasOwn(head, 'evidenceAuthors'));
  const rev1 = (await call(firstToken, 'detail', {cardId: first.cardId, revision: 1})).result.items[0];
  assert.equal(rev1.evidence.length, 1);
  assert.equal((await call(secondToken, 'status', {cardIds: [first.cardId]})).result.items[0].isMine, false);
});

test('write receipts are credential-specific and idempotent', async t => {
  const {call} = await fixture(t);
  const cmdA = {operationId: 'shared', action: 'add', cardId: 'card-a', payload: {card, evidence: [evidence]}};
  const cmdB = {operationId: 'shared', action: 'add', cardId: 'card-b', payload: {card, evidence: [{...evidence, evidenceId: 'ev-b'}]}};
  const first = await call(firstToken, 'execute', cmdA);
  assert.deepEqual((await call(firstToken, 'execute', cmdA)).result, first.result);
  const second = await call(secondToken, 'execute', cmdB);
  assert.equal(second.status, 200);
  assert.notEqual(second.result.cardId, first.result.cardId);
  assert.equal((await call(firstToken, 'search', {query: ''})).result.items.length, 2);
});

test('strict requests reject private locators, spoofed envelopes, origin, oversize, and legacy ops', async t => {
  const {post, call} = await fixture(t);
  const badLocator = {
    operationId: 'r',
    action: 'add',
    cardId: 'c1',
    payload: {card, evidence: [{...evidence, locator: 'session:local:3'}]},
  };
  assert.equal((await call(firstToken, 'execute', badLocator)).error.code, 'invalid_shape');
  assert.equal((await call(firstToken, 'facts', {}, {fields: {actor: {id: 'fake', role: 'reviewer'}}})).status, 400);
  assert.equal((await post(firstToken, 'facts', {}, {headers: {origin: 'https://example.invalid'}})).status, 403);
  assert.equal((await post(firstToken, 'facts', {}, {raw: 'x'.repeat(70000)})).status, 413);
  for (const legacyAction of ['approve', 'correct', 'learn', 'withdraw', 'block']) {
    assert.equal((await call(firstToken, 'execute', {operationId: 'r', action: legacyAction, cardId: 'c1', payload: {}})).error.code, 'invalid_operation');
  }
});
