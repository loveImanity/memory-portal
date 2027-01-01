import test from 'node:test';
import assert from 'node:assert/strict';
import {MemoryStore} from '../src/store.mjs';
import {learningSourceTimeOf} from '../src/source-time.mjs';

const actor = {id: 'alice', type: 'member'};
const scope = {kind: 'team', teamId: 'acme', projectId: 'api'};
const proof = (evidenceId, observedAt, sourceKind = 'user_assertion') => ({evidenceId, sourceKind, observedAt, excerpt: evidenceId});
const fact = (content = 'current') => ({
  shareScope: 'shareable',
  kind: 'fact',
  title: 'Runtime',
  applicability: 'API v2',
  content,
  sourceType: 'user_assertion',
  createdAt: 1000,
});

test('learningSourceTimeOf handles direct, partial, unknown, and epoch 0 timestamps', () => {
  assert.deepEqual(learningSourceTimeOf([]), {firstSourceAt: null, lastSourceAt: null, sourceTime: {trust: 'unknown', usable: 0, total: 0}});
  assert.deepEqual(learningSourceTimeOf([proof('a', 0), proof('b', 100), proof('c', 500, 'tool')]), {
    firstSourceAt: 0,
    lastSourceAt: 100,
    sourceTime: {trust: 'direct', usable: 2, total: 2},
  });
  assert.deepEqual(learningSourceTimeOf([proof('a', 10), proof('b', null)]), {
    firstSourceAt: 10,
    lastSourceAt: 10,
    sourceTime: {trust: 'partial', usable: 1, total: 2},
  });
});

test('appending older or tool evidence never rewrites original card sourceTime', t => {
  let now = 3000;
  const store = new MemoryStore({filename: ':memory:', scope, clock: () => ++now});
  t.after(() => store.close());
  store.execute({operationId: 'seed', action: 'add', cardId: 'c1', payload: {card: fact(), evidence: [proof('seed', 1000)]}}, actor);
  const before = store.detail('c1', actor).items[0];
  assert.equal(before.firstSourceAt, 1000);
  assert.equal(before.lastSourceAt, 1000);
  store.execute({operationId: 'obs-1', action: 'observe', cardId: 'c1', payload: {evidence: [proof('old', 100)]}}, actor);
  store.execute({operationId: 'obs-2', action: 'observe', cardId: 'c1', payload: {evidence: [proof('tool', 9000, 'tool')]}}, actor);
  const after = store.detail('c1', actor).items[0];
  assert.equal(after.revision, 3);
  assert.equal(after.firstSourceAt, 1000);
  assert.equal(after.lastSourceAt, 1000);
  assert.deepEqual(after.sourceTime, before.sourceTime);
});
