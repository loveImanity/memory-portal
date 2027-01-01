import assert from 'node:assert/strict';
import test from 'node:test';
import {makeRig} from './support/learning-rig.mjs';

const zeroStats = {
  modelCalls: 1,
  toolCalls: 1,
  inputTokens: 120,
  outputTokens: 60,
  elapsedMs: 250,
  reviewedWrites: 0,
  added: 0,
  observed: 0,
  feedbacks: 0,
  relations: 0,
};

async function taskCase(t, options = {}) {
  const rig = await makeRig(t, options);
  const front = rig.ports.authorize({purpose: 'foreground', exec: rig.exec});
  // Completed turns 11..15 from rig's real session fixture.
  const turns = rig.turns.filter(row => row.turn >= 11 && row.turn <= 15);
  assert.equal(turns.length, 5);
  const selection = {
    workspaceId: rig.workspaceId,
    sessionId: rig.sessionId,
    trigger: 'auto',
    turns,
    redo: false,
  };
  const overlapSelection = {
    workspaceId: rig.workspaceId,
    sessionId: rig.sessionId,
    trigger: 'manual',
    turns: rig.turns.filter(row => row.turn >= 13 && row.turn <= 17),
    redo: false,
  };

  // Witness finalized turns through real SessionPersistence via ports.history.inspect.
  await rig.ports.history.inspect(rig.workspaceId, rig.sessionId);

  // Switch agent to idle to authorize auto review grants, while keeping `front` from open turn 21.
  rig.setAgentIdle(true);
  const auto = rig.ports.authorize({purpose: 'auto', agent: rig.agent, selection});
  const otherAuto = rig.ports.authorize({purpose: 'auto', agent: rig.agent, selection});
  const other = rig.ports.authorize({
    purpose: 'manual',
    peer: rig.peer,
    selection: overlapSelection,
    confirmed: true,
    expectedRevision: '0',
  });

  function inspect(task) {
    const page = rig.ports.tasks.inspect(auto, {workspaceId: rig.workspaceId, sessionId: rig.sessionId});
    return page.items.find(item => item.taskId === task.taskId) ?? null;
  }

  function canAutoClaimAgain() {
    try {
      const retry = rig.ports.tasks.claim(auto, selection);
      rig.ports.tasks.finish(auto, retry, 'failed', 'cleanup', zeroStats);
      return true;
    } catch {
      return false;
    }
  }

  return {
    ...rig,
    front,
    auto,
    otherAuto,
    other,
    selection,
    overlapSelection,
    stats: zeroStats,
    inspect,
    canAutoClaimAgain,
  };
}

test('claim-is-not-success and same-open-turn-only', async t => {
  const f = await taskCase(t);
  const task = f.ports.tasks.claim(f.auto, f.selection);
  assert.throws(() => f.ports.tasks.claim(f.otherAuto, f.selection), {code: 'stale_fence'});
  assert.throws(() => f.ports.tasks.claim(f.other, f.selection), {code: 'forbidden'});
  assert.throws(() => f.ports.tasks.claim(f.other, f.overlapSelection), {code: 'stale_fence'});
  f.ports.tasks.finish(f.auto, task, 'interrupted', 'foreground', f.stats);
  assert.equal(f.inspect(task).state, 'interrupted');
  assert.equal(f.canAutoClaimAgain(), false);
  f.switchTurn();
  assert.throws(() => f.front.assert('write'), {code: 'scope_changed'});
});

test('tasks.finish rejects succeeded state and allows interrupted finish after abort', async t => {
  const f = await taskCase(t);
  const task = f.ports.tasks.claim(f.auto, f.selection);
  assert.throws(() => f.ports.tasks.finish(f.auto, task, 'succeeded', 'done', f.stats), {code: 'invalid_shape'});
  assert.throws(() => f.ports.tasks.finish(f.auto, task, 'bogus', 'done', f.stats), {code: 'invalid_shape'});

  // Abort a dedicated auto signal and verify finish still persists interrupted state.
  const ac = new AbortController();
  const abortableAuto = f.ports.authorize({purpose: 'auto', agent: f.agent, selection: f.selection, signal: ac.signal});
  ac.abort();
  f.ports.tasks.finish(abortableAuto, task, 'interrupted', 'aborted', f.stats);
  assert.equal(f.inspect(task).state, 'interrupted');
  assert.equal(f.inspect(task).reason, 'aborted');
  // Second finish with stale state fails.
  assert.throws(() => f.ports.tasks.finish(f.auto, task, 'failed', 'double', f.stats), {code: 'stale_fence'});
});

test('explicit redo: true creates a new task keeping old record; auto cannot pass redo: true', async t => {
  const f = await taskCase(t);
  const first = f.ports.tasks.claim(f.auto, f.selection);
  f.ports.tasks.finish(f.auto, first, 'failed', 'model_error', f.stats);
  assert.equal(f.inspect(first).state, 'failed');

  assert.throws(
    () => f.ports.tasks.claim(f.auto, {...f.selection, redo: true}),
    {code: 'forbidden'},
  );
  // Only owner-initiated retries are allowed after failure.
  assert.throws(() => f.ports.tasks.claim(f.auto, f.selection), {code: 'already_claimed'});
  // A redo: false manual grant cannot escalate to redo: true or claim outside its authorized turns.
  assert.throws(() => f.ports.tasks.claim(f.other, {...f.overlapSelection, redo: true}), {code: 'forbidden'});
  const extraTurn = f.turns.find(row => row.turn === 18);
  assert.throws(() => f.ports.tasks.claim(f.other, {...f.overlapSelection, turns: [...f.overlapSelection.turns, extraTurn]}), {code: 'forbidden'});

  const redoSelection = {...f.overlapSelection, redo: true};
  const redoGrant = f.ports.authorize({
    purpose: 'manual',
    peer: f.peer,
    selection: redoSelection,
    confirmed: true,
    expectedRevision: '0',
  });
  const redoTask = f.ports.tasks.claim(redoGrant, redoSelection);
  assert.notEqual(redoTask.taskId, first.taskId);
  assert.notEqual(redoTask.fence, first.fence);
  assert.equal(redoTask.state, 'running');
  assert.equal(f.inspect(first).state, 'failed');
  assert.equal(f.inspect(redoTask).state, 'running');

  // Empty-result report settles redoTask atomically to succeeded.
  const settleReq = {
    key: {kind: 'review', taskId: redoTask.taskId},
    report: {operations: [], summary: 'No durable memories found.'},
    settle: {task: redoTask, stats: {...f.stats, modelCalls: 2}},
  };
  const receipt = await f.ports.commitLearning(redoGrant, settleReq);
  assert.deepEqual(receipt.items, []);
  assert.equal(receipt.replayed, false);
  assert.equal(f.inspect(redoTask).state, 'succeeded');
  assert.equal(f.inspect(redoTask).stats.modelCalls, 2);
  assert.equal(f.inspect(first).state, 'failed');

  // Idempotent replay of a settled review commit returns replayed: true; modified payload throws idempotency_conflict.
  const replayed = await f.ports.commitLearning(redoGrant, settleReq);
  assert.equal(replayed.replayed, true);
  assert.deepEqual(replayed.items, []);
  await assert.rejects(
    f.ports.commitLearning(redoGrant, {...settleReq, report: {operations: [], summary: 'Tampered summary.'}}),
    {code: 'idempotency_conflict'},
  );
  await assert.rejects(
    f.ports.commitLearning(redoGrant, {...settleReq, settle: {task: redoTask, stats: {...f.stats, modelCalls: 9}}}),
    {code: 'idempotency_conflict'},
  );
});

test('owner can inspect tasks but cannot claim or finish; open and aborted turns are rejected', async t => {
  const f = await taskCase(t);
  const owner = f.ports.authorize({purpose: 'owner', peer: f.peer, workspaceId: f.workspaceId, confirmed: true});
  assert.deepEqual(f.ports.tasks.inspect(owner, {workspaceId: f.workspaceId}).items, []);
  assert.throws(() => f.ports.tasks.claim(owner, f.overlapSelection), {code: 'forbidden'});

  const active = f.ports.tasks.claim(f.auto, f.selection);
  assert.throws(() => f.ports.tasks.finish(owner, active, 'failed', 'nope', f.stats), {code: 'forbidden'});
  f.ports.tasks.finish(f.auto, active, 'interrupted', 'cleanup', f.stats);

  // Open turn 21 must be rejected by authorize (auto and manual) and tasks.claim.
  const openTurn = {turn: 21, startSeq: f.front.startSeq, throughSeq: f.front.startSeq + 4};
  const openAutoSel = {workspaceId: f.workspaceId, sessionId: 's1', trigger: 'auto', turns: [openTurn], redo: false};
  const openManualSel = {workspaceId: f.workspaceId, sessionId: 's1', trigger: 'manual', turns: [openTurn], redo: false};
  assert.throws(() => f.ports.authorize({purpose: 'auto', agent: f.agent, selection: openAutoSel}), {code: 'scope_changed'});
  assert.throws(() => f.ports.authorize({purpose: 'manual', peer: f.peer, selection: openManualSel, confirmed: true, expectedRevision: '0'}), {code: 'scope_changed'});

  // An ended turn with reason.kind !== 'completed' is rejected synchronously by authorize and tasks.claim
  // before writing any rows to tasks or task_turns (observed through real SessionPersistence).
  f.switchTurn(22);
  const turn21End = f.events.find(e => e.type === 'turn/end' && e.data?.turn === 21);
  assert.ok(turn21End);
  const errTurn = {turn: 21, startSeq: f.front.startSeq, throughSeq: turn21End.seq};
  const errSel = {workspaceId: f.workspaceId, sessionId: 's1', trigger: 'manual', turns: [errTurn], redo: false};
  await f.ports.history.inspect(f.workspaceId, 's1');
  // Mint grant while turn 21 is completed, then mutate turn 21's end reason to 'error' and re-inspect.
  const errGrant = f.ports.authorize({purpose: 'manual', peer: f.peer, selection: errSel, confirmed: true, expectedRevision: '0'});
  turn21End.data.reason = {kind: 'error'};
  await f.ports.history.inspect(f.workspaceId, 's1');
  const beforeCount = f.ledger.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;
  const beforeTurnsCount = f.ledger.db.prepare('SELECT COUNT(*) AS n FROM task_turns').get().n;
  assert.throws(() => f.ports.tasks.claim(errGrant, errSel), {code: 'scope_changed'});
  assert.throws(
    () => f.ports.authorize({purpose: 'manual', peer: f.peer, selection: errSel, confirmed: true, expectedRevision: '0'}),
    {code: 'scope_changed'},
  );
  assert.equal(f.ledger.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, beforeCount);
  assert.equal(f.ledger.db.prepare('SELECT COUNT(*) AS n FROM task_turns').get().n, beforeTurnsCount);
});

test('unwitnessed turns fail closed and turns completed after foreground resolveEvidence succeed once inspected', async t => {
  const rig = await makeRig(t);
  const front = rig.ports.authorize({purpose: 'foreground', exec: rig.exec});
  // Triggers readForegroundOpenViews -> readRawEvents(throughSeq: undefined) while turn 21 is still open.
  const ev = await rig.ports.resolveEvidence(front, [{kind: 'user', quote: 'keep tests deterministic'}]);
  assert.equal(ev.length, 1);

  // Unwitnessed/fabricated turn must fail closed with scope_changed before writing to tasks.
  rig.setAgentIdle(true);
  const bogusTurn = {turn: 99, startSeq: 0, throughSeq: 1};
  const bogusSel = {workspaceId: rig.workspaceId, sessionId: 's1', trigger: 'auto', turns: [bogusTurn], redo: false};
  assert.throws(() => rig.ports.authorize({purpose: 'auto', agent: rig.agent, selection: bogusSel}), {code: 'scope_changed'});

  // Fresh rig with zero history scans must also fail closed even for real turn 1.
  const coldRig = await makeRig(t);
  coldRig.setAgentIdle(true);
  const coldSel = {workspaceId: coldRig.workspaceId, sessionId: 's1', trigger: 'auto', turns: [coldRig.turns[0]], redo: false};
  assert.throws(() => coldRig.ports.authorize({purpose: 'auto', agent: coldRig.agent, selection: coldSel}), {code: 'scope_changed'});

  // Complete turn 21, open turn 22, witness via real ports.history.inspect, then authorize + claim succeeds.
  const completed21 = rig.switchTurn(22);
  assert.equal(completed21.turn, 22);
  const turn21 = rig.turns.find(row => row.turn === 21);
  assert.ok(turn21);
  await rig.ports.history.inspect(rig.workspaceId, 's1');

  rig.setAgentIdle(true);
  const sel = {workspaceId: rig.workspaceId, sessionId: 's1', trigger: 'auto', turns: [turn21], redo: false};
  const auto = rig.ports.authorize({purpose: 'auto', agent: rig.agent, selection: sel});
  const claimed = rig.ports.tasks.claim(auto, sel);
  assert.equal(claimed.state, 'running');
  assert.deepEqual(claimed.selection.turns, [turn21]);
});

test('turn limits reject oversized manual (>10) and auto (>20) selections', async t => {
  const rig = await makeRig(t);
  // Append turn 22 so we have 21 completed turns available (after completing 21).
  rig.switchTurn();
  await rig.ports.history.inspect(rig.workspaceId, 's1');
  const completed21 = rig.turns.filter(row => row.turn >= 1 && row.turn <= 21);
  assert.equal(completed21.length, 21);
  rig.setAgentIdle(true);

  const manualTooBig = {workspaceId: rig.workspaceId, sessionId: 's1', trigger: 'manual', turns: completed21.slice(0, 11), redo: false};
  const manualGrant = rig.ports.authorize({purpose: 'manual', peer: rig.peer, selection: manualTooBig, confirmed: true, expectedRevision: '0'});
  assert.throws(() => rig.ports.tasks.claim(manualGrant, manualTooBig), {code: 'too_large'});

  const autoTooBig = {workspaceId: rig.workspaceId, sessionId: 's1', trigger: 'auto', turns: completed21, redo: false};
  const autoGrant = rig.ports.authorize({purpose: 'auto', agent: rig.agent, selection: autoTooBig});
  assert.throws(() => rig.ports.tasks.claim(autoGrant, autoTooBig), {code: 'too_large'});
});

test('reopen and tasks.expire block old worker fence; late abort never rolls back committed attempt', async t => {
  const rig = await makeRig(t);
  await rig.ports.history.inspect(rig.workspaceId, 's1');
  const turns = rig.turns.filter(row => row.turn >= 1 && row.turn <= 5);
  const selection = {workspaceId: rig.workspaceId, sessionId: 's1', trigger: 'auto', turns, redo: false};
  rig.setAgentIdle(true);
  const auto1 = rig.ports.authorize({purpose: 'auto', agent: rig.agent, selection});
  const staleTask = rig.ports.tasks.claim(auto1, selection);

  // Default timeout is 600s (Design §7.3 / REVIEW_DEFAULTS): 599999ms must not expire, 600000ms expires.
  assert.equal(staleTask.deadlineAt - staleTask.startedAt, 600_000);
  await rig.clock.advance(599_999);
  assert.equal(rig.ports.tasks.expire(rig.clock.now()), 0);
  await rig.clock.advance(1);
  const reopened = await rig.reopen();
  const expiredCount = reopened.ports.tasks.expire(rig.clock.now());
  assert.equal(expiredCount, 1);

  const auto2 = reopened.ports.authorize({purpose: 'auto', agent: rig.agent, selection});
  await assert.rejects(
    reopened.ports.commitLearning(auto2, {
      key: {kind: 'review', taskId: staleTask.taskId},
      report: {operations: [], summary: 'Late commit after expire.'},
      settle: {task: staleTask, stats: zeroStats},
    }),
    {code: 'stale_fence'},
  );

  const listed = reopened.ports.tasks.inspect(auto2, {workspaceId: rig.workspaceId, sessionId: 's1'});
  assert.equal(listed.items[0].state, 'interrupted');
  assert.equal(listed.items[0].reason, 'timeout');

  // Committed attempt survives late abort and failAttempt cannot overwrite committed state.
  reopened.setAgentIdle(false);
  const frontAbort = new AbortController();
  const front = reopened.ports.authorize({purpose: 'foreground', exec: {...rig.exec, signal: frontAbort.signal}});
  const key = {kind: 'foreground', sessionId: 's1', startSeq: front.startSeq, rootCallId: 'r-ok', callId: 'c-ok'};
  reopened.ports.noteAttempt(front, key, 'add');
  const receipt = await reopened.ports.commitLearning(front, {
    key,
    report: {
      operations: [{
        action: 'add',
        shareScope: 'personal',
        kind: 'fact',
        title: 'Survives abort',
        content: 'Committed before abort fired.',
        applicability: 'repo',
        sourceType: 'user_assertion',
        evidence: [{kind: 'user', quote: 'turn 21'}],
      }],
      summary: 'Commit before abort.',
    },
  });
  assert.equal(receipt.items[0].local, 'committed');

  frontAbort.abort();
  reopened.ports.failAttempt(front, key, 'request_aborted');
  const turn21Writes = await reopened.ports.listTurnWrites(
    reopened.ports.authorize({purpose: 'read', exec: rig.exec}),
    [{turn: 21, startSeq: front.startSeq, throughSeq: front.startSeq + 5}],
  );
  assert.equal(turn21Writes.find(a => a.key.callId === 'c-ok').state, 'committed');

  // Late commit with aborted signal rejects with request_aborted.
  await assert.rejects(
    reopened.ports.commitLearning(front, {
      key: {kind: 'foreground', sessionId: 's1', startSeq: front.startSeq, rootCallId: 'r-late', callId: 'c-late'},
      report: {operations: [], summary: 'Too late.'},
    }),
    {code: 'request_aborted'},
  );
});

test('makeRig supports team loopback v4 remote controls (offline, loseReplyOnce, block, restore)', async t => {
  const rig = await makeRig(t, {team: true});
  const front = rig.ports.authorize({purpose: 'foreground', exec: rig.exec});

  rig.remote.loseReplyOnce();
  const r = await rig.ports.commitLearning(front, {
    key: {kind: 'foreground', sessionId: 's1', startSeq: front.startSeq, rootCallId: 'r-rig', callId: 'c-rig'},
    report: {
      operations: [{
        action: 'add',
        shareScope: 'shareable',
        kind: 'fact',
        title: 'Rig test card',
        content: 'Exercises loseReplyOnce retry.',
        applicability: 'rig',
        sourceType: 'user_assertion',
        evidence: [{kind: 'user', quote: 'turn 21'}],
      }],
      summary: 'Rig remote write.',
    },
  });
  const cardId = r.items[0].cardId;
  assert.equal(r.items[0].local, 'committed');
  assert.equal(r.items[0].remote, 'unknown');
  assert.equal(rig.remote.writes.length, 1);

  await rig.clock.advance(60_000);
  assert.equal(rig.remote.writes.length, 2);

  await rig.remote.block(cardId);
  await assert.rejects(rig.ports.checkVisible(front, [{domain: 'team', cardId}]), {code: 'blocked'});
  await rig.remote.restore(cardId);
  assert.ok(rig.remote.reads.length >= 1);
});

test('commitLearning appends observe and feedback to remote-only team cards without storing local copies', async t => {
  const {TeamClient} = await import('../src/team-client.mjs');
  const rig = await makeRig(t, {team: true});
  const teammateClient = new TeamClient({
    endpoint: rig.config.teamEndpoint,
    token: 'synthetic-rig-token-alpha-1234567890',
    teamId: 'default',
    projectId: 'proj-rig',
  });
  const remoteCardId = 'teammate-remote-only-1';
  await teammateClient.execute({
    operationId: 'op_teammate_seed_1',
    action: 'add',
    cardId: remoteCardId,
    payload: {
      card: {
        shareScope: 'shareable',
        kind: 'fact',
        title: 'Teammate remote fact',
        content: 'Exists only on the loopback v4 team server.',
        applicability: 'rig',
        sourceType: 'agent_observation',
        createdAt: 1_700_000_000_000,
      },
      evidence: [{
        evidenceId: 'ev_teammate_seed_1',
        sourceKind: 'user_assertion',
        observedAt: 1_700_000_000_000,
        excerpt: 'Seeded by teammate.',
      }],
    },
  });

  // 1. Background review task appends observe (via bound ref M1) and feedback (via {domain:'team', cardId}).
  await rig.ports.history.inspect(rig.workspaceId, rig.sessionId);
  rig.setAgentIdle(true);
  const sel = {
    workspaceId: rig.workspaceId,
    sessionId: rig.sessionId,
    trigger: 'auto',
    turns: [rig.turns[0]],
    redo: false,
  };
  const auto = rig.ports.authorize({purpose: 'auto', agent: rig.agent, selection: sel});
  const task = rig.ports.tasks.claim(auto, sel);
  const evPage = await rig.ports.history.readEvents(auto, {
    sessionId: rig.sessionId,
    turn: rig.turns[0].turn,
    startSeq: rig.turns[0].startSeq,
    throughSeq: rig.turns[0].throughSeq,
  });
  const userEvRef = evPage.items.find(item => item.role === 'user').ref;
  const toolEvRef = evPage.items.find(item => item.role === 'tool').ref;
  auto.bind('M1', {type: 'card', domain: 'team', cardId: remoteCardId, revision: 1});

  const commitReq = {
    key: {kind: 'review', taskId: task.taskId},
    report: {
      operations: [
        {action: 'observe', target: 'M1', evidence: [userEvRef]},
        {
          action: 'feedback',
          target: {domain: 'team', cardId: remoteCardId},
          verdict: 'verified',
          basis: 'execution',
          comment: 'Verified remotely against team card.',
          evidence: [toolEvRef],
        },
      ],
      summary: 'Appended observe and feedback to teammate card only.',
    },
    settle: {task, stats: {...zeroStats, reviewedWrites: 0, observed: 1, feedbacks: 1}},
  };
  const receipt = await rig.ports.commitLearning(auto, commitReq);
  assert.equal(receipt.replayed, false);
  assert.equal(receipt.items.length, 2);
  assert.equal(receipt.items[0].local, 'not_applicable');
  assert.equal(receipt.items[0].remote, 'committed');
  assert.equal(Object.hasOwn(receipt.items[0], 'payload'), false);
  assert.equal(receipt.items[1].local, 'not_applicable');
  assert.equal(receipt.items[1].remote, 'committed');
  assert.equal(Object.hasOwn(receipt.items[1], 'payload'), false);

  // Zero local card copy or local card_evidence/feedbacks/evidence rows created.
  assert.equal(rig.ledger.db.prepare('SELECT COUNT(*) AS n FROM cards').get().n, 0);
  assert.equal(rig.ledger.db.prepare('SELECT COUNT(*) AS n FROM card_evidence').get().n, 0);
  assert.equal(rig.ledger.db.prepare('SELECT COUNT(*) AS n FROM feedbacks').get().n, 0);
  assert.equal(rig.ledger.db.prepare('SELECT COUNT(*) AS n FROM evidence').get().n, 0);

  // Remote team card actually received both observe evidence and feedback (without leaking ref/origin/locator).
  const remoteDetail = await teammateClient.detail(remoteCardId);
  const remoteCard = remoteDetail.items[0];
  assert.ok(remoteCard.evidence.some(ev => ev.excerpt.includes('turn 1')), JSON.stringify(remoteCard.evidence));
  assert.ok(remoteCard.feedbacks.some(fb => fb.comment === 'Verified remotely against team card.' && fb.verdict === 'verified'));
  for (const write of rig.remote.writes) {
    for (const ev of write.command.payload?.evidence ?? []) {
      assert.equal(Object.hasOwn(ev, 'ref'), false);
      assert.equal(Object.hasOwn(ev, 'origin'), false);
      assert.equal(Object.hasOwn(ev, 'locator'), false);
    }
  }

  // Review task settled to succeeded; idempotent replay skips duplicate network writes.
  const inspected = rig.ports.tasks.inspect(auto, {workspaceId: rig.workspaceId, sessionId: rig.sessionId});
  assert.equal(inspected.items.find(row => row.taskId === task.taskId).state, 'succeeded');
  const writesBeforeReplay = rig.remote.writes.length;
  const replayed = await rig.ports.commitLearning(auto, commitReq);
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.items[0].remote, 'committed');
  assert.equal(replayed.items[1].remote, 'committed');
  assert.equal(rig.remote.writes.length, writesBeforeReplay);

  // 2. Offline remote-only append reports honest pending/remote_unavailable without pretending committed,
  //    and replays cleanly from receipt_items.payload_json once back online.
  rig.setAgentIdle(false);
  const front = rig.ports.authorize({purpose: 'foreground', exec: rig.exec});
  rig.remote.offline(true);
  const offlineReq = {
    key: {kind: 'foreground', sessionId: rig.sessionId, startSeq: front.startSeq, rootCallId: 'r-ro-off', callId: 'c-ro-off'},
    report: {
      operations: [
        {action: 'observe', target: {domain: 'team', cardId: remoteCardId}, evidence: [{kind: 'user', quote: 'turn 21'}]},
      ],
      summary: 'Offline remote append.',
    },
  };
  const offReceipt = await rig.ports.commitLearning(front, offlineReq);
  assert.equal(offReceipt.items[0].local, 'not_applicable');
  assert.equal(offReceipt.items[0].remote, 'pending');
  assert.equal(offReceipt.items[0].code, 'remote_unavailable');
  assert.equal(rig.ledger.db.prepare('SELECT COUNT(*) AS n FROM cards').get().n, 0);
  const offDbRow = rig.ledger.db.prepare('SELECT remote_state, code, payload_json FROM receipt_items WHERE operation_id = ?').get(offReceipt.items[0].operationId);
  assert.equal(offDbRow.remote_state, 'pending');
  assert.equal(offDbRow.code, 'remote_unavailable');
  assert.ok(offDbRow.payload_json);

  rig.remote.offline(false);
  const retried = await rig.ports.commitLearning(front, offlineReq);
  assert.equal(retried.replayed, true);
  assert.equal(retried.items[0].remote, 'committed');
  const committedDbRow = rig.ledger.db.prepare('SELECT remote_state, code FROM receipt_items WHERE operation_id = ?').get(offReceipt.items[0].operationId);
  assert.equal(committedDbRow.remote_state, 'committed');
  assert.equal(committedDbRow.code, null);

  // 3. Disabling contributeRemote refuses remote-only append cleanly as failed/forbidden with zero remote writes.
  rig.config.workspaces[rig.workspaceId].contributeRemote = false;
  const writesBeforeDisabled = rig.remote.writes.length;
  const deniedReceipt = await rig.ports.commitLearning(front, {
    key: {kind: 'foreground', sessionId: rig.sessionId, startSeq: front.startSeq, rootCallId: 'r-ro-off', callId: 'c-ro-deny'},
    report: {
      operations: [{
        action: 'feedback',
        target: {domain: 'team', cardId: remoteCardId},
        verdict: 'support',
        basis: 'user',
        comment: 'Should be refused when sharing is off.',
        evidence: [{kind: 'user', quote: 'turn 21'}],
      }],
      summary: 'Refused remote append when sharing is off.',
    },
  });
  assert.equal(deniedReceipt.items[0].local, 'not_applicable');
  assert.equal(deniedReceipt.items[0].remote, 'failed');
  assert.equal(deniedReceipt.items[0].code, 'forbidden');
  assert.equal(rig.remote.writes.length, writesBeforeDisabled);
  assert.equal(rig.ledger.db.prepare('SELECT COUNT(*) AS n FROM cards').get().n, 0);
  const deniedDbRow = rig.ledger.db.prepare('SELECT remote_state, code FROM receipt_items WHERE operation_id = ?').get(deniedReceipt.items[0].operationId);
  assert.equal(deniedDbRow.remote_state, 'failed');
  assert.equal(deniedDbRow.code, 'forbidden');
});


test('commitLearning checks existing receipt before mutable revision and selector resolution while enforcing live write auth', async t => {
  const rig = await makeRig(t);
  const p = rig.ports;
  const auth = purpose => p.authorize({purpose, exec: rig.exec, signal: rig.exec.signal});

  async function submit(op, id, binding) {
    const g = auth('foreground');
    const key = {kind: 'foreground', sessionId: g.sessionId, startSeq: g.startSeq, rootCallId: id, callId: id};
    p.noteAttempt(g, key, op.action);
    if (binding) g.bind(binding.cardId, binding);
    try {
      return await p.commitLearning(g, {key, report: {operations: [op], summary: op.action}});
    } catch (e) {
      p.failAttempt(g, key, e.code);
      return {code: e.code};
    }
  }

  // 1. Feedback self-advances card revision r1 -> r2; exact replay returns replayed:true
  //    (both with stale r1 binding and without re-binding), and modified payload returns idempotency_conflict.
  const user = {kind: 'user', quote: 'turn 21'};
  const seed = await submit({
    action: 'add',
    kind: 'fact',
    title: 'Probe',
    content: 'Synthetic',
    applicability: 'Test',
    shareScope: 'personal',
    sourceType: 'user_assertion',
    evidence: [user],
  }, 'add-seed');
  const target = {domain: 'personal', cardId: seed.items[0].cardId};
  const read = await p.recall(auth('read'), {op: 'detail', ...target});
  const binding = {type: 'card', ...target, revision: read.items[0].revision};
  const fbOp = {
    action: 'feedback',
    target,
    basis: 'user',
    verdict: 'support',
    comment: 'Synthetic',
    evidence: [{kind: 'known', ref: target.cardId}, user],
  };
  const first = await submit(fbOp, 'feedback-replay', binding);
  assert.equal(first.replayed, false);
  assert.equal(first.items[0].revision, 2);

  const replayWithBinding = await submit(fbOp, 'feedback-replay', binding);
  assert.deepEqual(replayWithBinding, {...first, replayed: true});

  const replayWithoutBinding = await submit(fbOp, 'feedback-replay', null);
  assert.deepEqual(replayWithoutBinding, {...first, replayed: true});

  const fbConflict = await submit({...fbOp, comment: 'Changed'}, 'feedback-replay', binding);
  assert.deepEqual(fbConflict, {code: 'idempotency_conflict'});

  // 2. Add followed by appendOpenUser making the quote ambiguous still replays exact receipt
  //    and rejects changed payload with idempotency_conflict (not ambiguous_source).
  const addOp = {
    action: 'add',
    kind: 'fact',
    title: 'Ambiguous test',
    content: 'Synthetic body',
    applicability: 'Test',
    shareScope: 'personal',
    sourceType: 'user_assertion',
    evidence: [{kind: 'user', quote: 'deterministic and offline'}],
  };
  const firstAdd = await submit(addOp, 'add-ambig');
  assert.equal(firstAdd.replayed, false);
  rig.appendOpenUser('Another turn 21 message: keep tests deterministic and offline.');

  const replayAdd = await submit(addOp, 'add-ambig');
  assert.deepEqual(replayAdd, {...firstAdd, replayed: true});

  const conflictAdd = await submit({...addOp, title: 'Changed title'}, 'add-ambig');
  assert.deepEqual(conflictAdd, {code: 'idempotency_conflict'});

  // 3. Replay still enforces live write authorization (activeLearning.enabled=false -> scope_changed).
  const gRevoked = auth('foreground');
  rig.config.activeLearning.enabled = false;
  await assert.rejects(
    p.commitLearning(gRevoked, {
      key: {kind: 'foreground', sessionId: gRevoked.sessionId, startSeq: gRevoked.startSeq, rootCallId: 'add-ambig', callId: 'add-ambig'},
      report: {operations: [addOp], summary: addOp.action},
    }),
    {code: 'scope_changed'},
  );
  rig.config.activeLearning.enabled = true;

  // 4. Turn 21 closes: verify zero duplicate cards/feedback and open-to-closed throughSeq handoff
  //    lets Review Agent cite the exact same user event without origin_conflict.
  rig.switchTurn(22);
  const completedTurn21 = rig.turns.find(row => row.turn === 21);
  const rows = await p.listTurnWrites(auth('read'), [completedTurn21]);
  const fbRow = rows.find(x => x.action === 'feedback');
  assert.equal(fbRow.state, 'committed');
  assert.equal(fbRow.cards[0].feedbacks.length, 1);

  rig.setAgentIdle(true);
  await p.history.inspect(rig.workspaceId, 's1');
  const reviewSel = {workspaceId: rig.workspaceId, sessionId: 's1', trigger: 'auto', turns: [completedTurn21], redo: false};
  const autoGrant = p.authorize({purpose: 'auto', agent: rig.agent, selection: reviewSel});
  const t21Events = await p.history.readEvents(autoGrant, {sessionId: 's1', ...completedTurn21});
  const firstUserRef = t21Events.items.find(item => item.role === 'user' && item.text.includes('turn 21')).ref;
  const reviewTask = p.tasks.claim(autoGrant, reviewSel);
  const reviewReceipt = await p.commitLearning(autoGrant, {
    key: {kind: 'review', taskId: reviewTask.taskId},
    report: {
      operations: [{
        action: 'add',
        shareScope: 'personal',
        kind: 'fact',
        title: 'Reviewed same user event',
        content: 'Review Agent can cite an event already cited in the open foreground turn.',
        applicability: 'Test',
        sourceType: 'user_assertion',
        evidence: [firstUserRef],
      }],
      summary: 'Review cites same user event after turn close.',
    },
    settle: {
      task: reviewTask,
      stats: {modelCalls: 1, toolCalls: 0, inputTokens: 10, outputTokens: 10, elapsedMs: 50, reviewedWrites: 3, added: 1, observed: 0, feedbacks: 0, relations: 0},
    },
  });
  assert.equal(reviewReceipt.items[0].local, 'committed');
  const savedOrigins = rig.ledger.db.prepare('SELECT through_seq FROM evidence_origins WHERE session_id = ? AND turn = 21 AND role = ?').all('s1', 'user');
  assert.ok(savedOrigins.some(row => row.through_seq === completedTurn21.throughSeq));
});


test('replay enforces card blocking (personal, shareable local & remote, link peer), write revocation, and concurrent commit serialization', async t => {
  const rig = await makeRig(t, {team: true});
  const p = rig.ports;
  const auth = purpose => p.authorize({purpose, exec: rig.exec, signal: rig.exec.signal});

  // 1. Personal card blocked after Call 1 -> replay throws blocked; conflicting payload still throws idempotency_conflict.
  const g1 = auth('foreground');
  const addPersonalKey = {kind: 'foreground', sessionId: 's1', startSeq: g1.startSeq, rootCallId: 'r-blk-p', callId: 'c-blk-p'};
  const addPersonalReport = {
    operations: [{
      action: 'add',
      shareScope: 'personal',
      kind: 'fact',
      title: 'Personal block replay',
      content: 'Personal content.',
      applicability: 'Test',
      sourceType: 'user_assertion',
      evidence: [{kind: 'user', quote: 'turn 21'}],
    }],
    summary: 'add personal',
  };
  const personalFirst = await p.commitLearning(g1, {key: addPersonalKey, report: addPersonalReport});
  const personalCardId = personalFirst.items[0].cardId;
  rig.ledger.setVisibility(personalCardId, {workspaceId: rig.workspaceId, state: 'blocked', updatedBy: 'owner', expectedStateVersion: 0});

  await assert.rejects(
    p.commitLearning(auth('foreground'), {key: addPersonalKey, report: addPersonalReport}),
    {code: 'blocked'},
  );
  await assert.rejects(
    p.commitLearning(auth('foreground'), {key: addPersonalKey, report: {...addPersonalReport, summary: 'conflict'}}),
    {code: 'idempotency_conflict'},
  );

  // 2. Shareable card already synced (remote: committed) blocked remotely -> replay throws blocked.
  const g2 = auth('foreground');
  const addShareKey = {kind: 'foreground', sessionId: 's1', startSeq: g2.startSeq, rootCallId: 'r-blk-s', callId: 'c-blk-s'};
  const addShareReport = {
    operations: [{
      action: 'add',
      shareScope: 'shareable',
      kind: 'fact',
      title: 'Shareable remote block replay',
      content: 'Shareable content.',
      applicability: 'Test',
      sourceType: 'user_assertion',
      evidence: [{kind: 'user', quote: 'turn 21'}],
    }],
    summary: 'add shareable',
  };
  const shareFirst = await p.commitLearning(g2, {key: addShareKey, report: addShareReport});
  assert.equal(shareFirst.items[0].remote, 'committed');
  await rig.remote.block(shareFirst.items[0].cardId);

  await assert.rejects(
    p.commitLearning(auth('foreground'), {key: addShareKey, report: addShareReport}),
    {code: 'blocked'},
  );

  // 3. Link whose toId is blocked after Call 1 -> replay throws blocked.
  const g3 = auth('foreground');
  const seedFrom = await p.commitLearning(g3, {
    key: {kind: 'foreground', sessionId: 's1', startSeq: g3.startSeq, rootCallId: 'r-lnk-a', callId: 'c-lnk-a'},
    report: {
      operations: [{
        action: 'add',
        shareScope: 'personal',
        kind: 'fact',
        title: 'Link from card',
        content: 'From body.',
        applicability: 'Test',
        sourceType: 'user_assertion',
        evidence: [{kind: 'user', quote: 'turn 21'}],
      }],
      summary: 'seed from',
    },
  });
  const seedTo = await p.commitLearning(g3, {
    key: {kind: 'foreground', sessionId: 's1', startSeq: g3.startSeq, rootCallId: 'r-lnk-b', callId: 'c-lnk-b'},
    report: {
      operations: [{
        action: 'add',
        shareScope: 'personal',
        kind: 'fact',
        title: 'Link to card',
        content: 'To body.',
        applicability: 'Test',
        sourceType: 'user_assertion',
        evidence: [{kind: 'user', quote: 'turn 21'}],
      }],
      summary: 'seed to',
    },
  });
  const fromId = seedFrom.items[0].cardId;
  const toId = seedTo.items[0].cardId;
  const linkKey = {kind: 'foreground', sessionId: 's1', startSeq: g3.startSeq, rootCallId: 'r-lnk', callId: 'c-lnk'};
  const linkReport = {
    operations: [{
      action: 'link',
      from: {domain: 'personal', cardId: fromId},
      to: {domain: 'personal', cardId: toId},
      description: 'Related test facts.',
    }],
    summary: 'link cards',
  };
  const linkFirst = await p.commitLearning(g3, {key: linkKey, report: linkReport});
  assert.equal(linkFirst.replayed, false);
  rig.ledger.setVisibility(toId, {workspaceId: rig.workspaceId, state: 'blocked', updatedBy: 'owner', expectedStateVersion: 0});
  await assert.rejects(
    p.commitLearning(auth('foreground'), {key: linkKey, report: linkReport}),
    {code: 'blocked'},
  );

  // 4. Concurrent duplicate commitLearning calls with same key serialize cleanly:
  //    one commits (replayed:false), the other returns exact replay (replayed:true) without invalid_ref.
  const gConcA = auth('foreground');
  const gConcB = auth('foreground');
  gConcA.bind(fromId, {type: 'card', domain: 'personal', cardId: fromId, revision: 2});
  gConcB.bind(fromId, {type: 'card', domain: 'personal', cardId: fromId, revision: 2});
  const concKey = {kind: 'foreground', sessionId: 's1', startSeq: gConcA.startSeq, rootCallId: 'r-conc', callId: 'c-conc'};
  const concReport = {
    operations: [{
      action: 'feedback',
      target: {domain: 'personal', cardId: fromId},
      verdict: 'support',
      basis: 'user',
      comment: 'Concurrent feedback.',
      evidence: [{kind: 'known', ref: fromId}, {kind: 'user', quote: 'turn 21'}],
    }],
    summary: 'concurrent feedback',
  };
  const [resA, resB] = await Promise.all([
    p.commitLearning(gConcA, {key: concKey, report: concReport}),
    p.commitLearning(gConcB, {key: concKey, report: concReport}),
  ]);
  assert.deepEqual([resA.replayed, resB.replayed].sort(), [false, true]);
  assert.deepEqual(resA.items, resB.items);

  // 5. Write revocation (writeEnabled=false, aborted signal, switched turn) still blocks replay.
  rig.config.writeEnabled = false;
  await assert.rejects(p.commitLearning(gConcA, {key: concKey, report: concReport}), {code: 'forbidden'});
  rig.config.writeEnabled = true;

  const abortedAc = new AbortController();
  const gAborted = p.authorize({purpose: 'foreground', exec: {...rig.exec, signal: abortedAc.signal}});
  abortedAc.abort();
  await assert.rejects(p.commitLearning(gAborted, {key: concKey, report: concReport}), {code: 'request_aborted'});

  rig.switchTurn(22);
  await assert.rejects(p.commitLearning(gConcA, {key: concKey, report: concReport}), {code: 'scope_changed'});
});
