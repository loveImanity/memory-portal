import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openLedger} from '../packages/dsh-plugin/src/learning/ledger.mjs';
import {MemoryStore as TeamStore} from '../packages/team-server/src/store.mjs';

const unit = i => Array.from({length: 768}, (_, n) => Number(n === i));
const provider = {
  fingerprint: 'synthetic-v1',
  dimensions: 768,
  embed: async text => (text.includes('other') ? [unit(1)] : [unit(0), unit(2)]),
};
const queryOf = (vector = unit(0), fingerprint = provider.fingerprint) => ({fingerprint, vector});
const wsId = 'a'.repeat(64);
const teamScope = {kind: 'team', teamId: 'acme', projectId: 'api'};
const teamActor = {id: 'alice', role: 'reviewer'};

for (const name of ['personal', 'team']) {
  function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), `vector-v4-${name}-`));
    if (name === 'personal') {
      let ledger = openLedger({dir, clock: () => 2000, embedding: provider});
      const dbPath = join(dir, 'personal.sqlite');
      t.after(() => {
        ledger.close();
        rmSync(dir, {recursive: true, force: true});
      });
      return {
        dbPath,
        get handle() { return ledger; },
        reopen() {
          ledger.close();
          ledger = openLedger({dir, clock: () => 2000, embedding: provider});
        },
        async add(reqId, {content = 'automobile', title = 'Transport', shareScope = 'personal', embedding} = {}) {
          const batch = {
            workspaceId: wsId,
            actorType: 'owner',
            actorId: 'owner',
            key: {kind: 'owner', requestId: reqId},
            operations: [{
              action: 'add',
              shareScope,
              kind: 'fact',
              title,
              content,
              applicability: 'test',
              sourceType: 'user_assertion',
              evidence: [{evidenceId: `ev-${reqId}`, sourceKind: 'user_assertion', observedAt: 1, excerpt: content}],
            }],
            summary: title,
          };
          const useLedger = embedding ? openLedger({dir, clock: () => 2000, embedding}) : ledger;
          try {
            const prepared = await useLedger.prepare(batch);
            const res = useLedger.commit(batch, {prepared});
            return {cardId: res.items[0].cardId, revision: 1};
          } finally {
            if (embedding) useLedger.close();
          }
        },
        lexical: (q, opts) => ledger.searchLexical(wsId, q, opts).cards,
        semantic: (q, opts) => ledger.searchSemantic(wsId, q, opts),
        backfill: (emb, opts) => {
          ledger.close();
          ledger = openLedger({dir, clock: () => 2000, embedding: emb});
          return ledger.backfill(opts);
        },
        block: (cardId, expectedStateVersion = 0) => ledger.setVisibility(cardId, {workspaceId: wsId, state: 'blocked', expectedStateVersion, updatedBy: 'owner'}),
        restore: (cardId, expectedStateVersion = 1) => ledger.setVisibility(cardId, {workspaceId: wsId, state: 'visible', expectedStateVersion, updatedBy: 'owner'}),
        observe: async (reqId, cardId) => {
          const batch = {
            workspaceId: wsId,
            actorType: 'owner',
            actorId: 'owner',
            key: {kind: 'owner', requestId: reqId},
            operations: [{
              action: 'observe',
              target: cardId,
              evidence: [{evidenceId: `ev-${reqId}`, sourceKind: 'user_assertion', observedAt: 2, excerpt: 'observed'}],
            }],
            summary: 'observe',
          };
          const prepared = await ledger.prepare(batch);
          return ledger.commit(batch, {prepared});
        },
      };
    }

    const dbPath = join(dir, 'team.sqlite');
    let store = new TeamStore({filename: dbPath, scope: teamScope, clock: () => 2000});
    t.after(() => {
      store.close();
      rmSync(dir, {recursive: true, force: true});
    });
    const makeCmd = (reqId, {content = 'automobile', title = 'Transport', cardId = `card-${reqId}`} = {}) => ({
      operationId: reqId,
      action: 'add',
      cardId,
      payload: {
        card: {
          shareScope: 'shareable',
          kind: 'fact',
          title,
          content,
          applicability: 'test',
          sourceType: 'user_assertion',
          createdAt: 1000,
        },
        evidence: [{evidenceId: `ev-${reqId}`, sourceKind: 'user_assertion', observedAt: 1, excerpt: content}],
      },
    });
    return {
      dbPath,
      get handle() { return store; },
      reopen() {
        store.close();
        store = new TeamStore({filename: dbPath, scope: teamScope, clock: () => 2000});
      },
      async add(reqId, opts = {}) {
        const command = makeCmd(reqId, opts);
        const prepared = await store.prepare(command, opts.embedding ?? provider);
        const receipt = store.execute(command, teamActor, {prepared});
        return {cardId: receipt.cardId, revision: receipt.revision};
      },
      lexical: (q, opts) => store.search(q, teamActor, opts).items,
      semantic: (q, opts) => store.semanticSearch(q.vectors ? q : {fingerprint: q.fingerprint, vectors: [q.vector]}, teamActor, opts),
      backfill: (emb, opts) => store.backfill(emb, opts),
      block: (cardId, expectedStateVersion = 0) => store.setVisibility(cardId, {blocked: true, expectedStateVersion}, teamActor),
      restore: (cardId, expectedStateVersion = 1) => store.setVisibility(cardId, {blocked: false, expectedStateVersion}, teamActor),
      observe: async (reqId, cardId) => store.execute({
        operationId: reqId,
        action: 'observe',
        cardId,
        payload: {evidence: [{evidenceId: `ev-${reqId}`, sourceKind: 'user_assertion', observedAt: 2, excerpt: 'observed'}]},
      }, teamActor),
      makeCmd,
    };
  }

  test(`${name}: v4 durable chunk-max cosine search, thresholds, no lexical prefilter or zero-hit fallback`, async t => {
    const f = fixture(t);
    const first = await f.add('add-1');
    await f.add('add-2', {content: 'other', title: 'Other'});
    assert.equal(f.lexical('vehicle').length, 0);
    const hit = f.semantic(queryOf(unit(2)));
    assert.deepEqual((hit.cards ?? hit.items).map(c => c.cardId), [first.cardId]);
    const miss = f.semantic(queryOf(unit(3)));
    assert.deepEqual({rows: miss.cards ?? miss.items, incomplete: miss.incomplete}, {rows: [], incomplete: false});
    const multi = f.semantic({...queryOf(), vectors: [unit(0), unit(1)], vector: undefined});
    assert.equal((multi.cards ?? multi.items).length, 2);
    assert.equal((f.semantic(queryOf(unit(0)), {threshold: 1}).cards ?? f.semantic(queryOf(unit(0)), {threshold: 1}).items).length, 1);
    for (const vector of [[1], Array(768).fill(0), [NaN, ...unit(0).slice(1)]]) {
      const pattern = name === 'team' && Number.isNaN(vector[0]) ? /invalid_json/ : /invalid_vector/;
      assert.throws(() => f.semantic(queryOf(vector)), pattern);
    }
    assert.throws(() => f.semantic(queryOf(), {threshold: 2}), /invalid_threshold/);
    f.reopen();
    const after = f.semantic(queryOf());
    assert.equal((after.cards ?? after.items)[0].cardId, first.cardId);
  });

  test(`${name}: v4 calibrated cutoff accepts paraphrases above 0.74 without overriding stricter settings`, async t => {
    const f = fixture(t);
    await f.add('cut-1');
    const at = score => queryOf([score, Math.sqrt(1 - score ** 2), ...Array(766).fill(0)]);
    assert.equal((f.semantic(at(0.739)).cards ?? f.semantic(at(0.739)).items).length, 0);
    assert.equal((f.semantic(at(0.741)).cards ?? f.semantic(at(0.741)).items).length, 1);
    assert.equal((f.semantic(at(0.741), {threshold: 0.8}).cards ?? f.semantic(at(0.741), {threshold: 0.8}).items).length, 0);
  });

  test(`${name}: v4 observe reuses immutable card vectors and blocking hides card from search & backfill`, async t => {
    const f = fixture(t);
    const first = await f.add('reuse-1');
    await f.observe('obs-1', first.cardId);
    const found = f.semantic(queryOf());
    assert.equal((found.cards ?? found.items)[0].revision, 2);
    f.block(first.cardId, 0);
    const hidden = f.semantic(queryOf());
    assert.deepEqual({rows: hidden.cards ?? hidden.items, incomplete: hidden.incomplete}, {rows: [], incomplete: false});
    assert.equal((await f.backfill({...provider, fingerprint: 'synthetic-v2'})).indexed, 0);
    f.restore(first.cardId, 1);
    assert.equal((await f.backfill({...provider, fingerprint: 'synthetic-v2'})).indexed, 1);
    const restored = f.semantic(queryOf(unit(0), 'synthetic-v2'));
    assert.equal((restored.cards ?? restored.items)[0].cardId, first.cardId);
  });

  test(`${name}: v4 failed embedding persists pending and bounded resumable backfill + upgrade recover`, async t => {
    const f = fixture(t);
    const broken = {...provider, embed: async () => { throw Error('offline secret'); }};
    await f.add('fail-1', {embedding: broken});
    await f.add('fail-2', {content: 'other', title: 'Other', embedding: broken});
    f.reopen();
    const initial = f.semantic(queryOf());
    assert.deepEqual({rows: initial.cards ?? initial.items, incomplete: initial.incomplete}, {rows: [], incomplete: true});
    const firstPage = await f.backfill(provider, {limit: 1});
    assert.equal(firstPage.indexed, 1);
    assert.equal(firstPage.incomplete, true);
    assert.ok(firstPage.cursor);
    const secondPage = await f.backfill(provider, {limit: 1, cursor: firstPage.cursor});
    assert.equal(secondPage.indexed, 1);
    assert.equal(secondPage.incomplete, false);

    const upgraded = {...provider, fingerprint: 'synthetic-v2'};
    assert.equal(f.semantic(queryOf(unit(0), upgraded.fingerprint)).incomplete, true);
    const failUpgrade = await f.backfill({...upgraded, embed: async () => { throw Error('private detail'); }});
    assert.equal(failUpgrade.indexed, 0);
    assert.equal(failUpgrade.incomplete, true);
    const db = new DatabaseSync(f.dbPath, {readOnly: true});
    try {
      const row = db.prepare('SELECT fingerprint, state, error FROM learning_vector_state LIMIT 1').get();
      assert.deepEqual({...row}, {fingerprint: upgraded.fingerprint, state: 'pending', error: 'embedding_unavailable'});
    } finally {
      db.close();
    }
    assert.equal((await f.backfill(upgraded)).indexed, 2);
    assert.equal(f.semantic(queryOf(unit(0), upgraded.fingerprint)).incomplete, false);
  });

  test(`${name}: v4 score ties sort by cardId and vector table triggers abort atomically`, async t => {
    const f = fixture(t);
    const a = await f.add('tie-a', {title: 'First'});
    const b = await f.add('tie-b', {title: 'Second'});
    const found = f.semantic(queryOf());
    assert.deepEqual((found.cards ?? found.items).map(c => c.cardId), [a.cardId, b.cardId].sort());

    const db = new DatabaseSync(f.dbPath);
    try {
      db.exec("CREATE TRIGGER fail_vec BEFORE INSERT ON learning_vector_chunks BEGIN SELECT RAISE(ABORT,'synthetic vector failure'); END");
      await assert.rejects(() => f.add('atomic-1'), /synthetic vector failure/);
      db.exec('DROP TRIGGER fail_vec');
    } finally {
      db.close();
    }
    assert.equal(f.lexical('').length, 2);
    const recovered = await f.add('atomic-1');
    assert.ok(recovered.cardId);
    assert.equal(f.lexical('').length, 3);
  });

  test(`${name}: v4 cancellation aborts prepare without storing vectors`, async t => {
    const f = fixture(t);
    const controller = new AbortController();
    const cancelProvider = {
      ...provider,
      embed: async () => {
        controller.abort();
        return [unit(0)];
      },
    };
    if (name === 'personal') {
      const batch = {
        workspaceId: wsId,
        actorType: 'owner',
        actorId: 'owner',
        key: {kind: 'owner', requestId: 'cancel-1'},
        operations: [{
          action: 'add',
          shareScope: 'personal',
          kind: 'fact',
          title: 'Cancel',
          content: 'Cancel',
          applicability: 'test',
          sourceType: 'user_assertion',
          evidence: [{evidenceId: 'ev-cancel-1', sourceKind: 'user_assertion', observedAt: 1, excerpt: 'Cancel'}],
        }],
        summary: 'cancel',
      };
      const cancelDir = mkdtempSync(join(tmpdir(), 'vector-v4-cancel-'));
      const cancelLedger = openLedger({dir: cancelDir, clock: () => 2000, embedding: cancelProvider});
      try {
        await assert.rejects(cancelLedger.prepare(batch, controller.signal), {name: 'AbortError'});
      } finally {
        cancelLedger.close();
        rmSync(cancelDir, {recursive: true, force: true});
      }
    } else {
      await assert.rejects(f.handle.prepare(f.makeCmd('cancel-1'), cancelProvider, controller.signal), {name: 'AbortError'});
    }
  });
}
