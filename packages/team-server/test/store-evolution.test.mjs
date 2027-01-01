import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MemoryStore} from '../src/store.mjs';

const team = {kind: 'team', teamId: 'acme', projectId: 'api'};
const alice = {id: 'alice', type: 'member'};
const bob = {id: 'bob', type: 'member'};
const reviewer = {id: 'reviewer', type: 'member'};
const fixture = t => {
  const store = new MemoryStore({filename: ':memory:', scope: team, clock: () => 2000});
  t.after(() => store.close());
  return store;
};
const proof = (evidenceId, overrides = {}) => ({evidenceId, sourceKind: 'user_assertion', observedAt: 1000, excerpt: `API uses Node 24 (${evidenceId})`, ...overrides});
const fact = (overrides = {}) => ({
  shareScope: 'shareable',
  kind: 'fact',
  title: 'API runtime',
  content: 'API uses Node 24',
  applicability: 'API v2',
  sourceType: 'user_assertion',
  createdAt: 1000,
  ...overrides,
});

test('append history preserves immutable revisions and server-assigned feedback actors', t => {
  const store = fixture(t);
  store.execute({operationId: 'op-1', action: 'add', cardId: 'c1', payload: {card: fact(), evidence: [proof('original')]}}, alice);
  const rev1 = store.detail('c1', alice).items[0];
  store.execute({operationId: 'op-2', action: 'observe', cardId: 'c1', payload: {evidence: [proof('obs', {sourceKind: 'tool'})]}}, reviewer);
  store.execute({
    operationId: 'op-3',
    action: 'feedback',
    cardId: 'c1',
    entityId: 'fb-1',
    payload: {
      feedback: {feedbackId: 'fb-1', verdict: 'verified', comment: 'Test passed', basis: 'execution', evaluatedAt: 2000, evidenceIds: ['test']},
      evidence: [proof('test', {sourceKind: 'tool'})],
    },
  }, reviewer);
  const head = store.detail('c1', bob).items[0];
  assert.equal(head.revision, 3);
  assert.equal(head.contentRevision, 1);
  assert.equal(head.isMine, false);
  assert.equal(head.feedbacks[0].actorId, 'reviewer');
  assert.equal(head.feedbacks[0].recordedBy, 'reviewer');
  assert.deepEqual(store.detail('c1', alice, {revision: 1}).items[0], rev1);
});

test('untrusted commands cannot set actor metadata or use legacy actions', t => {
  const store = fixture(t);
  assert.throws(
    () => store.execute({operationId: 'bad-1', action: 'add', cardId: 'c1', payload: {card: fact({authorId: reviewer.id}), evidence: [proof('p1')]}}, alice),
    {code: 'invalid_shape'},
  );
  assert.throws(
    () => store.execute({
      operationId: 'bad-2',
      action: 'feedback',
      cardId: 'c1',
      payload: {
        feedback: {feedbackId: 'fb-1', actorId: reviewer.id, verdict: 'support', comment: 'spoof', basis: 'analysis', evaluatedAt: null, evidenceIds: ['p1']},
        evidence: [proof('p1')],
      },
    }, alice),
    {code: 'invalid_shape'},
  );
  assert.throws(
    () => store.execute({operationId: 'bad-3', action: 'correct', cardId: 'c1', payload: {}}, alice),
    {code: 'invalid_operation'},
  );
  assert.equal(store.revision, '0');
});

test('lexical retrieval searches applicability and pitfall fields with Unicode folding', t => {
  const store = fixture(t);
  store.execute({
    operationId: 'p1',
    action: 'add',
    cardId: 'pit-1',
    payload: {
      card: fact({
        title: 'Service troubleshooting',
        content: 'Monitor the service',
        kind: 'pitfall',
        applicability: 'ПРИЛОЖЕНИЕ ４',
        pitfall: {symptom: 'database unreachable', cause: 'Épuisement des connexions', resolution: '接続数を増やす', verification: 'Prüflauf'},
      }),
      evidence: [proof('e1')],
    },
  }, alice);
  for (const query of ['приложение 4', 'database unreachable', 'epuisement', '接続数', 'pruflauf']) {
    assert.equal(store.search(query, alice, {limit: 1}).items[0]?.cardId, 'pit-1', query);
  }
});

test('lexical retrieval ranks full phrases over loose matches and recovers multilingual aliases', t => {
  const store = fixture(t);
  const put = (id, title, content) => store.execute({operationId: id, action: 'add', cardId: id, payload: {card: fact({title, content}), evidence: [proof(`e-${id}`)]}}, alice);
  put('alias', '连接池超时', '运行时错误');
  put('partial', 'Connection pool settings', 'Read the manual');
  put('exact', 'Troubleshooting connection pool timeout', 'Read the manual');
  assert.equal(store.search('connection pool timeout', alice, {limit: 1}).items[0]?.cardId, 'exact');
  assert.ok(store.search('connection pool timeout', alice).items.some(card => card.cardId === 'alias'));
  assert.equal(store.search('如何定位连接池出现的超时故障', alice, {limit: 1}).items[0]?.cardId, 'alias');
  assert.equal(store.search('pool settings', alice, {limit: 1}).items[0]?.cardId, 'partial');
});
