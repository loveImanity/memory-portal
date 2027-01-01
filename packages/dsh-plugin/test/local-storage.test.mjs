import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import {openLedger} from '../src/learning/ledger.mjs';
import {LOCAL_ACTOR_ID, openLocalDatabase, prepareLocalLibrary, resolveLocalDataDir} from '../src/local-storage.mjs';
import {syntheticEmbedding} from './support/synthetic-embedding.mjs';

const incompatible = {code: 'incompatible_library'};
const wsId = 'a'.repeat(64);

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'local-library-v4-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function bytes(dir) {
  return readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name)).toString('base64')]);
}

function writePriorFormat(dir, filename, schema) {
  const db = new DatabaseSync(join(dir, filename));
  try { db.exec(schema); }
  finally { db.close(); }
}

const priorFormats = {
  'personal.sqlite': `CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    INSERT INTO meta VALUES ('scope','{"kind":"personal","ownerId":"local"}'),('format','mnemon-personal-team/v2');`,
  'origins.sqlite': `CREATE TABLE identity(k INTEGER PRIMARY KEY,owner TEXT NOT NULL,secret TEXT NOT NULL);
    INSERT INTO identity VALUES (1,'local','${'0'.repeat(64)}');`,
  'session-progress.sqlite': `CREATE TABLE session_progress_owner(singleton INTEGER PRIMARY KEY,owner_id TEXT NOT NULL);
    INSERT INTO session_progress_owner VALUES (1,'local');`,
};

test('explicit absolute directory overrides DSH_HOME and explicit relative paths fail', t => {
  const dir = temp(t);
  assert.equal(resolveLocalDataDir(join(dir, 'chosen'), {DSH_HOME: join(dir, 'dsh')}), join(dir, 'chosen','.memory-portal-learning-04'));
  for (const path of ['relative/path', '', ' ', '~/home', null]) {
    assert.throws(() => resolveLocalDataDir(path, {DSH_HOME: dir}), {code: 'absolute_data_dir_required'});
  }
});

test('a missing or blank DSH_HOME falls back to .memory-portal-learning and matches Harness path rules', t => {
  const dir = temp(t);
  for (const env of [{}, {DSH_HOME: ''}, {DSH_HOME: ' \t'}]) {
    assert.equal(resolveLocalDataDir(undefined, env), join(homedir(), '.dsh', '.memory-portal-learning-04'));
  }
  assert.equal(resolveLocalDataDir(undefined, {DSH_HOME: dir}), join(dir, '.memory-portal-learning-04'));
  assert.equal(resolveLocalDataDir(undefined, {DSH_HOME: '~/synthetic'}), join(homedir(), 'synthetic', '.memory-portal-learning-04'));
  assert.equal(resolveLocalDataDir(undefined, {DSH_HOME: 'synthetic'}), resolve('synthetic', '.memory-portal-learning-04'));
});

test('preflight inspects an empty or missing directory without populating it', t => {
  const dir = temp(t);
  const missing = join(dir, 'not-created');
  assert.equal(prepareLocalLibrary(missing), undefined);
  assert.equal(existsSync(missing), false);
  assert.equal(prepareLocalLibrary(dir), undefined);
  assert.deepEqual(readdirSync(dir), []);
});

for (const [filename, schema] of Object.entries(priorFormats)) {
  test(`a lone legacy ${filename} without v4 portal-format.json is rejected untouched`, t => {
    const dir = temp(t);
    writePriorFormat(dir, filename, schema);
    const before = bytes(dir);
    assert.throws(() => prepareLocalLibrary(dir), incompatible);
    assert.throws(() => { const ledger = openLedger({dir}); ledger.close(); }, incompatible);
    assert.throws(() => { const db = openLocalDatabase(join(dir, 'personal.sqlite'), 'personal'); db.close(); }, incompatible);
    assert.deepEqual(bytes(dir), before);
  });
}

test('corrupt or wrong portal-format.json fails closed without modifying files', t => {
  for (const content of ['not-json', '{}', '{"kind":"team","version":4}', '{"kind":"personal","version":3}']) {
    const dir = temp(t);
    writeFileSync(join(dir, 'portal-format.json'), content);
    const before = bytes(dir);
    assert.throws(() => prepareLocalLibrary(dir), incompatible);
    assert.throws(() => openLedger({dir}), incompatible);
    assert.deepEqual(bytes(dir), before);
  }
});

test('read-only preflight preserves active v4 WAL bytes and reopened ledger sees records', async t => {
  const dir = temp(t);
  const ledger = openLedger({dir, embedding: syntheticEmbedding(), clock: () => 1000});
  try {
    const batch = {
      workspaceId: wsId,
      actorType: 'owner',
      actorId: 'owner',
      key: {kind: 'owner', requestId: 'wal-1'},
      operations: [{
        action: 'add',
        shareScope: 'personal',
        kind: 'fact',
        title: 'Active WAL fact',
        content: 'Persisted in v4 WAL.',
        applicability: 'synthetic',
        sourceType: 'user_assertion',
        evidence: [{evidenceId: 'ev-wal-1', sourceKind: 'user_assertion', observedAt: 1000, excerpt: 'Persisted in v4 WAL.'}],
      }],
      summary: 'wal fact',
    };
    const prepared = await ledger.prepare(batch);
    const res = ledger.commit(batch, {prepared});
    const before = bytes(dir);
    assert.ok(before.some(([name]) => name === 'portal-format.json'));
    prepareLocalLibrary(dir);
    assert.deepEqual(bytes(dir), before);

    const reopened = openLedger({dir, embedding: syntheticEmbedding(), clock: () => 2000});
    try {
      assert.equal(reopened.card(res.items[0].cardId).title, 'Active WAL fact');
    } finally {
      reopened.close();
    }
  } finally {
    ledger.close();
  }
});

test('simultaneous first v4 personal opens share one directory without SQLITE_BUSY', async t => {
  const dir = temp(t);
  const waiting = new Int32Array(new SharedArrayBuffer(4));
  const workerCode = `
    const {workerData} = require('node:worker_threads');
    (async () => {
      const {openLedger} = await import(workerData.url);
      const ready = new Int32Array(workerData.waiting);
      if (Atomics.add(ready, 0, 1) === 3) Atomics.notify(ready, 0);
      while (Atomics.load(ready, 0) < 4) Atomics.wait(ready, 0, Atomics.load(ready, 0), 50);
      const ledger = openLedger({dir: workerData.dir});
      ledger.close();
    })().catch(error => { throw error; });`;
  const results = await Promise.allSettled(Array.from({length: 4}, () => new Promise((ok, fail) => {
    const worker = new Worker(workerCode, {
      eval: true,
      workerData: {dir, waiting: waiting.buffer, url: new URL('../src/learning/ledger.mjs', import.meta.url).href},
    });
    worker.once('error', fail);
    worker.once('exit', code => (code ? fail(new Error(`worker exited ${code}`)) : ok()));
  })));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  const checkLedger = openLedger({dir});
  checkLedger.close();
});

test('switching library A and B isolates v4 cards and keeps LOCAL_ACTOR_ID', async t => {
  assert.equal(LOCAL_ACTOR_ID, 'local');
  const a = temp(t);
  const b = temp(t);
  async function seed(dir, keySuffix, title) {
    const ledger = openLedger({dir, embedding: syntheticEmbedding(), clock: () => 1000});
    try {
      const batch = {
        workspaceId: wsId,
        actorType: 'owner',
        actorId: 'owner',
        key: {kind: 'owner', requestId: `seed-${keySuffix}`},
        operations: [{
          action: 'add',
          shareScope: 'personal',
          kind: 'fact',
          title,
          content: title,
          applicability: 'synthetic',
          sourceType: 'user_assertion',
          evidence: [{evidenceId: `ev-${keySuffix}`, sourceKind: 'user_assertion', observedAt: 1000, excerpt: title}],
        }],
        summary: title,
      };
      const prepared = await ledger.prepare(batch);
      return ledger.commit(batch, {prepared}).items[0].cardId;
    } finally {
      ledger.close();
    }
  }
  const idA = await seed(a, 'fact-a', 'Fact A only');
  const idB = await seed(b, 'fact-b', 'Fact B only');
  const check = (dir, ownId, ownTitle, otherId) => {
    const ledger = openLedger({dir, embedding: syntheticEmbedding(), clock: () => 1000});
    try {
      assert.equal(ledger.card(ownId).title, ownTitle);
      assert.equal(ledger.card(otherId), null);
    } finally {
      ledger.close();
    }
  };
  check(a, idA, 'Fact A only', idB);
  check(b, idB, 'Fact B only', idA);
});
