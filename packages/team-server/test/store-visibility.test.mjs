import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {MemoryStore} from '../src/store.mjs';

const scope = {kind: 'team', teamId: 'acme', projectId: 'api'};
const contributor = {id: 'alice-admin', role: 'contributor'};
const reviewer = {id: 'carol-admin', role: 'reviewer'};
const reader = {id: 'bob-admin', role: 'reader'};
const agent = {id: 'alice', type: 'member'};
const otherAgent = {id: 'bob', type: 'member'};
const now = 2000;
const open = (filename = ':memory:', project = scope, clock = () => now) => new MemoryStore({filename, scope: project, clock});
const proof = (evidenceId = 'e1') => ({evidenceId, sourceKind: 'user_assertion', observedAt: 1000, excerpt: 'Release note'});
const makeCard = (title, content) => ({
  shareScope: 'shareable',
  kind: 'fact',
  title,
  content,
  applicability: 'api v2',
  sourceType: 'user_assertion',
  createdAt: 1000,
});
function add(store, operationId, cardId, title, content) {
  return store.execute({operationId, action: 'add', cardId, payload: {card: makeCard(title, content), evidence: [proof(`ev-${cardId}`)]}}, agent).cardId;
}

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'visibility-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return join(dir, 'memory.sqlite');
}

test('blocking gates current and historical reads without changing card revisions or store revision', t => {
  const filename = database(t);
  let store = open(filename);
  try {
    const id = add(store, 'one', 'card-1', 'Widget', 'Widget release');
    const fallback = add(store, 'two', 'card-2', 'Release notes', 'Widget support');
    store.execute({
      operationId: 'obs-1',
      action: 'observe',
      cardId: id,
      payload: {evidence: [proof('ev-2')]},
    }, otherAgent);
    const original = store.detail(id, otherAgent).items[0];
    const old = store.detail(id, otherAgent, {revision: 1}).items[0];
    const storeRev = store.revision;
    assert.equal(store.search('Widget', otherAgent, {limit: 1}).items[0].cardId, id);
    const audit = [{actorId: contributor.id, at: now, blocked: true}];
    assert.deepEqual(store.setVisibility(id, {blocked: true, expectedStateVersion: 0}, contributor), {blocked: true, stateVersion: 1, audit});
    assert.deepEqual(store.detail(id, otherAgent, {revision: 1}).items, []);
    assert.deepEqual(store.detail(id, otherAgent).items, []);
    assert.equal(store.search('Widget', otherAgent, {limit: 1}).items[0].cardId, fallback);
    assert.equal(store.search('', otherAgent, {limit: 1}).items[0].cardId, fallback);
    assert.deepEqual(store.status([id], otherAgent).items, [{cardId: id, state: 'blocked', stateVersion: 1}]);
    assert.equal(store.revision, storeRev);
    assert.throws(() => store.setVisibility(id, {blocked: true, expectedStateVersion: 0}, contributor), {code: 'state_version_conflict'});
    assert.throws(() => store.setVisibility(id, {blocked: false, expectedStateVersion: 1}, reader), {code: 'forbidden'});
    assert.throws(() => store.setVisibility(id, {blocked: false, expectedStateVersion: 1}, agent), {code: 'forbidden'});
    assert.deepEqual(store.setVisibility(id, {blocked: true, expectedStateVersion: 1}, contributor), {blocked: true, stateVersion: 1, audit});
    store.close();

    const later = now + 100 * 86400000;
    store = open(filename, scope, () => later);
    assert.equal(store.adminDetail(id).blocked, true);
    assert.deepEqual(store.detail(id, otherAgent, {revision: 1}).items, []);
    const undone = store.setVisibility(id, {blocked: false, expectedStateVersion: 1}, reviewer);
    assert.deepEqual(undone, {blocked: false, stateVersion: 2, audit: [...audit, {actorId: reviewer.id, at: later, blocked: false}]});
    assert.deepEqual(store.detail(id, otherAgent, {revision: 1}).items[0], old);
    assert.deepEqual(store.detail(id, otherAgent).items[0], original);
    assert.deepEqual(store.detail(id, otherAgent, {revision: 123}).items, []);
    assert.throws(() => store.detail(id, otherAgent, {revision: 0}), {code: 'invalid_revision'});
  } finally {
    store.close();
  }
});

test('visibility CAS does not load card body JSON', t => {
  const filename = database(t);
  const store = open(filename);
  const db = new DatabaseSync(filename);
  try {
    const id = add(store, 'one', 'card-1', 'Widget', 'Original');
    db.exec('DROP TRIGGER cards_immutable_body');
    db.prepare('UPDATE cards SET pitfall_json = ? WHERE card_id = ?').run('not JSON', id);
    const parse = t.mock.method(JSON, 'parse');
    try {
      assert.throws(() => store.setVisibility(id, {blocked: true, expectedStateVersion: 1}, contributor), {code: 'state_version_conflict'});
      assert.deepEqual(store.setVisibility(id, {blocked: true, expectedStateVersion: 0}, contributor), {
        blocked: true, stateVersion: 1, audit: [{actorId: contributor.id, at: now, blocked: true}],
      });
      assert.equal(parse.mock.callCount(), 0);
    } finally {
      parse.mock.restore();
    }
    assert.deepEqual(store.detail(id, otherAgent, {revision: 1}).items, []);
    assert.deepEqual(store.detail(id, otherAgent).items, []);
  } finally {
    db.close();
    store.close();
  }
});

test('admin list applies literal query and visibility before paging, in ID order', () => {
  const store = open();
  try {
    const matching = ['m0', 'm1', 'm2'].map((op, i) => add(store, op, `card-m-${i}`, 'Sämé', 'Literal %_ WiDgEt')).sort();
    add(store, 'other', 'card-other', 'Different', 'Literal AB widget');
    store.setVisibility(matching[0], {blocked: true, expectedStateVersion: 0}, contributor);
    assert.deepEqual(store.adminList({query: '%_ widget', status: 'normal', page: 2, pageSize: 1}), {
      items: [{cardId: matching[2], title: 'Sämé', shareScope: 'shareable', blocked: false, stateVersion: 0, revision: 1}],
      total: 2,
    });
    assert.deepEqual(store.adminList({query: 'SÄMÉ', status: 'blocked'}), {
      items: [{cardId: matching[0], title: 'Sämé', shareScope: 'shareable', blocked: true, stateVersion: 1, revision: 1}],
      total: 1,
    });
    for (let i = 0; i < 50; i++) add(store, `extra-${i}`, `card-x-${i}`, 'Extra', 'Another note');
    assert.equal(store.adminList({pageSize: 100}).items.length, 50);
    assert.deepEqual(store.adminList({page: Number.MAX_SAFE_INTEGER, pageSize: 50}), {items: [], total: 54});
    for (const opts of [{page: 0}, {page: 1.5}, {pageSize: 0}, {pageSize: '20'}]) {
      assert.throws(() => store.adminList(opts), {code: 'invalid_page'});
    }
    assert.equal(store.adminDetail('unknown'), null);
    assert.throws(() => store.setVisibility('unknown', {blocked: true, expectedStateVersion: 0}, contributor), {code: 'not_found'});
  } finally {
    store.close();
  }
});

test('visibility audit keeps each transition but returns only the latest 100 in order', t => {
  const filename = database(t);
  let time = now;
  const store = open(filename, scope, () => time);
  const db = new DatabaseSync(filename);
  try {
    const id = add(store, 'one', 'card-1', 'Widget', 'Original');
    let state;
    for (let i = 0; i < 102; i++) {
      time = now + i;
      state = store.setVisibility(id, {blocked: i % 2 === 0, expectedStateVersion: i}, contributor);
    }
    assert.equal(state.stateVersion, 102);
    assert.equal(state.blocked, false);
    assert.deepEqual(state.audit, Array.from({length: 100}, (_, i) => ({actorId: contributor.id, at: now + i + 2, blocked: i % 2 === 0})));
    assert.equal(db.prepare('SELECT count(*) AS n FROM visibility_audit WHERE card_id = ?').get(id).n, 102);
  } finally {
    db.close();
    store.close();
  }
});
