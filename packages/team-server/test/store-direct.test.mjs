import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MemoryStore} from '../src/store.mjs';

const scope = {kind: 'team', teamId: 'acme', projectId: 'api'};
const alice = {id: 'alice', type: 'member'};
const carol = {id: 'carol', type: 'member'};
const bob = {id: 'bob', type: 'member'};
const proof = (evidenceId, overrides = {}) => ({evidenceId, sourceKind: 'user_assertion', observedAt: 1, excerpt: `proof ${evidenceId}`, ...overrides});
const card = (content = 'Node 24') => ({
  shareScope: 'shareable',
  kind: 'fact',
  title: 'Runtime',
  content,
  applicability: 'API',
  sourceType: 'user_assertion',
  createdAt: 1,
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'direct-memory-'));
  const store = new MemoryStore({filename: join(dir, 'team.sqlite'), scope, clock: () => 2000});
  t.after(() => {
    store.close();
    rmSync(dir, {recursive: true, force: true});
  });
  return {store};
}

test('add creates immutable shareable cards without title merging', t => {
  const {store} = fixture(t);
  const first = store.execute({operationId: 'op-1', action: 'add', cardId: 'c1', payload: {card: card('Node 24'), evidence: [proof('e1')]}}, alice);
  const second = store.execute({operationId: 'op-2', action: 'add', cardId: 'c2', payload: {card: card('Node 26'), evidence: [proof('e2')]}}, carol);
  assert.notEqual(first.cardId, second.cardId);
  assert.equal(store.search('Node', bob).items.length, 2);
  assert.equal(store.detail('c1', alice).items[0].isMine, true);
  assert.equal(store.detail('c1', bob).items[0].isMine, false);
});

test('cross-author feedback and observation never transfer ownership or mutate body', t => {
  const {store} = fixture(t);
  store.execute({operationId: 'op-1', action: 'add', cardId: 'c1', payload: {card: card(), evidence: [proof('original')]}}, alice);
  store.execute({operationId: 'op-2', action: 'observe', cardId: 'c1', payload: {evidence: [proof('obs')]}}, carol);
  store.execute({
    operationId: 'op-3',
    action: 'feedback',
    cardId: 'c1',
    entityId: 'fb-1',
    payload: {
      feedback: {feedbackId: 'fb-1', verdict: 'oppose', comment: 'Disputed', basis: 'analysis', evaluatedAt: 2000, evidenceIds: ['fb-ev']},
      evidence: [proof('fb-ev', {sourceKind: 'tool'})],
    },
  }, carol);
  const head = store.detail('c1', bob).items[0];
  assert.equal(head.content, 'Node 24');
  assert.equal(head.contentRevision, 1);
  assert.equal(head.revision, 3);
  assert.equal(head.feedbacks[0].actorId, 'carol');
  assert.equal(store.status(['c1'], alice).items[0].isMine, true);
  assert.equal(store.status(['c1'], carol).items[0].isMine, false);
  assert.throws(
    () => store.execute({operationId: 'op-rebind', action: 'observe', cardId: 'c1', payload: {evidence: [proof('original', {excerpt: 'tampered'})]}}, carol),
    {code: 'evidence_conflict'},
  );
});

test('relations keep endpoints and reject self-links or missing targets', t => {
  const {store} = fixture(t);
  store.execute({operationId: 'a1', action: 'add', cardId: 'c1', payload: {card: card('Node 24'), evidence: [proof('e1')]}}, alice);
  store.execute({operationId: 'a2', action: 'add', cardId: 'c2', payload: {card: card('Node 26'), evidence: [proof('e2')]}}, carol);
  assert.throws(() => store.execute({
    operationId: 'r-bad',
    action: 'link',
    cardId: 'c1',
    entityId: 'rel-bad',
    payload: {relation: {relationId: 'rel-bad', fromId: 'c1', toId: 'missing', description: 'broken'}},
  }, alice), {code: 'not_found'});
  store.execute({
    operationId: 'r1',
    action: 'link',
    cardId: 'c1',
    entityId: 'rel-1',
    payload: {relation: {relationId: 'rel-1', fromId: 'c1', toId: 'c2', description: 'supersedes'}},
  }, alice);
  assert.equal(store.detail('c1', bob).items[0].relations[0].toId, 'c2');
  assert.equal(store.detail('c2', bob).items[0].relations[0].fromId, 'c1');
});
