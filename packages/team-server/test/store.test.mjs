import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MemoryStore} from '../src/store.mjs';

const team = {kind: 'team', teamId: 'acme', projectId: 'api'};
const alice = {id: 'alice', type: 'member'};
const bob = {id: 'bob', type: 'member'};
const personal = {kind: 'personal', ownerId: 'alice'};

function makeCard(overrides = {}) {
  return {
    shareScope: 'shareable',
    kind: 'fact',
    title: 'API requires Node 24',
    content: 'API requires Node 24 for node:sqlite.',
    applicability: 'api v2 / Windows',
    sourceType: 'user_assertion',
    createdAt: 1000,
    ...overrides,
  };
}
function ev(evidenceId = 'e1', overrides = {}) {
  return {evidenceId, sourceKind: 'user_assertion', observedAt: 1000, excerpt: 'API requires Node 24', ...overrides};
}
function fixture(t, scope = team) {
  const dir = mkdtempSync(join(tmpdir(), 'mem-v4-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const filename = join(dir, 'memory.sqlite');
  const store = new MemoryStore({filename, scope, clock: () => 2000});
  return {store, filename};
}
function addCard(store, actor = alice, cardId = 'card-1', changes = {}, operationId = 'add1', evidence = [ev()]) {
  return store.execute({operationId, action: 'add', cardId, payload: {card: makeCard(changes), evidence}}, actor);
}

test('multi-keyword recall matches identifiers cleanly', t => {
  const {store} = fixture(t);
  try {
    const receipt = addCard(store, alice, 'card-w', {
      title: 'Widget-742 项目要求 Node.js 24 运行环境。',
      content: 'Widget-742 项目要求 Node.js 24 运行环境。',
    });
    assert.equal(store.search('Widget-742 Node.js 版本要求', bob).items[0].cardId, receipt.cardId);
    assert.equal(store.search('% _', bob).items.length, 0);
    assert.equal(store.search('no-match', bob).items.length, 0);
  } finally {
    store.close();
  }
});

test('shareable fact, preference and pitfall are accepted; personal scope is rejected', t => {
  const {store} = fixture(t);
  try {
    addCard(store, alice, 'c-pref', {kind: 'preference'}, 'op-pref');
    assert.equal(store.detail('c-pref', bob).items[0].kind, 'preference');
    assert.throws(() => addCard(store, alice, 'c-priv', {shareScope: 'personal'}, 'op-priv'), {code: 'invalid_share_scope'});
    assert.throws(() => addCard(store, alice, 'c-pit-bad', {kind: 'pitfall'}, 'op-pit-bad'), {code: 'invalid_pitfall'});
    addCard(store, alice, 'c-pit', {
      kind: 'pitfall',
      pitfall: {symptom: 'SQL import fails', cause: 'version mismatch', resolution: 'Use Node 24', verification: 'integration test exit 0'},
    }, 'op-pit');
    assert.equal(store.detail('c-pit', alice).items[0].pitfall.verification, 'integration test exit 0');
  } finally {
    store.close();
  }
});

test('idempotent request survives reopen and conflicting payload is rejected', t => {
  const {store, filename} = fixture(t);
  const first = addCard(store);
  store.close();
  const next = new MemoryStore({filename, scope: team, clock: () => 3000});
  try {
    assert.deepEqual(addCard(next), first);
    assert.throws(() => addCard(next, alice, 'card-1', {title: 'different'}), {code: 'idempotency_conflict'});
    assert.equal(next.search('', alice).items.length, 1);
  } finally {
    next.close();
  }
});

test('team store rejects personal scope and scope mismatch on reopen', t => {
  assert.throws(() => new MemoryStore({filename: ':memory:', scope: personal}), {code: 'invalid_scope'});
  const {store, filename} = fixture(t);
  store.close();
  assert.throws(() => new MemoryStore({filename, scope: {kind: 'team', teamId: 'acme', projectId: 'other'}}), {code: 'scope_mismatch'});
});

test('observe appends evidence without mutating body, ownership, or original sourceTime', t => {
  const {store} = fixture(t);
  try {
    addCard(store);
    const before = store.detail('card-1', alice).items[0];
    store.execute({
      operationId: 'obs-1',
      action: 'observe',
      cardId: 'card-1',
      payload: {evidence: [ev('e2', {sourceKind: 'tool', observedAt: 9999})]},
    }, bob);
    const after = store.detail('card-1', alice).items[0];
    assert.equal(after.revision, 2);
    assert.equal(after.contentRevision, 1);
    assert.equal(after.content, before.content);
    assert.equal(after.isMine, true);
    assert.equal(store.detail('card-1', bob).items[0].isMine, false);
    assert.equal(after.firstSourceAt, 1000);
    assert.equal(after.lastSourceAt, 1000);
    assert.deepEqual(store.detail('card-1', alice, {revision: 1}).items[0], before);
  } finally {
    store.close();
  }
});

test('search ranks across all cards, not a prefix; Chinese and literal queries work', t => {
  const {store} = fixture(t);
  try {
    for (let i = 0; i < 60; i++) addCard(store, alice, `c-${i}`, {title: 'Background ' + i}, `op-${i}`, [ev(`e-${i}`)]);
    addCard(store, alice, 'rare', {title: '稀有故障排查秘诀', content: '中文经验'}, 'op-rare', [ev('e-rare')]);
    assert.equal(store.search('稀有故障', alice).items[0].cardId, 'rare');
    assert.deepEqual(store.search('" OR 1=1 --', alice).items, []);
  } finally {
    store.close();
  }
});
