import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {installReview} from '../src/review-agent/index.mjs';
import {createHistoryHandler} from '../src/review-agent/history.mjs';
import {loopCase} from './support/loop-case.mjs';

const ZERO_STATS = Object.freeze({
  modelCalls: 0,
  toolCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  elapsedMs: 0,
  reviewedWrites: 0,
  added: 0,
  observed: 0,
  feedbacks: 0,
  relations: 0,
});

const ownerPeer = () => ({principal: {kind: 'owner'}, signal: new AbortController().signal});
const guestPeer = () => ({principal: {kind: 'guest'}, signal: new AbortController().signal});

async function waitForBulkDone(handle, workspaceId, peer, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await handle.history(
      'history-read',
      {workspaceKey: workspaceId, operation: 'history-bulk-status', input: {}},
      new AbortController().signal,
      peer,
    );
    assert.equal(res.ok, true, JSON.stringify(res));
    if (res.value?.value && res.value.value.state !== 'running') return res.value.value;
    await new Promise(r => setImmediate(r));
  }
  throw new Error('bulk job did not finish in time');
}

function seedTaskWithState(f, turnNumbers, state, reason = 'foreground', trigger = 'auto') {
  const targetTurns = f.turns.filter(row => turnNumbers.includes(row.turn));
  assert.equal(targetTurns.length, turnNumbers.length, `expected turns ${turnNumbers.join(',')}`);
  const sel = {
    workspaceId: f.workspaceId,
    sessionId: f.sessionId,
    trigger,
    turns: targetTurns,
    redo: false,
  };
  const savedReviewEnabled = f.config.review.enabled;
  f.config.review.enabled = true;
  f.rig.setAgentIdle(true);
  const g = f.ports.authorize({
    purpose: trigger === 'auto' ? 'auto' : 'manual',
    ...(trigger === 'auto' ? {agent: f.rig.agent} : {peer: ownerPeer(), confirmed: true}),
    selection: sel,
    signal: new AbortController().signal,
  });
  const task = f.ports.tasks.claim(g, sel);
  if (state !== 'running') {
    f.ports.tasks.finish(g, task, state, reason, ZERO_STATS);
  }
  f.config.review.enabled = savedReviewEnabled;
  return task;
}

test('manual-with-auto-off: redo succeeds with auto and active learning disabled and UI has no auto-retry', async t => {
  const f = await loopCase(t, {auto: false, script: 'manual'});
  const done = await f.manual([11, 13], {redo: true});
  assert.equal(done.state, 'succeeded');
  assert.equal(done.trigger, 'manual');
  assert.equal(done.redo, true);
  assert.equal(f.reviewRuns, 1);
  assert.deepEqual(f.reviewedTurns, [11, 13]);
  assert.equal(f.priorTask.state, 'interrupted');
  assert.equal(f.newCards, 0);
  assert.equal(f.uiShowsAutomaticRetry, false);
});

async function seedSucceededTask(f, turnNumbers) {
  const targetTurns = f.turns.filter(row => turnNumbers.includes(row.turn));
  assert.equal(targetTurns.length, turnNumbers.length, `expected turns ${turnNumbers.join(',')}`);
  const sel = {
    workspaceId: f.workspaceId,
    sessionId: f.sessionId,
    trigger: 'auto',
    turns: targetTurns,
    redo: false,
  };
  const savedReviewEnabled = f.config.review.enabled;
  f.config.review.enabled = true;
  f.rig.setAgentIdle(true);
  const g = f.ports.authorize({purpose: 'auto', agent: f.rig.agent, selection: sel, signal: new AbortController().signal});
  const task = f.ports.tasks.claim(g, sel);
  await f.ports.commitLearning(g, {
    key: {kind: 'review', taskId: task.taskId},
    report: {operations: [], summary: 'Seeded succeeded task.'},
    settle: {task, stats: ZERO_STATS},
  });
  f.config.review.enabled = savedReviewEnabled;
  return task;
}

test('bulk retries failed and interrupted turns once alongside new turns, excluding successes', async t => {
  const f = await loopCase(t, {auto: false, script: 'bulk'});
  const allTurnNums = f.turns.map(row => row.turn);
  const succeededNums = allTurnNums.slice(0, 2);
  const failedNums = allTurnNums.slice(2, 4);
  const interruptedNums = allTurnNums.slice(4, 6);
  const unclaimedNums = allTurnNums.slice(6);
  assert.ok(unclaimedNums.length >= 2);

  await seedSucceededTask(f, succeededNums);
  seedTaskWithState(f, failedNums, 'failed', 'timeout');
  seedTaskWithState(f, interruptedNums, 'interrupted', 'foreground');

  const cov = await f.coverage(50);
  assert.equal(cov.ok, true, JSON.stringify(cov));
  assert.equal('destination' in cov.value.value, false);
  assert.equal('domain' in cov.value.value, false);
  assert.equal(cov.value.value.totals.succeeded, 2);
  assert.equal(cov.value.value.totals.failed, 2);
  assert.equal(cov.value.value.totals.interrupted, 2);
  assert.equal(cov.value.value.totals.unclaimed, unclaimedNums.length);

  const started = await f.handle.history(
    'history-write',
    {
      workspaceKey: f.workspaceId,
      operation: 'history-bulk-start',
      input: {},
      expectedRevision: cov.value.revision,
      confirmed: true,
    },
    new AbortController().signal,
    f.peer,
  );
  assert.equal(started.ok, true, JSON.stringify(started));
  const finalJob = await waitForBulkDone(f.handle, f.workspaceId, f.peer);
  assert.equal(finalJob.state, 'completed');
  assert.ok(finalJob.totalTasks >= 1);
  assert.equal(finalJob.processedTasks, finalJob.totalTasks);
  assert.equal(finalJob.succeededTasks, finalJob.totalTasks);
  const claimedByBulk = finalJob.tasks.flatMap(task => task.turns).sort((a, b) => a - b);
  assert.deepEqual(claimedByBulk, allTurnNums.slice(2));
  assert.equal(finalJob.totalTurns, allTurnNums.length - 2);
  assert.equal(finalJob.processedTurns, finalJob.totalTurns);
  assert.equal(finalJob.skippedTurns, 0);
  assert.equal((await f.coverage(50)).value.value.totals.succeeded, allTurnNums.length);
});

test('single-turn size and privacy failures stay excluded; a combined size failure can split', async t => {
  const f = await loopCase(t, {auto:false, script:'bulk'});
  const [a,b,c,d] = f.turns.map(row=>row.turn);
  seedTaskWithState(f,[a],'failed','too_large');
  seedTaskWithState(f,[b],'failed','history_turn_secret');
  seedTaskWithState(f,[c,d],'failed','too_large');
  const totals = (await f.coverage(50)).value.value.totals;
  assert.equal(totals.failed,2);
  assert.ok(totals.blockedReasons.tooLarge >= 1 && totals.blockedReasons.secret >= 1);
  const preview = await f.preview(f.sessionId, 10);
  assert.equal(preview.ok,true,JSON.stringify(preview));
  assert.equal(preview.value.value.turns.some(row=>[a,b].includes(row.turn)),false);
});

test('expired running tasks can retry; a failed retry waits for the next bulk request', async t => {
  const f = await loopCase(t, {auto:false, script:[async()=>{throw Object.assign(new Error('timeout'),{code:'timeout'});} ]});
  const [first,...rest] = f.turns.map(row=>row.turn);
  await seedSucceededTask(f, rest);
  const live = seedTaskWithState(f,[first],'running');
  await f.clock.advance(live.deadlineAt - f.clock.now() + 1);
  const cov = await f.coverage(50);
  assert.equal(cov.value.value.totals.interrupted,1);
  const start = await f.handle.history('history-write',{workspaceKey:f.workspaceId,operation:'history-bulk-start',input:{},expectedRevision:cov.value.revision,confirmed:true},new AbortController().signal,f.peer);
  assert.equal(start.ok,true,JSON.stringify(start));
  const job = await waitForBulkDone(f.handle,f.workspaceId,f.peer);
  assert.deepEqual(job.tasks.flatMap(task=>task.turns),[first]);
  assert.equal(job.failedTasks + job.interruptedTasks,1);
});

test('history RPC rejects guest, aborted signal, historyEnabled=false, legacy domain/destination, unconfirmed writes, and stale revisions', async t => {
  const f = await loopCase(t, {auto: false, script: 'manual'});

  const denied = await f.handle.history('history-workspaces', {}, new AbortController().signal, guestPeer());
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'forbidden');

  const aborted = new AbortController();
  aborted.abort();
  const abRes = await f.handle.history('history-workspaces', {}, aborted.signal, f.peer);
  assert.equal(abRes.ok, false);
  assert.equal(abRes.error.code, 'request_aborted');

  f.config.historyEnabled = false;
  const offRes = await f.handle.history('history-workspaces', {}, new AbortController().signal, f.peer);
  assert.equal(offRes.ok, false);
  assert.equal(offRes.error.code, 'history_unavailable');
  f.config.historyEnabled = true;

  const wsRes = await f.handle.history('history-workspaces', {}, new AbortController().signal, f.peer);
  assert.equal(wsRes.ok, true);
  assert.equal(wsRes.value.workspaces.length, 1);
  assert.equal(wsRes.value.workspaces[0].key, f.workspaceId);
  assert.equal(wsRes.value.workspaces[0].writable, true);

  const cov = await f.coverage(50);
  assert.equal(cov.ok, true);

  // Legacy destination / domain rejected in history-coverage, history-bulk-start, and history-distill.
  for (const legacy of [{destination: 'both'}, {domain: 'team'}]) {
    const covLegacy = await f.handle.history(
      'history-read',
      {workspaceKey: f.workspaceId, operation: 'history-coverage', input: legacy},
      new AbortController().signal,
      f.peer,
    );
    assert.equal(covLegacy.ok, false);
    assert.ok(['invalid_request', 'invalid_shape'].includes(covLegacy.error.code));

    const bulkLegacy = await f.handle.history(
      'history-write',
      {workspaceKey: f.workspaceId, operation: 'history-bulk-start', input: legacy, expectedRevision: cov.value.revision, confirmed: true},
      new AbortController().signal,
      f.peer,
    );
    assert.equal(bulkLegacy.ok, false);
    assert.ok(['invalid_request', 'invalid_shape'].includes(bulkLegacy.error.code));

    const distillLegacy = await f.handle.history(
      'history-write',
      {
        workspaceKey: f.workspaceId,
        operation: 'history-distill',
        input: {sessionId: f.sessionId, turns: [{turn: 11, throughSeq: 1}], redo: false, ...legacy},
        expectedRevision: 'rev',
        confirmed: true,
      },
      new AbortController().signal,
      f.peer,
    );
    assert.equal(distillLegacy.ok, false);
    assert.ok(['invalid_request', 'invalid_shape'].includes(distillLegacy.error.code));
  }

  // Unconfirmed write rejected.
  const unconf = await f.handle.history(
    'history-write',
    {workspaceKey: f.workspaceId, operation: 'history-bulk-start', input: {}, expectedRevision: cov.value.revision, confirmed: false},
    new AbortController().signal,
    f.peer,
  );
  assert.equal(unconf.ok, false);
  assert.equal(unconf.error.code, 'confirmation_required');

  // Stale expectedRevision rejected.
  const stale = await f.handle.history(
    'history-write',
    {workspaceKey: f.workspaceId, operation: 'history-bulk-start', input: {}, expectedRevision: 'stale-rev', confirmed: true},
    new AbortController().signal,
    f.peer,
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, 'revision_conflict');

  // Interruption needs no redo. A successful retry does.
  let prev = await f.preview(f.sessionId, 10);
  assert.equal(prev.ok, true, JSON.stringify(prev));
  let t11 = prev.value.value.turns.find(row => row.turn === 11);
  if (!t11 && prev.value.value.nextCursor) {
    prev = await f.preview(f.sessionId, 10, prev.value.value.nextCursor);
    assert.equal(prev.ok, true, JSON.stringify(prev));
    t11 = prev.value.value.turns.find(row => row.turn === 11);
  }
  assert.ok(t11, 'turn 11 must appear in preview');
  assert.equal(t11.taskState, 'interrupted');
  const retry = revision => f.handle.history(
    'history-write',
    {
      workspaceKey: f.workspaceId,
      operation: 'history-distill',
      input: {sessionId: f.sessionId, turns: [{turn: 11, startSeq: t11.startSeq, throughSeq: t11.throughSeq}], redo: false},
      expectedRevision: revision,
      confirmed: true,
    },
    new AbortController().signal,
    f.peer,
  );
  const result = await retry(prev.value.revision);
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.value.task.state,'succeeded');
  const refusedRedo = await retry((await f.preview(f.sessionId,10)).value.revision);
  assert.equal(refusedRedo.ok, false);
  assert.equal(refusedRedo.error.code, 'already_claimed');

  // history-coverage-scan-status reports firstScan: false.
  const scan = await f.handle.history(
    'history-read',
    {workspaceKey: f.workspaceId, operation: 'history-coverage-scan-status', input: {}},
    new AbortController().signal,
    f.peer,
  );
  assert.deepEqual(scan, {ok: true, value: {value: {firstScan: false}}});
});

test('history-distill refuses overlapping active running task and cancels pending idle timer before claiming', async t => {
  const f = await loopCase(t, {auto: true, script: 'manual'});
  // Seed a live running task on the session -> manual must fail with stale_fence without overlapping.
  const liveTask = seedTaskWithState(f, [f.turns[0].turn], 'running', 'none', 'auto');
  assert.equal(liveTask.state, 'running');
  const prev = await f.preview(f.sessionId, 10);
  assert.equal(prev.ok, true, JSON.stringify(prev));
  const target = prev.value.value.turns.find(row => row.turn === f.turns[1].turn);
  const overlap = await f.handle.history(
    'history-write',
    {
      workspaceKey: f.workspaceId,
      operation: 'history-distill',
      input: {sessionId: f.sessionId, turns: [{turn: target.turn, startSeq: target.startSeq, throughSeq: target.throughSeq}], redo: false},
      expectedRevision: prev.value.revision,
      confirmed: true,
    },
    new AbortController().signal,
    f.peer,
  );
  assert.equal(overlap.ok, false);
  assert.equal(overlap.error.code, 'stale_fence');

  // Finish the running task as interrupted, arm a pending idle timer, and verify manual claims cleanly without auto firing.
  const gAuto = f.ports.authorize({
    purpose: 'auto',
    agent: f.rig.agent,
    selection: liveTask.selection,
    signal: new AbortController().signal,
  });
  f.ports.tasks.finish(gAuto, liveTask, 'interrupted', 'foreground', ZERO_STATS);
  f.config.review.enabled = true;
  f.rig.setAgentIdle(true);
  f.ctx.emit('agent/status', {agent: f.rig.agent, status: 'idle'});

  const prev2 = await f.preview(f.sessionId, 10);
  assert.equal(prev2.ok, true, JSON.stringify(prev2));
  const target2 = prev2.value.value.turns.find(row => row.turn === f.turns[1].turn);
  const okRes = await f.handle.history(
    'history-write',
    {
      workspaceKey: f.workspaceId,
      operation: 'history-distill',
      input: {sessionId: f.sessionId, turns: [{turn: target2.turn, startSeq: target2.startSeq, throughSeq: target2.throughSeq}], redo: false},
      expectedRevision: prev2.value.revision,
      confirmed: true,
    },
    new AbortController().signal,
    f.peer,
  );
  assert.equal(okRes.ok, true, JSON.stringify(okRes));
  assert.equal(okRes.value.task.state, 'succeeded');
  assert.equal(f.reviewRuns, 1);

  // Advancing idle clock must not trigger a duplicate auto run on target2.
  await f.clock.advance(f.config.review.idleMs ?? 30_000);
  assert.equal(f.reviewRuns, 1);
});

test('coverage status filter preserves workspace totals; busy session is skipped, not counted as processed', async t => {
  const f = await loopCase(t,{auto:false,script:'bulk'});
  seedTaskWithState(f,[f.turns[0].turn],'running');
  const cov = await f.handle.history('history-read',{workspaceKey:f.workspaceId,operation:'history-coverage',input:{status:'retry'}},new AbortController().signal,f.peer);
  assert.equal(cov.ok,true,JSON.stringify(cov));
  assert.deepEqual(cov.value.value.sessions,[]);
  assert.equal(cov.value.value.totals.running,1);
  const start = await f.handle.history('history-write',{workspaceKey:f.workspaceId,operation:'history-bulk-start',input:{},expectedRevision:cov.value.revision,confirmed:true},new AbortController().signal,f.peer);
  assert.equal(start.ok,true,JSON.stringify(start));
  const job = await waitForBulkDone(f.handle,f.workspaceId,f.peer);
  assert.equal(job.skippedTurns,f.turns.length-1);
  assert.equal(job.processedTurns,0);
});

for (const state of ['succeeded','running']) test(`a competing ${state} task after planning prevents bulk writes`, async t => {
  const f = await loopCase(t,{auto:false,script:'bulk'});
  let planned = false, injected = false;
  const history = {...f.ports.history, async inspect(...args) {
    if (planned && !injected) {
      injected = true;
      const first = [f.turns[0].turn];
      if (state==='running') seedTaskWithState(f,first,'running');
      else await seedSucceededTask(f,first);
    }
    return f.ports.history.inspect(...args);
  }};
  const handler = createHistoryHandler(f.ctx,{...f.ports,history},{reviewAdapter:{cancelSession(){planned=true;}}});
  t.after(()=>handler.close());
  const cov = await f.coverage(50);
  const start = await handler.history('history-write',{workspaceKey:f.workspaceId,operation:'history-bulk-start',input:{},expectedRevision:cov.value.revision,confirmed:true},new AbortController().signal,f.peer);
  assert.equal(start.ok,true,JSON.stringify(start));
  const job = await waitForBulkDone(handler,f.workspaceId,f.peer);
  assert.equal(injected,true);
  assert.equal(job.skippedTurns,f.turns.length);
  assert.equal(job.processedTurns,0);
  assert.deepEqual(job.tasks,[]);
});

test('incognito status overrides stale candidates and forbids manual review',async t=>{
  const f=await loopCase(t,{auto:false,script:'bulk'});
  const history={...f.ports.history,list:async()=>({sessions:[{sessionId:'a'},{sessionId:'b'}]}),
    inspect:async(_,id)=>({incognito:id==='b',eligible:[f.turns[0]],unneeded:1})};
  const handler=createHistoryHandler(f.ctx,{...f.ports,history});
  t.after(()=>handler.close());
  const run=(operation,input,write=false)=>handler.history(write?'history-write':'history-read',{
    workspaceKey:f.workspaceId,operation,input,...(write?{confirmed:true,expectedRevision:'stale'}:{})},new AbortController().signal,f.peer);
  const all=(await run('history-coverage',{})).value.value;
  assert.equal(all.sessions[1].incognito,true);
  assert.equal(all.totals.unclaimed,1);
  assert.equal(all.totals.unneeded,1);
  assert.equal((await run('history-coverage',{status:'pending'})).value.value.sessions.length,1);
  assert.equal((await run('history-preview',{sessionId:'b'})).error.code,'forbidden');
  const {turn,throughSeq}=f.turns[0];
  assert.equal((await run('history-distill',{sessionId:'b',turns:[{turn,throughSeq}],redo:true},true)).error.code,'forbidden');
  assert.equal(f.reviewRuns,0);
  assert.equal(f.newCards,0);
});

test('status filter paginates matches only and retains workspace totals and revision', async t => {
  const f = await loopCase(t,{auto:false,script:'bulk'});
  const history = {...f.ports.history,
    list:async()=>({sessions:['a','b','c','d'].map(sessionId=>({sessionId}))}),
    inspect:async(_,id)=>({eligible:['a','c'].includes(id)?[f.turns[0]]:[],unneeded:['b','d'].includes(id)?1:0}),
  };
  const handler = createHistoryHandler(f.ctx,{...f.ports,history});
  t.after(()=>handler.close());
  const page = async input => {
    const res = await handler.history('history-read',{workspaceKey:f.workspaceId,operation:'history-coverage',input},new AbortController().signal,f.peer);
    assert.equal(res.ok,true,JSON.stringify(res));
    return res.value;
  };
  const first = await page({limit:1,status:'unneeded'});
  assert.ok(first.value.nextCursor);
  const last = await page({limit:1,status:'unneeded',cursor:first.value.nextCursor});
  assert.deepEqual([...first.value.sessions,...last.value.sessions].map(s=>s.sessionId),['b','d']);
  assert.equal(last.value.nextCursor,null);
  assert.equal(last.value.totals.unclaimed,2);
  assert.deepEqual(first.value.totals,last.value.totals);
  assert.equal(first.revision,(await page({})).revision);
});

test('bulk job stops immediately on signal abort and close() is idempotent', async t => {
  let entered = 0;
  let releaseFirst;
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  const f = await loopCase(t, {
    auto: false,
    script: [
      async ({signal}) => {
        entered += 1;
        await new Promise((resolve, reject) => {
          if (signal?.aborted) { reject(Object.assign(new Error('aborted'), {code: 'request_aborted'})); return; }
          signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {code: 'request_aborted'})), {once: true});
          gate.then(resolve);
        });
        return {calls: [{id: 'c1', name: 'submit_review', arguments: {operations: [], summary: 'done'}}], usage: {inputTokens: 1, outputTokens: 1}};
      },
    ],
  });
  f.config.review.batchTurns = 1;
  const cov = await f.coverage(50);
  const ac = new AbortController();
  const started = await f.handle.history(
    'history-write',
    {workspaceKey: f.workspaceId, operation: 'history-bulk-start', input: {}, expectedRevision: cov.value.revision, confirmed: true},
    ac.signal,
    f.peer,
  );
  assert.equal(started.ok, true, JSON.stringify(started));
  for (let i = 0; i < 50 && entered === 0; i++) await new Promise(r => setImmediate(r));
  assert.equal(entered, 1);
  ac.abort();
  const finalJob = await waitForBulkDone(f.handle, f.workspaceId, f.peer);
  releaseFirst();
  assert.equal(finalJob.state, 'interrupted');
  assert.ok(finalJob.processedTurns < finalJob.totalTurns);
  assert.equal(entered, 1);
  await f.handle.close();
  await f.handle.close();
});

test('status validates L1 filters, rejects guest, and aggregates across workspaces when workspaceId is omitted', async t => {
  const f = await loopCase(t, {auto: false, script: 'manual'});
  await f.manual([11], {redo: true});

  const denied = await f.handle.status({}, new AbortController().signal, guestPeer());
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'forbidden');

  const badFilter = await f.handle.status({status: 'committed'}, new AbortController().signal, f.peer);
  assert.equal(badFilter.ok, false);
  assert.equal(badFilter.error.code, 'invalid_request');

  const otherPath = join(f.rig.tempDir, 'ws-second');
  mkdirSync(otherPath, {recursive: true});
  const otherId = 'native-second';
  const rows = f.ctx.workspaceRegistry.list();
  rows.push({id: 'native-second', title: 'Second', path: otherPath, sessionIds: []});

  const page = await f.handle.status({limit: 10}, new AbortController().signal, f.peer);
  assert.equal(page.ok, true, JSON.stringify(page));
  assert.ok(page.value.items.length >= 2);
  assert.ok(page.value.items.some(item => item.state === 'succeeded' && item.trigger === 'manual'));
  assert.ok(page.value.items.some(item => item.state === 'interrupted' && item.trigger === 'auto'));
  // Only succeeded tasks in our run have runtime remoteSummary; unrelated workspace has 0 items.
  const otherOnly = await f.handle.status({workspaceId: otherId}, new AbortController().signal, f.peer);
  assert.deepEqual(otherOnly, {ok: true, value: {items: [], nextCursor: null}});

  const filtered = await f.handle.status({workspaceId: f.workspaceId, state: 'succeeded'}, new AbortController().signal, f.peer);
  assert.equal(filtered.ok, true);
  assert.ok(filtered.value.items.every(item => item.state === 'succeeded'));

  // Re-installing installReview directly returns frozen available:true handle.
  const second = installReview(f.ctx, f.ports);
  assert.equal(second.available, true);
  assert.equal(Object.isFrozen(second), true);
  await second.close();
});

test('bulk selection budgets the final reply rather than discarded drafts', async t => {
  const f = await loopCase(t, {auto: false, script: [{calls: [{id: 'submit', name: 'submit_review', arguments: {operations: [], summary: 'ok'}}]}]});
  for (const ev of f.events.filter(e => e.type === 'assistant/message')) {
    const draft = f.events[ev.seq - 2];
    draft.type = 'assistant/message';
    draft.surfaceOp = 'append';
    draft.data = structuredClone(ev.data);
    draft.data.message.content = [{type: 'text', text: 'discarded'.repeat(500)}];
    Object.assign(f.events[ev.seq - 1], {type: 'step/start', data: {turn: ev.data.turn, step: 2}});
    ev.data.step = 2;
  }
  Object.assign(f.config.review, {batchTurns: 20, maxContextChars: 12000});
  const cov = await f.coverage(50);
  const started = await f.handle.history('history-write', {workspaceKey: f.workspaceId, operation: 'history-bulk-start', input: {}, expectedRevision: cov.value.revision, confirmed: true}, new AbortController().signal, f.peer);
  assert.equal(started.ok, true);
  const job = await waitForBulkDone(f.handle, f.workspaceId, f.peer);
  assert.equal(job.totalTasks, 1);
  assert.equal(job.succeededTasks, 1);
  assert.equal(job.tasks[0].turns.length, f.turns.length);
});

test('bulk selection fits tool-heavy history into one index-only batch', async t => {
  const f = await loopCase(t, {auto: false, script: [{calls: [{id: 'submit', name: 'submit_review', arguments: {operations: [], summary: 'ok'}}]}]});
  const results = f.events.filter(e => e.type === 'tool/result');
  assert.ok(results.length >= 6);
  for (const e of results) e.data.message.content = [{type: 'text', text: 'X'.repeat(4000)}];
  Object.assign(f.config.review, {batchTurns: 20, maxContextChars: 24000, dialogTokens: 32768});
  const cov = await f.coverage(50);
  const started = await f.handle.history('history-write', {workspaceKey: f.workspaceId, operation: 'history-bulk-start', input: {}, expectedRevision: cov.value.revision, confirmed: true}, new AbortController().signal, f.peer);
  assert.equal(started.ok, true);
  const job = await waitForBulkDone(f.handle, f.workspaceId, f.peer);
  assert.equal(job.totalTasks, 1);
  assert.equal(job.succeededTasks, 1);
  assert.equal(job.tasks[0].turns.length, f.turns.length);
});

test('regression #1: bulk batch pre-sizing accounts for actual turn events, tool index, and foreground writes near maxContextChars', async t => {
  const f = await loopCase(t, {auto: false, script: Array.from({length: 10}, () => ({
    calls: [{id: 'submit-sized', name: 'submit_review', arguments: {operations: [], summary: 'Sized bulk batch ok.'}}],
    usage: {inputTokens: 10, outputTokens: 5},
  }))});
  // Keep only 4 turns so the test is focused and deterministic.
  const targetNums = f.turns.slice(0, 4).map(row => row.turn);
  const skipNums = f.turns.slice(4).map(row => row.turn);
  if (skipNums.length > 0) {
    await seedSucceededTask(f, skipNums);
  }

  // Inflate user + tool payloads and seed one foreground write on turn 1 so combined size
  // exceeds maxContextChars while each single turn fits inside maxContextChars.
  const padUser = 'U'.repeat(2_000);
  const padTool = 'T'.repeat(2_000);
  for (const turnRef of f.turns.slice(0, 4)) {
    for (const ev of f.events) {
      if (ev.seq < turnRef.startSeq || ev.seq > turnRef.throughSeq) continue;
      if (ev.type === 'user/message' && Array.isArray(ev.data?.content)) {
        ev.data.content = [{type: 'text', text: `Turn ${turnRef.turn} ${padUser}`}];
      }
      if (ev.type === 'tool/result' && Array.isArray(ev.data?.message?.content)) {
        ev.data.message.content = [{type: 'text', text: `Tool ${turnRef.turn} ${padTool}`}];
      }
    }
  }
  const firstTurn = f.turns[0];
  const userEv = f.events.find(ev => ev.seq >= firstTurn.startSeq && ev.seq <= firstTurn.throughSeq && ev.type === 'user/message');
  const writeQuote = userEv.data.content[0].text.slice(0, 64);
  const fgSaved = f.config.activeLearning.enabled;
  f.config.activeLearning.enabled = true;
  const fgAc = new AbortController();
  const prevOpen = f.rig.agent.status;
  f.rig.setAgentIdle(false);
  const origTurnBoundary = f.ctx.agents.turnBoundaryOf;
  const origInitiator = f.ctx.agents.currentInitiator;
  f.ctx.agents.turnBoundaryOf = () => ({openTurnStartSeq: firstTurn.startSeq});
  f.ctx.agents.currentInitiator = () => f.rig.agent;
  try {
    const front = f.ports.authorize({purpose: 'foreground', exec: {agent: f.rig.agent, signal: fgAc.signal}});
    const callKey = {
      kind: 'foreground',
      sessionId: f.sessionId,
      startSeq: firstTurn.startSeq,
      rootCallId: 'bulk-size-root',
      callId: 'bulk-size-commit',
    };
    f.ports.noteAttempt(front, callKey, 'add');
    await f.ports.commitLearning(front, {
      key: callKey,
      report: {
        operations: [{
          action: 'add',
          shareScope: 'personal',
          kind: 'fact',
          title: 'Bulk sizing write card',
          content: 'W'.repeat(2_200),
          applicability: 'Bulk sizing regression test.',
          sourceType: 'user_assertion',
          evidence: [{kind: 'user', quote: writeQuote}],
        }],
        summary: 'Seed write for bulk sizing regression.',
      },
      settle: null,
    });
  } finally {
    f.ctx.agents.turnBoundaryOf = origTurnBoundary;
    f.ctx.agents.currentInitiator = origInitiator;
    f.rig.setAgentIdle(prevOpen === 'idle');
    f.config.activeLearning.enabled = fgSaved;
  }

  f.config.review.batchTurns = 20;
  f.config.review.maxContextChars = 12_000;
  f.config.review.dialogTokens = 32_768;
  f.config.review.lookbackTurns = 0;

  seedTaskWithState(f,targetNums,'failed','too_large');
  const cov = await f.coverage(50);
  assert.equal(cov.ok, true, JSON.stringify(cov));
  assert.equal(cov.value.value.totals.failed, 4);

  const started = await f.handle.history(
    'history-write',
    {workspaceKey: f.workspaceId, operation: 'history-bulk-start', input: {}, expectedRevision: cov.value.revision, confirmed: true},
    new AbortController().signal,
    f.peer,
  );
  assert.equal(started.ok, true, JSON.stringify(started));
  const finalJob = await waitForBulkDone(f.handle, f.workspaceId, f.peer);
  assert.equal(finalJob.state, 'completed');
  assert.equal(finalJob.failedTasks, 0, JSON.stringify(finalJob.tasks));
  assert.ok(finalJob.totalTasks >= 2, `expected multi-batch split, got ${finalJob.totalTasks}`);
  assert.equal(finalJob.succeededTasks, finalJob.totalTasks);
  assert.deepEqual(finalJob.tasks.flatMap(task => task.turns).sort((a, b) => a - b), [...targetNums].sort((a, b) => a - b));
});

test('regression #2: concurrent history-bulk-start calls allow exactly one start and reject the second with stale_fence', async t => {
  const f = await loopCase(t, {auto: false, script: 'bulk'});
  const cov = await f.coverage(50);
  assert.equal(cov.ok, true, JSON.stringify(cov));

  const payload = {
    workspaceKey: f.workspaceId,
    operation: 'history-bulk-start',
    input: {},
    expectedRevision: cov.value.revision,
    confirmed: true,
  };
  const [res1, res2] = await Promise.all([
    f.handle.history('history-write', payload, new AbortController().signal, f.peer),
    f.handle.history('history-write', payload, new AbortController().signal, f.peer),
  ]);
  const oks = [res1, res2].filter(r => r.ok === true);
  const fails = [res1, res2].filter(r => r.ok === false);
  assert.equal(oks.length, 1, JSON.stringify([res1, res2]));
  assert.equal(fails.length, 1, JSON.stringify([res1, res2]));
  assert.equal(fails[0].error.code, 'stale_fence');
  const finalJob = await waitForBulkDone(f.handle, f.workspaceId, f.peer);
  assert.equal(finalJob.jobId, oks[0].value.jobId);
});

test('regression #3: cross-workspace status({limit: 200}) paginates past 200 tasks in one workspace', async t => {
  const f = await loopCase(t, {auto: false, script: 'manual'});
  const otherPath = join(f.rig.tempDir, 'ws-empty-page');
  mkdirSync(otherPath, {recursive: true});
  f.ctx.workspaceRegistry.list().push({id: 'native-empty-page', title: 'Empty', path: otherPath, sessionIds: []});

  // Insert 205 deterministic task rows for the primary workspace (204 extra + 1 prior interrupted from loopCase).
  const insertTask = f.ledger.db.prepare(`INSERT INTO tasks(
    task_id, workspace_id, session_id, trigger, redo, fence, state,
    started_at, deadline_at, finished_at, reason, stats_json, selection_json
  ) VALUES (?, ?, ?, 'manual', 0, ?, 'succeeded', ?, ?, ?, NULL, NULL, ?)`);
  const baseStarted = 1_700_000_000_000;
  for (let i = 0; i < 205; i += 1) {
    const taskId = `task_page_${String(i).padStart(3, '0')}`;
    const startedAt = baseStarted + i * 10;
    const selection = JSON.stringify({
      workspaceId: f.workspaceId,
      sessionId: f.sessionId,
      trigger: 'manual',
      turns: [{turn: 1, startSeq: 0, throughSeq: 1}],
      redo: false,
    });
    insertTask.run(taskId, f.workspaceId, f.sessionId, `fence_${i}`, startedAt, startedAt + 600_000, startedAt + 5, selection);
  }

  const page1 = await f.handle.status({limit: 200}, new AbortController().signal, f.peer);
  assert.equal(page1.ok, true, JSON.stringify(page1));
  assert.equal(page1.value.items.length, 200);
  assert.ok(typeof page1.value.nextCursor === 'string' && page1.value.nextCursor.length > 0, 'expected non-null nextCursor at limit=200');

  const page2 = await f.handle.status({limit: 200, cursor: page1.value.nextCursor}, new AbortController().signal, f.peer);
  assert.equal(page2.ok, true, JSON.stringify(page2));
  assert.ok(page2.value.items.length >= 5, `expected remaining tasks on page 2, got ${page2.value.items.length}`);
  assert.equal(page2.value.nextCursor, null);
  const seen = new Set(page1.value.items.map(item => item.taskId));
  for (const item of page2.value.items) {
    assert.equal(seen.has(item.taskId), false, `duplicate task across pages: ${item.taskId}`);
  }
});
