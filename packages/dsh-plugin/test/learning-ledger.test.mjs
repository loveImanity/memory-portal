import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {digest} from '../src/domain.mjs';
import {openLedger} from '../src/learning/ledger.mjs';
import {LOCAL_LIBRARY_FILES} from '../src/local-storage.mjs';

function makeTemp(t, prefix = 'mp-f2-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function dirSnapshot(dir) {
  return readdirSync(dir)
    .sort()
    .map(name => {
      const full = join(dir, name);
      const info = statSync(full);
      return [name, info.isDirectory() ? 'dir' : readFileSync(full).toString('base64')];
    });
}

function unit(index) {
  return Array.from({length: 768}, (_, i) => (i === index ? 1 : 0));
}

function syntheticEmbedding({fail = false, fingerprint = 'synthetic-v1'} = {}) {
  return {
    fingerprint,
    dimensions: 768,
    async embed(text, signal) {
      signal?.throwIfAborted();
      if (fail) throw new Error('offline synthetic embedding failure');
      if (text.includes('beta-vector')) return [unit(1)];
      if (text.includes('gamma-vector')) return [unit(2)];
      return [unit(0)];
    },
  };
}

function makeOrigin(sessionId, turn, seq, text, overrides = {}) {
  return {
    workspaceId: 'ws-1',
    sessionId,
    turn,
    startSeq: turn * 10,
    throughSeq: turn * 10 + 9,
    seq,
    role: 'user',
    textDigest: digest(text),
    ...overrides,
  };
}

function makeEvidence(evidenceId, {
  sourceKind = 'user_assertion',
  observedAt = 1000,
  excerpt = `Evidence ${evidenceId}`,
  sessionId = 's1',
  turn = 1,
  seq = 11,
  origin,
} = {}) {
  return {
    evidenceId,
    sourceKind,
    observedAt,
    excerpt,
    origin: origin === undefined ? makeOrigin(sessionId, turn, seq, excerpt) : origin,
  };
}

function makeClock(initial = 5000) {
  let now = initial;
  return {
    now: () => now,
    advance: ms => { now += ms; },
    setTimeout,
    clearTimeout,
  };
}

function ledgerCase(t, {embedding = syntheticEmbedding(), clock = makeClock()} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mp-f2-'));
  let db = openLedger({dir, clock, embedding});
  t.after(() => {
    db.close();
    rmSync(dir, {recursive: true, force: true});
  });
  const key = {
    kind: 'foreground',
    sessionId: 's1',
    startSeq: 10,
    rootCallId: 'root-1',
    callId: 'call-1',
  };
  const batch = {
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key,
    report: {
      operations: [
        {
          action: 'add',
          as: 'c1',
          shareScope: 'shareable',
          kind: 'fact',
          title: 'Restart required',
          content: 'Restart session after updating config so build passes in 2 tries.',
          applicability: 'This repository',
          sourceType: 'agent_experience',
          evidence: ['ev-1'],
        },
        {
          action: 'add',
          as: 'c2',
          shareScope: 'personal',
          kind: 'fact',
          title: 'Restart required',
          content: 'Restart session after updating config so build passes in 2 tries.',
          applicability: 'This repository',
          sourceType: 'agent_experience',
          evidence: ['ev-1'],
        },
        {
          action: 'link',
          from: 'c1',
          to: 'c2',
          description: 'Both cards came from the same verification run.',
        },
      ],
      summary: 'Recorded two distinct cards sharing one evidence and one relation.',
    },
    evidence: {
      'ev-1': makeEvidence('ev-1', {observedAt: 1234, excerpt: 'Restart fixed the build.'}),
    },
  };
  const cancel = () => db.failAttempt({
    workspaceId: batch.workspaceId,
    actorType: batch.actorType,
    actorId: batch.actorId,
    key,
    code: 'request_aborted',
  });
  const reopen = () => {
    db.close();
    db = openLedger({dir, clock, embedding});
    return db;
  };
  return {
    dir,
    dbPath: join(dir, LOCAL_LIBRARY_FILES.personal),
    get db() { return db; },
    batch,
    key,
    clock,
    cancel,
    reopen,
  };
}

function changePayload(batch) {
  return {
    ...batch,
    report: {
      ...batch.report,
      operations: batch.report.operations.map((op, i) =>
        i === 0 ? {...op, content: 'Tampered payload after commit'} : op),
    },
  };
}

function tableCounts(dbPath) {
  const raw = new DatabaseSync(dbPath, {readOnly: true});
  try {
    const count = table => raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    return {
      cards: count('cards'),
      relations: count('relations'),
      receipts: count('receipts'),
      evidence: count('evidence'),
      origins: count('evidence_origins'),
      feedbacks: count('feedbacks'),
    };
  } finally {
    raw.close();
  }
}

test('cancel-after-commit preserves receipt, cards, origins, and rejects conflicting replay', t => {
  const ctx = ledgerCase(t);
  const {batch, key, cancel, reopen} = ctx;
  const r = ctx.db.commit(batch);
  cancel();

  const again = reopen();
  assert.equal(again.attempt(key).state, 'committed');
  const replayed = again.commit(batch);
  assert.equal(replayed.replayed, true);
  assert.deepEqual(replayed.items, r.items);
  assert.equal(again.card(r.items[0].cardId).contentRevision, 1);
  assert.equal(again.card(r.items[0].cardId).revision, 2); // +1 from link where c1 is fromId
  assert.equal(again.card(r.items[1].cardId).revision, 1);
  assert.equal(new Set(r.items.slice(0, 2).map(x => x.cardId)).size, 2);
  assert.throws(() => again.commit(changePayload(batch)), {code: 'idempotency_conflict'});

  // Replay must not advance revisions or duplicate rows.
  assert.equal(again.card(r.items[0].cardId).revision, 2);
  assert.equal(again.card(r.items[1].cardId).revision, 1);
  assert.equal(again.card(r.items[0].cardId).relations.length, 1);
});

test('rollback-source leaves zero cards, relations, evidence, and committed receipts on origin insert failure', t => {
  const ctx = ledgerCase(t);
  const raw = new DatabaseSync(ctx.dbPath);
  try {
    raw.exec("CREATE TRIGGER fail_origin BEFORE INSERT ON evidence_origins BEGIN SELECT RAISE(ABORT, 'synthetic origin failure'); END");
  } finally {
    raw.close();
  }

  assert.throws(() => ctx.db.commit(ctx.batch), /synthetic origin failure/);
  assert.deepEqual(tableCounts(ctx.dbPath), {
    cards: 0,
    relations: 0,
    receipts: 0,
    evidence: 0,
    origins: 0,
    feedbacks: 0,
  });
  assert.equal(ctx.db.attempt(ctx.key), null);
});

test('same-title-stays-two without semantic merging', t => {
  const ctx = ledgerCase(t);
  const r = ctx.db.commit(ctx.batch);
  const [first, second] = r.items;
  assert.notEqual(first.cardId, second.cardId);
  assert.equal(ctx.db.card(first.cardId).title, ctx.db.card(second.cardId).title);
  assert.equal(ctx.db.card(first.cardId).shareScope, 'shareable');
  assert.equal(ctx.db.card(second.cardId).shareScope, 'personal');
  assert.equal(first.remote, 'pending');
  assert.equal(second.remote, 'not_applicable');
  assert.equal(r.items[2].remote, 'not_applicable'); // link involves personal card
  assert.equal(ctx.db.listCards('ws-1').length, 2);
});

test('bidirectional relations preserve original direction and shared evidence rejects conflicting payloads', t => {
  const ctx = ledgerCase(t);
  const r = ctx.db.commit(ctx.batch);
  const fromId = r.items[0].cardId;
  const toId = r.items[1].cardId;

  const fromRels = ctx.db.getRelationsFor(fromId);
  const toRels = ctx.db.getRelationsFor(toId);
  assert.equal(fromRels.length, 1);
  assert.deepEqual(toRels, fromRels);
  assert.equal(fromRels[0].fromId, fromId);
  assert.equal(fromRels[0].toId, toId);
  assert.equal(fromRels[0].description, 'Both cards came from the same verification run.');

  // Cross-side public evidence must omit local origin coordinates; sourceRef lookup retrieves them.
  const ev = ctx.db.card(fromId).evidence[0];
  assert.deepEqual(Object.keys(ev).sort(), ['evidenceId', 'excerpt', 'observedAt', 'ref', 'sourceKind']);
  assert.equal(typeof ev.ref, 'string');
  assert.ok(ev.ref.length > 0);
  const origin = ctx.db.getOriginBySourceRef(ev.ref);
  assert.equal(origin.sessionId, 's1');
  assert.equal(origin.turn, 1);
  assert.equal(origin.seq, 11);

  // Same evidenceId with different payload must fail with evidence_conflict and roll back.
  assert.throws(() => ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: {kind: 'foreground', sessionId: 's1', startSeq: 20, rootCallId: 'r2', callId: 'c2'},
    report: {
      operations: [{action: 'observe', target: fromId, evidence: ['ev-1']}],
      summary: 'Attempt conflicting evidence reuse.',
    },
    evidence: {
      'ev-1': makeEvidence('ev-1', {observedAt: 9999, excerpt: 'Different payload'}),
    },
  }), {code: 'evidence_conflict'});
  assert.equal(ctx.db.card(fromId).revision, 2);
});

test('append never mutates body or source time, preserves epoch 0, and keeps contradicting feedbacks', t => {
  const ctx = ledgerCase(t);
  const createReceipt = ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: {kind: 'foreground', sessionId: 's1', startSeq: 10, rootCallId: 'r1', callId: 'add-0'},
    report: {
      operations: [{
        action: 'add',
        shareScope: 'shareable',
        kind: 'pitfall',
        title: 'Epoch zero pitfall',
        content: 'Original immutable body.',
        applicability: 'CI',
        sourceType: 'user_assertion',
        pitfall: {
          symptom: 'Fails',
          cause: 'Env',
          resolution: 'Fix',
          verification: 'Pass',
        },
        evidence: ['ev-zero'],
      }],
      summary: 'Created card with observedAt=0.',
    },
    evidence: {
      'ev-zero': makeEvidence('ev-zero', {sourceKind: 'user_assertion', observedAt: 0, excerpt: 'At epoch zero'}),
    },
  });
  const cardId = createReceipt.items[0].cardId;
  const before = ctx.db.card(cardId);
  assert.equal(before.firstSourceAt, 0);
  assert.equal(before.lastSourceAt, 0);
  assert.deepEqual(before.sourceTime, {trust: 'direct', usable: 1, total: 1});
  assert.equal(before.hasRefutation, false);

  // Append observe + two verified + one refuted feedback using shared & new evidence.
  ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: {kind: 'foreground', sessionId: 's1', startSeq: 20, rootCallId: 'r2', callId: 'append-1'},
    report: {
      operations: [
        {action: 'observe', target: cardId, evidence: ['ev-later']},
        {action: 'feedback', target: cardId, verdict: 'verified', basis: 'execution', comment: 'Worked run 1', evidence: ['ev-later']},
        {action: 'feedback', target: cardId, verdict: 'verified', basis: 'execution', comment: 'Worked run 2', evidence: ['ev-zero']},
        {action: 'feedback', target: cardId, verdict: 'refuted', basis: 'execution', comment: 'Failed on macOS', evidence: ['ev-fail']},
      ],
      summary: 'Appended observation and contradicting feedbacks.',
    },
    evidence: {
      'ev-zero': makeEvidence('ev-zero', {sourceKind: 'user_assertion', observedAt: 0, excerpt: 'At epoch zero'}),
      'ev-later': makeEvidence('ev-later', {sourceKind: 'user_assertion', observedAt: 86400000, excerpt: 'Later user note'}),
      'ev-fail': makeEvidence('ev-fail', {sourceKind: 'tool_result', observedAt: 90000000, excerpt: 'Exit 1 on macOS'}),
    },
  });

  const after = ctx.db.card(cardId);
  assert.equal(after.title, before.title);
  assert.equal(after.content, before.content);
  assert.equal(after.applicability, before.applicability);
  assert.deepEqual(after.pitfall, before.pitfall);
  assert.equal(after.shareScope, before.shareScope);
  assert.equal(after.sourceType, before.sourceType);
  assert.equal(after.contentRevision, 1);
  assert.equal(after.firstSourceAt, 0);
  assert.equal(after.lastSourceAt, 0);
  assert.deepEqual(after.sourceTime, {trust: 'direct', usable: 1, total: 1});
  assert.equal(after.revision, 5); // 1 create + 1 observe + 3 feedbacks
  assert.equal(after.feedbacks.length, 3);
  assert.equal(after.hasRefutation, true);
  assert.equal(after.feedbacks.every(f => f.evaluatedAt === null), true);

  // Unknown observedAt stays null (never fabricated).
  const nullReceipt = ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: {kind: 'foreground', sessionId: 's1', startSeq: 30, rootCallId: 'r3', callId: 'add-null'},
    report: {
      operations: [{
        action: 'add',
        shareScope: 'personal',
        kind: 'fact',
        title: 'Unknown time',
        content: 'No observed timestamp.',
        applicability: 'General',
        sourceType: 'user_assertion',
        evidence: ['ev-null'],
      }],
      summary: 'Unknown timestamp stays null.',
    },
    evidence: {
      'ev-null': makeEvidence('ev-null', {sourceKind: 'user_assertion', observedAt: null, excerpt: 'No timestamp'}),
    },
  });
  const nullCard = ctx.db.card(nullReceipt.items[0].cardId);
  assert.equal(nullCard.firstSourceAt, null);
  assert.equal(nullCard.lastSourceAt, null);
  assert.deepEqual(nullCard.sourceTime, {trust: 'unknown', usable: 0, total: 1});
  assert.equal(nullCard.evidence[0].observedAt, null);

  // Database trigger directly rejects mutating immutable body columns.
  const raw = new DatabaseSync(ctx.dbPath);
  try {
    assert.throws(
      () => raw.prepare('UPDATE cards SET content = ? WHERE card_id = ?').run('mutated', cardId),
      /immutable_card_body/,
    );
  } finally {
    raw.close();
  }
});

test('embedding failure falls back to lexical search and later backfill completes semantic index', async t => {
  const broken = ledgerCase(t, {embedding: syntheticEmbedding({fail: true})});
  const prepared = await broken.db.prepare(broken.batch);
  const r = broken.db.commit(broken.batch, {prepared});

  const lex = broken.db.searchLexical('ws-1', 'Restart session');
  assert.equal(lex.cards.length, 2);
  const sem = broken.db.searchSemantic('ws-1', {fingerprint: 'synthetic-v1', vector: unit(0)});
  assert.deepEqual(sem.cards, []);
  assert.equal(sem.incomplete, true);

  // Reopen with working embedding provider and backfill.
  broken.db.close();
  const working = openLedger({dir: broken.dir, clock: broken.clock, embedding: syntheticEmbedding()});
  try {
    const bf = await working.backfill({limit: 10});
    assert.equal(bf.indexed, 2);
    assert.equal(bf.incomplete, false);
    const ready = working.searchSemantic('ws-1', {fingerprint: 'synthetic-v1', vector: unit(0)});
    assert.equal(ready.incomplete, false);
    assert.deepEqual(ready.cards.map(c => c.cardId).sort(), r.items.slice(0, 2).map(i => i.cardId).sort());
  } finally {
    working.close();
  }
});

test('listTurnWrites distinguishes multi-op turns, excludes review writes, and re-projects visibility', t => {
  const ctx = ledgerCase(t);
  const key1 = {kind: 'foreground', sessionId: 's1', startSeq: 10, rootCallId: 'r1', callId: 'fg-1'};
  const key2 = {kind: 'foreground', sessionId: 's1', startSeq: 10, rootCallId: 'r1', callId: 'fg-2'};
  const reviewKey = {kind: 'review', taskId: 'task-1'};

  const r1 = ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: key1,
    report: {
      operations: [
        {action: 'add', as: 'a1', shareScope: 'shareable', kind: 'fact', title: 'AlphaNote', content: 'AlphaUniqueToken', applicability: 'repo', sourceType: 'agent_experience', evidence: ['e1']},
        {action: 'observe', target: 'a1', evidence: ['e2']},
      ],
      summary: 'Created and observed Card A in one call.',
    },
    evidence: {
      e1: makeEvidence('e1', {excerpt: 'First proof'}),
      e2: makeEvidence('e2', {excerpt: 'Second proof'}),
    },
  });
  const cardA = r1.items[0].cardId;

  const r2 = ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: key2,
    report: {
      operations: [
        {action: 'add', as: 'b1', shareScope: 'personal', kind: 'preference', title: 'BetaNote', content: 'BetaUniqueToken', applicability: 'user', sourceType: 'user_assertion', evidence: ['e3']},
        {action: 'link', from: 'b1', to: cardA, description: 'B refines A'},
      ],
      summary: 'Created Card B and linked to A in second call.',
    },
    evidence: {
      e3: makeEvidence('e3', {excerpt: 'User preference'}),
    },
  });
  const cardB = r2.items[0].cardId;

  // Review write in same workspace/session must NOT show up as a foreground turn write.
  ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'review_agent',
    actorId: 'review:task-1',
    key: reviewKey,
    report: {
      operations: [
        {action: 'add', shareScope: 'shareable', kind: 'fact', title: 'Review Card', content: 'Review body', applicability: 'repo', sourceType: 'agent_inference', evidence: ['e4']},
      ],
      summary: 'Background write.',
    },
    evidence: {
      e4: makeEvidence('e4', {excerpt: 'Review evidence'}),
    },
  });

  const turns = [{turn: 1, startSeq: 10, throughSeq: 19}];
  const writes = ctx.db.listTurnWrites('ws-1', 's1', turns);
  assert.equal(writes.length, 2);
  const w1 = writes.find(w => w.key.callId === 'fg-1');
  const w2 = writes.find(w => w.key.callId === 'fg-2');
  assert.equal(w1.items.length, 2);
  assert.equal(w1.cards.length, 1); // deduplicated per cardId within one attempt
  assert.equal(w1.cards[0].content, 'AlphaUniqueToken');
  assert.equal(w1.cards[0].detailsOmitted, undefined);
  assert.equal(w2.items.length, 2);
  assert.equal(w2.cards.length, 1);
  assert.equal(w2.cards[0].relations.length, 1);

  // Block Card A: must disappear from card(), search, Card B's relations, sourceRef, and listTurnWrites.
  const vis = ctx.db.setVisibility(cardA, {
    workspaceId: 'ws-1',
    state: 'blocked',
    expectedStateVersion: 0,
    updatedBy: 'owner',
    reason: 'Wrong advice',
  });
  assert.equal(vis.state, 'blocked');
  assert.equal(vis.stateVersion, 1);
  assert.equal(ctx.db.card(cardA), null);
  assert.equal(ctx.db.card(cardA, {includeBlocked: true}).title, 'AlphaNote');
  assert.equal(ctx.db.card(cardB).relations.length, 0);
  assert.equal(ctx.db.getRelationsFor(cardB).length, 0);
  assert.equal(ctx.db.searchLexical('ws-1', 'AlphaUniqueToken').cards.length, 0);
  assert.equal(ctx.db.searchLexical('ws-1', 'BetaUniqueToken').cards.length, 1);
  assert.equal(ctx.db.getOriginBySourceRef(ctx.db.card(cardA, {includeBlocked: true}).evidence[0].ref), null);

  // Older remote 'visible' state must never unblock a newer local 'blocked' state.
  assert.equal(ctx.db.upsertRemoteVisibility(cardA, {
    workspaceId: 'ws-1',
    state: 'visible',
    stateVersion: 1,
    updatedBy: 'admin',
  }), null);
  assert.equal(ctx.db.card(cardA), null);

  const afterBlock = ctx.db.listTurnWrites('ws-1', 's1', turns);
  const bw1 = afterBlock.find(w => w.key.callId === 'fg-1');
  const bw2 = afterBlock.find(w => w.key.callId === 'fg-2');
  assert.deepEqual(bw1.items, []);
  assert.deepEqual(bw1.cards, []);
  assert.equal(bw2.items.length, 1); // link to blocked cardA omitted
  assert.equal(bw2.items[0].cardId, cardB);
  assert.equal(bw2.cards.length, 1);
  assert.equal(bw2.cards[0].relations.length, 0);
});

test('tasks table supports atomic settle inside commit and stale fence rollback', t => {
  const ctx = ledgerCase(t);
  const now = ctx.clock.now();
  ctx.db.transaction(raw => {
    raw.prepare(`INSERT INTO tasks(task_id, workspace_id, session_id, trigger, redo, fence, state, started_at, deadline_at, selection_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      'task-9', 'ws-1', 's1', 'auto', 0, 'fence-ok', 'running', now, now + 60000, JSON.stringify({turns: [{turn: 1, startSeq: 10, throughSeq: 19}]}),
    );
    raw.prepare(`INSERT INTO task_turns(task_id, workspace_id, session_id, turn, start_seq, through_seq)
      VALUES (?, ?, ?, ?, ?, ?)`).run('task-9', 'ws-1', 's1', 1, 10, 19);
  });

  const stats = {modelCalls: 1, toolCalls: 1, inputTokens: 100, outputTokens: 20, elapsedMs: 500, reviewedWrites: 0, added: 0, observed: 0, feedbacks: 0, relations: 0};
  const badBatch = {
    workspaceId: 'ws-1',
    actorType: 'review_agent',
    actorId: 'review:task-9',
    key: {kind: 'review', taskId: 'task-9'},
    report: {operations: [{action: 'add', shareScope: 'shareable', kind: 'fact', title: 'Should rollback', content: 'No', applicability: 'repo', sourceType: 'agent_inference', evidence: ['e1']}], summary: 'Bad fence'},
    evidence: {e1: makeEvidence('e1')},
    settle: {task: {taskId: 'task-9', fence: 'wrong-fence'}, stats},
  };
  assert.throws(() => ctx.db.commit(badBatch), {code: 'stale_fence'});
  assert.equal(ctx.db.listCards('ws-1').length, 0);

  // Empty valid report settles the task atomically.
  const ok = ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'review_agent',
    actorId: 'review:task-9',
    key: {kind: 'review', taskId: 'task-9'},
    report: {operations: [], summary: 'Nothing needed.'},
    settle: {task: {taskId: 'task-9', fence: 'fence-ok'}, stats},
  });
  assert.deepEqual(ok.items, []);
  const row = ctx.db.db.prepare('SELECT state, stats_json FROM tasks WHERE task_id = ?').get('task-9');
  assert.equal(row.state, 'succeeded');
  assert.deepEqual(JSON.parse(row.stats_json), stats);
});

test('updateRemoteReceipt updates delivery status without bumping card revision', t => {
  const ctx = ledgerCase(t);
  const r = ctx.db.commit(ctx.batch);
  const opId = r.items[0].operationId;
  const revBefore = ctx.db.card(r.items[0].cardId).revision;
  assert.equal(ctx.db.updateRemoteReceipt(opId, {remote: 'committed'}), true);
  assert.equal(ctx.db.attempt(ctx.key).items[0].remote, 'committed');
  assert.equal(ctx.db.card(r.items[0].cardId).revision, revBefore);
  // Idempotent close must be safe to call multiple times.
  ctx.db.close();
  ctx.db.close();
});

test('observe with duplicate evidence does not bump revision and failed attempt transitions cleanly on later commit', t => {
  const ctx = ledgerCase(t);
  const key = {kind: 'foreground', sessionId: 's1', startSeq: 50, rootCallId: 'r5', callId: 'c5'};
  ctx.db.noteAttempt({workspaceId: 'ws-1', actorType: 'agent', actorId: 'agent:s1', key, action: 'add'});
  assert.equal(ctx.db.attempt(key).state, 'started');
  ctx.db.failAttempt({workspaceId: 'ws-1', actorType: 'agent', actorId: 'agent:s1', key, code: 'invalid_shape'});
  assert.equal(ctx.db.attempt(key).state, 'failed');
  assert.equal(ctx.db.attempt(key).code, 'invalid_shape');

  // Same key committing after earlier failure succeeds and becomes committed.
  const r = ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key,
    operations: [{
      action: 'add',
      shareScope: 'personal',
      kind: 'fact',
      title: 'Inline evidence',
      content: 'Works with direct resolved evidence objects.',
      applicability: 'repo',
      sourceType: 'agent_observation',
      evidence: [makeEvidence('ev-inline', {sourceKind: 'tool_result', observedAt: 500, excerpt: 'Inline proof'})],
    }],
    summary: 'Committed after retry.',
  });
  const cardId = r.items[0].cardId;
  assert.equal(ctx.db.attempt(key).state, 'committed');
  assert.equal(ctx.db.card(cardId).revision, 1);

  // Re-observing the exact same evidenceId on the same card must not bump revision.
  ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: {kind: 'foreground', sessionId: 's1', startSeq: 60, rootCallId: 'r6', callId: 'c6'},
    operations: [{
      action: 'observe',
      target: cardId,
      evidence: [makeEvidence('ev-inline', {sourceKind: 'tool_result', observedAt: 500, excerpt: 'Inline proof'})],
    }],
    summary: 'Duplicate observation.',
  });
  assert.equal(ctx.db.card(cardId).revision, 1);
  assert.equal(ctx.db.card(cardId).evidence.length, 1);
  assert.equal(ctx.db.card(cardId).firstSourceAt, null); // tool_result must not masquerade as user_assertion
});

test('openLedger refuses foreign directory without modifying bytes', t => {
  const foreign = makeTemp(t, 'mp-f2-foreign-');
  writeFileSync(join(foreign, 'legacy.sqlite-wal'), 'synthetic wal');
  const before = dirSnapshot(foreign);
  assert.throws(() => openLedger({dir: foreign, clock: makeClock()}), {code: 'incompatible_library'});
  assert.deepEqual(dirSnapshot(foreign), before);
});

test('enforces workspace boundaries, personal remote-receipt floor, team domain guard, and mixed evidence slots', t => {
  const ctx = ledgerCase(t);
  const r = ctx.db.commit(ctx.batch);
  const shareableId = r.items[0].cardId;
  const personalId = r.items[1].cardId;
  const personalOpId = r.items[1].operationId;

  // Cross-workspace visibility mutation must fail closed.
  assert.throws(() => ctx.db.setVisibility(shareableId, {
    workspaceId: 'ws-other',
    state: 'blocked',
    expectedStateVersion: 0,
    updatedBy: 'owner',
  }), {code: 'not_found'});
  assert.throws(() => ctx.db.upsertRemoteVisibility(shareableId, {
    workspaceId: 'ws-other',
    state: 'blocked',
    stateVersion: 1,
    updatedBy: 'admin',
  }), {code: 'not_found'});

  // Personal card operations cannot be marked remotely committed.
  assert.throws(() => ctx.db.updateRemoteReceipt(personalOpId, {remote: 'committed'}), {code: 'invalid_share_scope'});

  // domain: 'team' cannot resolve a local personal card.
  assert.throws(() => ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: {kind: 'foreground', sessionId: 's1', startSeq: 70, rootCallId: 'r7', callId: 'c7'},
    report: {
      operations: [{action: 'observe', target: {domain: 'team', cardId: personalId}, evidence: ['e-mix']}],
      summary: 'Must reject personal card referenced via team domain.',
    },
    evidence: {'e-mix': makeEvidence('e-mix')},
  }), {code: 'not_found'});

  // Mixed inline resolved evidence + lookup string evidence in one operation resolves both slots.
  const mixed = ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: {kind: 'foreground', sessionId: 's1', startSeq: 80, rootCallId: 'r8', callId: 'c8'},
    operations: [{
      action: 'observe',
      target: shareableId,
      evidence: [makeEvidence('e-inline-mix', {excerpt: 'Inline slot'}), 'e-lookup-mix'],
    }],
    evidence: {'e-lookup-mix': makeEvidence('e-lookup-mix', {excerpt: 'Lookup slot'})},
    summary: 'Mixed evidence slots.',
  });
  assert.equal(mixed.items[0].local, 'committed');
  const ids = ctx.db.card(shareableId).evidence.map(e => e.evidenceId);
  assert.ok(ids.includes('e-inline-mix'));
  assert.ok(ids.includes('e-lookup-mix'));
});

test('isolates evidence and origins per workspace and rejects origin presence mismatch', t => {
  const ctx = ledgerCase(t);
  const r1 = ctx.db.commit(ctx.batch);
  const ws1CardId = r1.items[0].cardId;
  const ev1Ref = ctx.db.card(ws1CardId).evidence[0].ref;

  // Explicit origin.workspaceId differing from batch.workspaceId must be rejected.
  assert.throws(() => ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: {kind: 'foreground', sessionId: 's1', startSeq: 90, rootCallId: 'r9', callId: 'c9-bad-ws'},
    report: {
      operations: [{
        action: 'add',
        shareScope: 'personal',
        kind: 'fact',
        title: 'Mismatched origin workspace',
        content: 'Must fail',
        applicability: 'repo',
        sourceType: 'user_assertion',
        evidence: ['ev-bad-ws'],
      }],
      summary: 'Mismatched origin workspace.',
    },
    evidence: {
      'ev-bad-ws': makeEvidence('ev-bad-ws', {
        excerpt: 'Cross-ws origin',
        origin: makeOrigin('s2', 1, 12, 'Cross-ws origin', {workspaceId: 'ws-other'}),
      }),
    },
  }), {code: 'invalid_source'});

  // Intra-op dedup must reject same evidenceId with origin present vs origin null.
  assert.throws(() => ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: {kind: 'foreground', sessionId: 's1', startSeq: 91, rootCallId: 'r9', callId: 'c9-intra'},
    operations: [{
      action: 'add',
      shareScope: 'personal',
      kind: 'fact',
      title: 'Intra origin mismatch',
      content: 'Must fail',
      applicability: 'repo',
      sourceType: 'user_assertion',
      evidence: [
        makeEvidence('ev-intra', {observedAt: 1234, excerpt: 'Same text'}),
        makeEvidence('ev-intra', {observedAt: 1234, excerpt: 'Same text', origin: null}),
      ],
    }],
    summary: 'Intra-op origin presence mismatch.',
  }), {code: 'origin_conflict'});

  // Same workspace cannot reuse an origin-backed evidenceId with origin: null.
  assert.throws(() => ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: {kind: 'foreground', sessionId: 's1', startSeq: 92, rootCallId: 'r9', callId: 'c9-null-origin'},
    report: {
      operations: [{action: 'observe', target: ws1CardId, evidence: ['ev-1']}],
      summary: 'Origin presence mismatch on existing evidence.',
    },
    evidence: {
      'ev-1': makeEvidence('ev-1', {observedAt: 1234, excerpt: 'Restart fixed the build.', origin: null}),
    },
  }), {code: 'origin_conflict'});

  // ws-2 cannot reuse ws-1's ev-1 even with identical public fields and origin: null.
  assert.throws(() => ctx.db.commit({
    workspaceId: 'ws-2',
    actorType: 'agent',
    actorId: 'agent:s2',
    key: {kind: 'foreground', sessionId: 's2', startSeq: 10, rootCallId: 'r1', callId: 'ws2-steal'},
    report: {
      operations: [{
        action: 'add',
        shareScope: 'personal',
        kind: 'fact',
        title: 'Cross workspace reuse',
        content: 'Must not inherit ws-1 source_ref',
        applicability: 'ws-2 repo',
        sourceType: 'user_assertion',
        evidence: ['ev-1'],
      }],
      summary: 'Cross-workspace evidence reuse attempt.',
    },
    evidence: {
      'ev-1': makeEvidence('ev-1', {observedAt: 1234, excerpt: 'Restart fixed the build.', origin: null}),
    },
  }), {code: 'evidence_conflict'});

  // Create a legitimate ws-2 card and verify ws-2 scoping on getEvidence / getOriginBySourceRef.
  const r2 = ctx.db.commit({
    workspaceId: 'ws-2',
    actorType: 'agent',
    actorId: 'agent:s2',
    key: {kind: 'foreground', sessionId: 's2', startSeq: 11, rootCallId: 'r1', callId: 'ws2-ok'},
    report: {
      operations: [{
        action: 'add',
        shareScope: 'shareable',
        kind: 'fact',
        title: 'WS2 card',
        content: 'WS2 body',
        applicability: 'ws-2 repo',
        sourceType: 'user_assertion',
        evidence: ['ev-ws2'],
      }],
      summary: 'Valid ws-2 card.',
    },
    evidence: {
      'ev-ws2': makeEvidence('ev-ws2', {
        excerpt: 'WS2 quote',
        origin: makeOrigin('s2', 1, 12, 'WS2 quote', {workspaceId: 'ws-2'}),
      }),
    },
  });
  const ws2CardId = r2.items[0].cardId;
  assert.equal(ctx.db.getEvidence('ev-1', {workspaceId: 'ws-1'}).evidenceId, 'ev-1');
  assert.equal(ctx.db.getEvidence('ev-1', {workspaceId: 'ws-2'}), null);
  assert.equal(ctx.db.getOriginBySourceRef(ev1Ref, {workspaceId: 'ws-1', cardId: ws1CardId}).workspaceId, 'ws-1');
  assert.equal(ctx.db.getOriginBySourceRef(ev1Ref, {workspaceId: 'ws-2'}), null);
  assert.equal(ctx.db.getOriginBySourceRef(ev1Ref, {cardId: ws2CardId}), null);
});

test('link with remoteRefs does not fall through for local personal or cross-workspace cards', t => {
  const ctx = ledgerCase(t);
  const r1 = ctx.db.commit(ctx.batch);
  const ws1ShareableId = r1.items[0].cardId;
  const ws1PersonalId = r1.items[1].cardId;

  const r2 = ctx.db.commit({
    workspaceId: 'ws-2',
    actorType: 'agent',
    actorId: 'agent:s2',
    key: {kind: 'foreground', sessionId: 's2', startSeq: 20, rootCallId: 'r2', callId: 'ws2-share'},
    report: {
      operations: [{
        action: 'add',
        shareScope: 'shareable',
        kind: 'fact',
        title: 'WS2 shareable',
        content: 'WS2 content',
        applicability: 'ws-2',
        sourceType: 'agent_experience',
        evidence: ['ev-ws2-link'],
      }],
      summary: 'WS2 shareable card.',
    },
    evidence: {
      'ev-ws2-link': makeEvidence('ev-ws2-link', {
        excerpt: 'WS2 proof',
        origin: makeOrigin('s2', 2, 21, 'WS2 proof', {workspaceId: 'ws-2'}),
      }),
    },
  });
  const ws2ShareableId = r2.items[0].cardId;

  // Forged remoteRefs entry for a local personal card must fail with not_found (never fall through).
  assert.throws(() => ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: {kind: 'foreground', sessionId: 's1', startSeq: 95, rootCallId: 'r9', callId: 'link-personal-forge'},
    report: {
      operations: [{
        action: 'link',
        from: ws1ShareableId,
        to: {domain: 'team', cardId: ws1PersonalId},
        description: 'Must not treat local personal card as remote team card.',
      }],
      summary: 'Personal fall-through attempt.',
    },
    remoteRefs: {
      [ws1PersonalId]: {domain: 'team', shareScope: 'shareable'},
    },
  }), {code: 'not_found'});

  // Forged remoteRefs entry for a local card in another workspace must also fail with not_found.
  assert.throws(() => ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: {kind: 'foreground', sessionId: 's1', startSeq: 96, rootCallId: 'r9', callId: 'link-ws2-forge'},
    report: {
      operations: [{
        action: 'link',
        from: ws1ShareableId,
        to: {domain: 'team', cardId: ws2ShareableId},
        description: 'Must not treat ws-2 local card as remote team card.',
      }],
      summary: 'Cross-workspace fall-through attempt.',
    },
    remoteRefs: {
      [ws2ShareableId]: {domain: 'team', shareScope: 'shareable'},
    },
  }), {code: 'not_found'});

  // Genuine remote-only card not in local cards still resolves via remoteRefs.
  const ok = ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: {kind: 'foreground', sessionId: 's1', startSeq: 97, rootCallId: 'r9', callId: 'link-remote-ok'},
    report: {
      operations: [{
        action: 'link',
        from: ws1ShareableId,
        to: {domain: 'team', cardId: 'remote-only-card'},
        description: 'Links to genuine remote card.',
      }],
      summary: 'Valid remote link.',
    },
    remoteRefs: {
      'remote-only-card': {domain: 'team', shareScope: 'shareable'},
    },
  });
  assert.equal(ok.items[0].shareScope, 'shareable');
  assert.equal(ok.items[0].remote, 'pending');
});


test('evidence origin allows null -> non-null throughSeq backfill while rejecting conflicting non-null throughSeq', t => {
  const ctx = ledgerCase(t);
  const openOrigin = makeOrigin('s1', 21, 121, 'Open turn text.', {throughSeq: null});
  const closedOrigin = makeOrigin('s1', 21, 121, 'Open turn text.', {throughSeq: 125});
  const conflictingOrigin = makeOrigin('s1', 21, 121, 'Open turn text.', {throughSeq: 199});

  ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'agent',
    actorId: 'agent:s1',
    key: {kind: 'foreground', sessionId: 's1', startSeq: 120, rootCallId: 'r-ts', callId: 'c-open'},
    operations: [{
      action: 'add',
      shareScope: 'personal',
      kind: 'fact',
      title: 'Open turn fact',
      content: 'Open turn body.',
      applicability: 'repo',
      sourceType: 'user_assertion',
      evidence: [makeEvidence('ev-open-close', {observedAt: 1000, excerpt: 'Open turn text.', origin: openOrigin})],
    }],
    summary: 'open turn add',
  });

  // Reusing the exact same event after turn closes backfills through_seq cleanly.
  ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'review_agent',
    actorId: 'review:task-ts',
    key: {kind: 'review', taskId: 'task-ts'},
    operations: [{
      action: 'add',
      shareScope: 'personal',
      kind: 'fact',
      title: 'Closed turn fact',
      content: 'Closed turn body.',
      applicability: 'repo',
      sourceType: 'user_assertion',
      evidence: [makeEvidence('ev-open-close', {observedAt: 1000, excerpt: 'Open turn text.', origin: closedOrigin})],
    }],
    summary: 'closed turn add',
  });

  const saved = ctx.db.db.prepare('SELECT through_seq FROM evidence_origins WHERE evidence_id = ?').get('ev-open-close');
  assert.equal(saved.through_seq, 125);

  // Conflicting non-null throughSeq must still throw origin_conflict.
  assert.throws(() => ctx.db.commit({
    workspaceId: 'ws-1',
    actorType: 'review_agent',
    actorId: 'review:task-ts-bad',
    key: {kind: 'review', taskId: 'task-ts-bad'},
    operations: [{
      action: 'add',
      shareScope: 'personal',
      kind: 'fact',
      title: 'Conflicting throughSeq',
      content: 'Must fail.',
      applicability: 'repo',
      sourceType: 'user_assertion',
      evidence: [makeEvidence('ev-open-close', {observedAt: 1000, excerpt: 'Open turn text.', origin: conflictingOrigin})],
    }],
    summary: 'conflicting throughSeq',
  }), {code: 'origin_conflict'});
});
