import {registryFor} from './support/registry.mjs';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {MemoryError} from '../src/domain.mjs';
import {createAuthority} from '../src/dsh/authority.mjs';
import {createHistoryReader} from '../src/history.mjs';
import {openLedger} from '../src/learning/ledger.mjs';
import {createSync} from '../src/learning/sync.mjs';
import {createLearningPorts} from '../src/memory-service.mjs';
import {reviewTask} from '../src/review-agent/loop.mjs';
import {selectTurns} from '../src/review-agent/scheduler.mjs';
import {attachReview} from '../src/review-agent/session-adapter.mjs';
import {makeClock} from './support/learning-clock.mjs';
import {loopCase} from './support/loop-case.mjs';
import {syntheticEmbedding} from './support/synthetic-embedding.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

function makeEventBus(callLog = null) {
  const listeners = new Map();
  return {
    on(name, fn) {
      callLog?.push(`on:${name}`);
      let list = listeners.get(name);
      if (!list) {
        list = [];
        listeners.set(name, list);
      }
      list.push(fn);
      return () => {
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    emit(name, ...args) {
      const list = listeners.get(name);
      if (!list) return;
      for (const fn of [...list]) {
        fn(...args);
      }
    },
    listenerCount() {
      let total = 0;
      for (const list of listeners.values()) total += list.length;
      return total;
    },
  };
}

function buildTurnEvents(specs, baseTime = 1_700_000_000_000) {
  const events = [];
  let seq = 0;
  const push = (type, data, extra = {}) => {
    const ev = {seq, time: extra.time ?? baseTime + seq, type, data};
    if (extra.surfaceOp !== undefined) ev.surfaceOp = extra.surfaceOp;
    if (extra.sourceEventSeqs !== undefined) ev.sourceEventSeqs = extra.sourceEventSeqs;
    events.push(ev);
    seq += 1;
    return ev;
  };
  const turnRefs = [];
  for (const spec of specs) {
    if (spec.raw) {
      push(spec.raw.type, spec.raw.data ?? {}, spec.raw.extra);
      continue;
    }
    const turn = spec.turn;
    const startEv = push('turn/start', {turn}, {time: spec.startTime ?? baseTime + seq});
    if (spec.user !== false && spec.user !== null) {
      push(
        'user/message',
        {
          id: `u-${turn}-${seq}`,
          role: 'user',
          source: spec.userSource ?? {kind: 'user'},
          content: [{type: 'text', text: spec.user ?? `Turn ${turn} user request.`}],
        },
        {surfaceOp: spec.userSurfaceOp ?? 'append', sourceEventSeqs: spec.userSourceEventSeqs},
      );
    }
    for (const tool of spec.tools ?? []) {
      const callId = tool.callId ?? `call-${turn}-${seq}`;
      push('tool/call', {
        turn,
        step: 1,
        callId,
        name: tool.name ?? 'read_file',
        arguments: typeof tool.arguments === 'string' ? tool.arguments : JSON.stringify(tool.arguments ?? {}),
      });
      push(
        'tool/result',
        {
          turn,
          step: 1,
          ok: tool.ok ?? true,
          message: {
            role: 'tool',
            toolCallId: callId,
            source: {kind: 'tool', callId},
            content: [{type: 'text', text: tool.result ?? 'ok'}],
          },
        },
        {surfaceOp: 'append'},
      );
    }
    if (spec.assistant !== false && spec.assistant !== null) {
      push(
        'assistant/message',
        {
          turn,
          step: 1,
          message: {
            id: `a-${turn}-${seq}`,
            role: 'assistant',
            source: spec.assistantSource ?? {kind: 'model', provider: 'mock', model: 'mock'},
            content: [{type: 'text', text: spec.assistant ?? `Turn ${turn} done.`}],
          },
        },
        {surfaceOp: 'append'},
      );
    }
    if (spec.end !== false) {
      const reason = spec.reason ?? {kind: 'completed'};
      const endEv = push('turn/end', {turn, reason}, {time: spec.endTime ?? baseTime + seq});
      turnRefs.push({turn, startSeq: startEv.seq, throughSeq: endEv.seq});
    }
  }
  return {events, turnRefs};
}

function buildStreamResponse(summary = 'ok') {
  return async function* () {
    const args = JSON.stringify({operations: [], summary});
    yield {type: 'block-start', index: 0, blockType: 'tool-call'};
    yield {type: 'tool-call-delta', index: 0, id: 'submit-1', name: 'submit_review', argumentsDelta: args};
    yield {type: 'block-end', index: 0, block: {type: 'tool-call', id: 'submit-1', name: 'submit_review', arguments: args}};
    yield {type: 'usage', usage: {inputTokens: 10, outputTokens: 5}};
    yield {type: 'finish', reason: {kind: 'tool-calls'}};
  };
}

async function makeSchedulingCase(t, options = {}) {
  const {
    now = 1_700_000_000_000,
    config: extraConfig = {},
    workspaces: wsSpecs = null,
    onListAgents,
    callLog,
    onPrepareCall,
    streamFactory,
  } = options;

  const tempDir = mkdtempSync(join(tmpdir(), 'mp-sched-'));
  const dataDir = join(tempDir, 'learning');
  const clock = makeClock(now);
  const embedding = syntheticEmbedding();
  const runtimeAbort = new AbortController();
  const bus = makeEventBus(callLog);

  const specs = wsSpecs ?? [{key: 'w1', sessionId: 's1', turns: [], autoDistill: true}];
  const sessions = new Map();
  const agents = new Map();
  const registryRows = [];
  const wsConfigMap = {};
  const workspaceMeta = {};

  for (const spec of specs) {
    const wsPath = join(tempDir, spec.key);
    mkdirSync(wsPath, {recursive: true});
    const wsId = `native-${spec.key}`;
    const sid = spec.sessionId;
    const events = [];
    const header = {
      version: 4,
      id: sid,
      cwd: wsPath,
      createdAt: now,
      isSeeded: false,
      ...(spec.header ?? {}),
    };
    const rec = {
      sessionId: sid,
      workspaceId: wsId,
      workspacePath: wsPath,
      header,
      events,
      revision: 1,
      openTurnStartSeq: null,
      openTurn: null,
    };
    sessions.set(sid, rec);

    const sessionObj = {
      id: sid,
      header,
      inheritedEventCount: spec.inheritedEventCount ?? 0,
    };
    const agentObj = {
      id: sid,
      session: sessionObj,
      status: spec.status ?? 'idle',
      inbox: {nextTurn: [], nextStep: []},
    };
    agents.set(sid, agentObj);
    registryRows.push({
      id: `native-${spec.key}`,
      path: wsPath,
      title: `Workspace ${spec.key}`,
      sessionIds: [sid],
    });
    wsConfigMap[wsId] = {
      nativeWorkspaceId: `native-${spec.key}`,
      autoDistill: spec.autoDistill !== false,
      contributeRemote: false,
    };
    workspaceMeta[spec.key] = {
      workspaceId: wsId,
      workspacePath: wsPath,
      sessionId: sid,
      agent: agentObj,
      session: sessionObj,
      rec,
    };
  }

  const workspaceRegistry = registryFor(()=>registryRows);
  const sessionPersistence = {
    async stat(id) {
      const rec = sessions.get(id);
      if (!rec) return undefined;
      return {
        formatStatus: 'current',
        revision: String(rec.revision),
        eventCount: rec.events.length,
        sizeBytes: JSON.stringify(rec.events).length,
        header: structuredClone(rec.header),
      };
    },
    async open(id, access) {
      const rec = sessions.get(id);
      if (!rec || access !== 'read') {
        throw Object.assign(new Error('missing'), {name: 'SessionPersistenceNotFoundError'});
      }
      return {
        id,
        access: 'read',
        header: structuredClone(rec.header),
        inheritedEventCount: rec.inheritedEventCount ?? 0,
        async read(offset, length) {
          return {eventState: 'detached', events: structuredClone(rec.events.slice(offset, offset + length))};
        },
        async close() {},
      };
    },
    async list() {
      return [...sessions.values()].map(rec => ({
        formatStatus: 'current',
        revision: String(rec.revision),
        header: structuredClone(rec.header),
      }));
    },
  };

  const modelResolveCalls = [];
  const llmCalls = [];
  const ctx = {
    on: bus.on,
    emit: bus.emit,
    agents: {
      get: id => agents.get(id),
      list: () => {
        callLog?.push('agents.list');
        onListAgents?.();
        return [...agents.values()];
      },
      currentInitiator: () => undefined,
      turnBoundaryOf: s => {
        const rec = sessions.get(s?.id);
        return rec && rec.openTurnStartSeq !== null ? {openTurnStartSeq: rec.openTurnStartSeq} : undefined;
      },
    },
    sessions: {
      get: id => agents.get(id)?.session,
      async flush() {},
    },
    workspaceRegistry,
    sessionPersistence,
    llm: {
      async prepareCall(config, signal) {
        if (onPrepareCall) return onPrepareCall(config, signal);
        const record = {config: structuredClone(config)};
        llmCalls.push(record);
        return Object.freeze({
          config: Object.freeze(structuredClone(config)),
          retryPolicy: Object.freeze({mode: 'normal', maxRetries: 0, retryableCodes: []}),
          adapterDefaults: Object.freeze({}),
          stream(options) {
            record.messages = structuredClone(options.messages);
            record.tools = structuredClone(options.tools ?? []);
            const gen = streamFactory ? streamFactory(options, llmCalls.length - 1) : buildStreamResponse();
            return gen();
          },
        });
      },
    },
  };
  for (const agentObj of agents.values()) {
    agentObj.ctx = ctx;
  }

  const config = {
    enabled: true,
    activeLearning: {enabled: true},
    review: {enabled: true, timeoutSeconds: 600, ...(extraConfig.review ?? {})},
    writeEnabled: true,
    confirmWrites: false,
    historyEnabled: true,
    originalTool: true,
    excludedWorkspaces: [],
    dataDir,
    ...Object.fromEntries(Object.entries(extraConfig).filter(([k]) => k !== 'review' && k !== 'workspaces')),
    workspaces: {
      ...wsConfigMap,
      ...(extraConfig.workspaces ?? {}),
    },
  };

  const history = createHistoryReader({
    workspaceRegistry,
    sessionPersistence,
    workspaces: config.workspaces,
  });

  const authority = createAuthority({getConfig: () => config, workspaceRegistry, signal: runtimeAbort.signal});
  const ledger = openLedger({dir: dataDir, clock, embedding});
  const sync = createSync({clock, resolveTarget: () => null, ledger, signal: runtimeAbort.signal});
  const models = Object.freeze({
    async resolve(req = {}) {
      modelResolveCalls.push(req);
      return Object.freeze({provider: 'portal-fixture', model: 'm-1', maxTokens: 1024, reasoningEffort: 'low'});
    },
  });
  const rawPorts = createLearningPorts({
    ctx,
    getConfig: () => config,
    authority,
    history,
    models,
    embedding,
    clock,
    signal: runtimeAbort.signal,
    ledger,
    sync,
    resolveTarget: () => null,
  });

  const claims = [];
  const origClaim = rawPorts.tasks.claim;
  const ports = Object.freeze({
    ...rawPorts,
    tasks: Object.freeze({
      ...rawPorts.tasks,
      claim(g, selection) {
        const task = origClaim(g, selection);
        claims.push(structuredClone(task));
        return task;
      },
    }),
  });

  function pushEvent(wsKey, type, data, extra = {}) {
    const meta = workspaceMeta[wsKey];
    const ev = {
      seq: meta.rec.events.length,
      time: extra.time ?? clock.now(),
      type,
      data,
    };
    if (extra.surfaceOp !== undefined) ev.surfaceOp = extra.surfaceOp;
    if (extra.sourceEventSeqs !== undefined) ev.sourceEventSeqs = extra.sourceEventSeqs;
    meta.rec.events.push(ev);
    meta.rec.revision += 1;
    if (extra.emit !== false) {
      bus.emit('session/event', meta.session, ev);
    }
    return ev;
  }

  function appendCompletedTurn(wsKey, {turn, user, assistant, tools = [], emit = true, time} = {}) {
    const meta = workspaceMeta[wsKey];
    const startEv = pushEvent(wsKey, 'turn/start', {turn}, {emit, time});
    if (user !== false && user !== null) {
      pushEvent(
        wsKey,
        'user/message',
        {
          id: `u-${wsKey}-${turn}-${meta.rec.events.length}`,
          role: 'user',
          source: {kind: 'user'},
          content: [{type: 'text', text: user ?? `User turn ${turn}.`}],
        },
        {surfaceOp: 'append', emit, time},
      );
    }
    for (const tool of tools) {
      const callId = tool.callId ?? `call-${wsKey}-${turn}-${meta.rec.events.length}`;
      pushEvent(
        wsKey,
        'tool/call',
        {
          turn,
          step: 1,
          callId,
          name: tool.name ?? 'read_file',
          arguments: typeof tool.arguments === 'string' ? tool.arguments : JSON.stringify(tool.arguments ?? {}),
        },
        {emit, time},
      );
      pushEvent(
        wsKey,
        'tool/result',
        {
          turn,
          step: 1,
          ok: tool.ok ?? true,
          message: {
            role: 'tool',
            toolCallId: callId,
            source: {kind: 'tool', callId},
            content: [{type: 'text', text: tool.result ?? 'ok'}],
          },
        },
        {surfaceOp: 'append', emit, time},
      );
    }
    if (assistant !== false && assistant !== null) {
      pushEvent(
        wsKey,
        'assistant/message',
        {
          turn,
          step: 1,
          message: {
            id: `a-${wsKey}-${turn}-${meta.rec.events.length}`,
            role: 'assistant',
            source: {kind: 'model', provider: 'mock', model: 'mock'},
            content: [{type: 'text', text: assistant ?? `Assistant turn ${turn}.`}],
          },
        },
        {surfaceOp: 'append', emit, time},
      );
    }
    const endEv = pushEvent(wsKey, 'turn/end', {turn, reason: {kind: 'completed'}}, {emit, time});
    return {turn, startSeq: startEv.seq, throughSeq: endEv.seq};
  }

  function setStatus(wsKey, status, {emit = true} = {}) {
    const meta = workspaceMeta[wsKey];
    meta.agent.status = status;
    if (emit) bus.emit('agent/status', {agent: meta.agent, status});
  }

  function listTasks(wsKey) {
    const meta = workspaceMeta[wsKey];
    return ledger.db.prepare(`
      SELECT task_id AS taskId, trigger, state, started_at AS startedAt, deadline_at AS deadlineAt, finished_at AS finishedAt, reason, selection_json AS selectionJson
      FROM tasks WHERE workspace_id = ? AND session_id = ? ORDER BY started_at ASC, rowid ASC
    `).all(meta.workspaceId, meta.sessionId).map(r => ({...r, selection: JSON.parse(r.selectionJson)}));
  }

  for (const spec of specs) {
    for (const turnSpec of spec.turns ?? []) {
      appendCompletedTurn(spec.key, {...turnSpec, emit: false});
    }
  }

  const handles = [];
  t.after(async () => {
    for (const h of handles) await h.close().catch(() => {});
    runtimeAbort.abort();
    await sync.close().catch(() => {});
    ledger.close();
    await rm(tempDir, {recursive: true, force: true, maxRetries: 20, retryDelay: 100});
  });

  function attach(run = reviewTask) {
    const handle = attachReview(ctx, ports, run);
    handles.push(handle);
    return handle;
  }

  return {
    ctx,
    bus,
    ports,
    ledger,
    clock,
    config,
    workspaceMeta,
    claims,
    modelResolveCalls,
    llmCalls,
    pushEvent,
    appendCompletedTurn,
    setStatus,
    listTasks,
    attach,
  };
}

test('interrupt-11-through-15: interrupted turns are never reclaimed after reopen while 16-20 proceed', async t => {
  const f = await loopCase(t, {script: 'interrupt-11-15'});
  await f.runToInterrupt();
  await f.reopen();
  assert.equal(f.stateFor(13), 'interrupted');
  assert.deepEqual((await f.nextBatch()).map(x => x.turn), [16, 17, 18, 19, 20]);
  assert.equal(f.autoClaimsFor(13), 1);
  assert.equal(f.writesFor(13), 0);
});

test('selectTurns excludes open, non-completed, non-user, inherited, imported, and claimed turns while budgeting', () => {
  const {events, turnRefs} = buildTurnEvents([
    {turn: 1, user: 'Valid turn 1.'},
    {turn: 2, user: 'Aborted turn 2.', reason: {kind: 'aborted', reason: {kind: 'user'}}},
    {turn: 3, user: false, assistant: 'No direct user message.'},
    {turn: 4, user: 'Review-self message.', userSource: {kind: 'review'}},
    {turn: 5, user: 'Valid turn 5.'},
    {turn: 7, user: 'Valid turn 7.'},
    {turn: 8, user: 'Open turn 8.', end: false},
  ]);
  const refByTurn = Object.fromEntries(turnRefs.map(r => [r.turn, r]));

  assert.deepEqual(selectTurns(events, {}, []).map(x => x.turn), [1, 5, 7]);
  assert.deepEqual(selectTurns(events, {}, [{selection: {turns: [refByTurn[1]]}, state: 'interrupted'}]).map(x => x.turn), [5, 7]);
  assert.deepEqual(selectTurns(events, {}, {items: [{selection: {turns: [refByTurn[1], refByTurn[5]]}, state: 'failed'}]}).map(x => x.turn), [7]);
  assert.deepEqual(selectTurns(events, {}, new Set([`${refByTurn[1].turn}:${refByTurn[1].startSeq}:${refByTurn[1].throughSeq}`])).map(x => x.turn), [5, 7]);

  // Error, max-tokens, and interrupted endings are excluded.
  const nonCompleted = buildTurnEvents([
    {turn: 1, user: 'Err turn.', reason: {kind: 'error', error: {code: 'BOOM', message: 'boom'}}},
    {turn: 2, user: 'Max tokens turn.', reason: {kind: 'max-tokens'}},
    {turn: 3, user: 'Interrupted turn.', reason: {kind: 'interrupted'}},
    {turn: 4, user: 'Completed turn.'},
  ]);
  assert.deepEqual(selectTurns(nonCompleted.events, {}, []).map(x => x.turn), [4]);

  // Inherited prefix excluded via session/end-seed {inherited: true} and inheritedEventCount.
  const seeded = buildTurnEvents([
    {turn: 1, user: 'Inherited turn 1.'},
    {raw: {type: 'session/end-seed', data: {inherited: true}}},
    {turn: 2, user: 'Fresh turn 2.'},
  ]);
  assert.deepEqual(selectTurns(seeded.events, {}, []).map(x => x.turn), [2]);
  assert.deepEqual(selectTurns(events, {inheritedEventCount: refByTurn[5].startSeq + 1}, []).map(x => x.turn), [7]);

  // Imported session markers return [].
  const imported = buildTurnEvents([
    {turn: 1, user: 'Exported turn.', assistantSource: {kind: 'model', provider: 'deepseek-chat-export', model: 'deepseek-chat-export'}},
  ]);
  assert.deepEqual(selectTurns(imported.events, {}, []), []);
  const importedSeed = buildTurnEvents([
    {raw: {type: 'session/end-seed', data: {imported: true}}},
    {turn: 1, user: 'After import marker.'},
  ]);
  assert.deepEqual(selectTurns(importedSeed.events, {}, []), []);
  const importedEventMarker = buildTurnEvents([
    {raw: {type: 'session/import', data: {}}},
    {turn: 1, user: 'Inside imported session.'},
  ]);
  assert.deepEqual(selectTurns(importedEventMarker.events, {}, []), []);

  // 21 turns capped at 20.
  const twentyOne = buildTurnEvents(Array.from({length: 21}, (_, i) => ({turn: i + 1, user: `Turn ${i + 1} short.`})));
  assert.equal(selectTurns(twentyOne.events, {}, []).length, 20);
  assert.equal(selectTurns(twentyOne.events, {}, [])[19].turn, 20);

  // Oversized first turn is isolated alone so callers can fail it explicitly without stalling turn 2.
  const oversized = buildTurnEvents([
    {turn: 1, user: 'X'.repeat(1600), assistant: 'big'},
    {turn: 2, user: 'Small turn 2.', assistant: 'ok'},
  ]);
  assert.deepEqual(selectTurns(oversized.events, {review: {maxContextChars: 1000}}, []).map(x => x.turn), [1]);

  // dialogTokens budget slices whole turns before exceeding limit.
  const tokenBudgeted = buildTurnEvents([
    {turn: 1, user: 'A'.repeat(240), assistant: 'ok'},
    {turn: 2, user: 'B'.repeat(240), assistant: 'ok'},
  ]);
  assert.deepEqual(selectTurns(tokenBudgeted.events, {review: {dialogTokens: 150, maxContextChars: 24_000}}, []).map(x => x.turn), [1]);
});

test('scheduler ignores side sessions whose persisted parent is incognito',async t=>{
  const f=await makeSchedulingCase(t);
  const child=f.workspaceMeta.w1.agent;
  child.session.header={...child.session.header,origin:'side',parentSession:'offline-parent'};
  const stat=f.ctx.sessionPersistence.stat.bind(f.ctx.sessionPersistence);
  let checks=0;
  f.ctx.sessionPersistence.stat=async(id,...args)=>{
    if(id!=='offline-parent')return stat(id,...args);
    checks++;
    return {header:{id,agentPreset:'memory-portal-incognito'}};
  };
  f.attach();
  f.setStatus('w1','running');
  f.appendCompletedTurn('w1',{turn:1,user:'Please remember to run offline tests.',assistant:'Got it.'});
  f.setStatus('w1','idle');
  await f.clock.advance(120000);
  assert.ok(checks>0);
  assert.equal(f.claims.length,0);
  assert.equal(f.modelResolveCalls.length,0);
});

test('incognito does not schedule even explicit remember requests',async t=>{
  const f=await makeSchedulingCase(t);
  f.workspaceMeta.w1.agent.session.header.agentPreset='memory-portal-incognito';
  f.attach();
  f.setStatus('w1','running');
  f.appendCompletedTurn('w1',{turn:1,user:'Please remember to run offline tests.',assistant:'Got it.'});
  f.setStatus('w1','idle');
  await f.clock.advance(120000);
  assert.equal(f.claims.length,0);
  assert.equal(f.modelResolveCalls.length,0);
});

test('exact idleMs 29999/30000 and minIntervalMs 59999/60000 boundaries', async t => {
  const f = await makeSchedulingCase(t);
  f.attach();

  // Explicit request triggers fast path: idleMs = 30000 exactly.
  f.setStatus('w1', 'running');
  f.appendCompletedTurn('w1', {turn: 1, user: 'Please remember to run offline tests.', assistant: 'Got it.'});
  f.setStatus('w1', 'idle');

  await f.clock.advance(29_999);
  assert.equal(f.claims.length, 0);
  assert.equal(f.modelResolveCalls.length, 0);

  await f.clock.advance(1);
  assert.equal(f.claims.length, 1);
  assert.deepEqual(f.claims[0].selection.turns.map(x => x.turn), [1]);

  // Immediately complete turn 2 and enter idle: minIntervalMs = 60000 governs.
  f.setStatus('w1', 'running');
  f.appendCompletedTurn('w1', {turn: 2, user: 'Please remember deterministic clocks.', assistant: 'Got it.'});
  f.setStatus('w1', 'idle');

  await f.clock.advance(59_999);
  assert.equal(f.claims.length, 1);

  await f.clock.advance(1);
  assert.equal(f.claims.length, 2);
  assert.deepEqual(f.claims[1].selection.turns.map(x => x.turn), [2]);
});

test('exact fallbackMs 179999/180000 boundary for low-activity turn', async t => {
  const f = await makeSchedulingCase(t);
  f.attach();

  f.setStatus('w1', 'running');
  f.appendCompletedTurn('w1', {turn: 1, user: 'ok', assistant: 'done'});
  f.setStatus('w1', 'idle');

  await f.clock.advance(30_000);
  assert.equal(f.claims.length, 0);

  await f.clock.advance(149_999); // total 179,999 ms
  assert.equal(f.claims.length, 0);
  assert.equal(f.modelResolveCalls.length, 0);

  await f.clock.advance(1); // total 180,000 ms
  assert.equal(f.claims.length, 1);
  assert.deepEqual(f.claims[0].selection.turns.map(x => x.turn), [1]);
});

test('timer cancellation during idle wait does not lose turns or record interrupted task', async t => {
  const f = await makeSchedulingCase(t);
  f.attach();

  f.setStatus('w1', 'running');
  f.appendCompletedTurn('w1', {turn: 1, user: 'Please remember turn 1 rule.', assistant: 'Noted.'});
  f.setStatus('w1', 'idle');

  await f.clock.advance(20_000);
  assert.equal(f.claims.length, 0);

  // Foreground starts before idle timer fires -> timer cancelled, nothing claimed!
  f.setStatus('w1', 'running');
  await f.clock.advance(20_000);
  assert.equal(f.claims.length, 0);
  assert.equal(f.listTasks('w1').length, 0);

  f.appendCompletedTurn('w1', {turn: 2, user: 'Please remember turn 2 rule.', assistant: 'Noted.'});
  f.setStatus('w1', 'idle');

  await f.clock.advance(29_999);
  assert.equal(f.claims.length, 0);
  await f.clock.advance(1);
  assert.equal(f.claims.length, 1);
  assert.deepEqual(f.claims[0].selection.turns.map(x => x.turn), [1, 2]);
  assert.equal(f.listTasks('w1').filter(x => x.state === 'interrupted').length, 0);
});

test('crash-orphaned expired running task settles interrupted on attach and never reclaims old turns', async t => {
  const f = await makeSchedulingCase(t, {
    workspaces: [{
      key: 'w1',
      sessionId: 's1',
      turns: [
        {turn: 1, user: 'Please remember old rule.', assistant: 'ok'},
        {turn: 2, user: 'Please remember new rule.', assistant: 'ok'},
      ],
    }],
  });

  // Seed an orphan running task for turn 1 that expired before restart.
  await f.ports.history.inspect(f.workspaceMeta.w1.workspaceId, 's1');
  const sel1 = {
    workspaceId: f.workspaceMeta.w1.workspaceId,
    sessionId: 's1',
    trigger: 'auto',
    turns: [{turn: 1, startSeq: 0, throughSeq: 3}],
    redo: false,
  };
  const g1 = f.ports.authorize({purpose: 'auto', agent: f.workspaceMeta.w1.agent, selection: sel1, signal: new AbortController().signal});
  const orphan = f.ports.tasks.claim(g1, sel1);
  assert.equal(orphan.state, 'running');

  // Jump past deadlineAt (600s) to simulate process crash + restart.
  await f.clock.advance(600_000);
  f.claims.length = 0;
  f.attach();

  const tasksAfterAttach = f.listTasks('w1');
  const expiredTask = tasksAfterAttach.find(x => x.taskId === orphan.taskId);
  assert.equal(expiredTask.state, 'interrupted');
  assert.equal(expiredTask.reason, 'timeout');

  await f.clock.advance(60_000);
  assert.equal(f.claims.length, 1);
  assert.deepEqual(f.claims[0].selection.turns.map(x => x.turn), [2]);
});

test('duplicate events and listener-before-enumeration prevent double claims and missed agents', async t => {
  const callLog = [];
  const f = await makeSchedulingCase(t, {
    callLog,
    workspaces: [{
      key: 'w1',
      sessionId: 's1',
      turns: [{turn: 1, user: 'Please remember idempotent events.', assistant: 'ok'}],
    }],
  });
  const handle = f.attach();
  const listIdx = callLog.indexOf('agents.list');
  assert.ok(listIdx > 0, 'listeners must be registered before ctx.agents.list()');
  assert.ok(callLog.slice(0, listIdx).includes('on:agent/created'));
  assert.ok(callLog.slice(0, listIdx).includes('on:agent/status'));
  assert.ok(callLog.slice(0, listIdx).includes('on:session/event'));

  // Duplicate agent/created + duplicate status/idle + replayed turn/end.
  f.bus.emit('agent/created', {agent: f.workspaceMeta.w1.agent, source: 'startup'});
  f.bus.emit('agent/status', {agent: f.workspaceMeta.w1.agent, status: 'idle'});
  f.bus.emit('agent/status', {agent: f.workspaceMeta.w1.agent, status: 'idle'});
  const lastEv = f.workspaceMeta.w1.rec.events.at(-1);
  f.bus.emit('session/event', f.workspaceMeta.w1.session, lastEv);

  await f.clock.advance(30_000);
  assert.equal(f.claims.length, 1);
  assert.deepEqual(f.claims[0].selection.turns.map(x => x.turn), [1]);

  // Idempotent close detaches all listeners.
  await handle.close();
  await handle.close();
  assert.equal(f.bus.listenerCount(), 0);
});

test('21 completed turns auto-slice into batch of 20 then batch of 1', async t => {
  const turns = Array.from({length: 21}, (_, i) => ({
    turn: i + 1,
    user: `Please remember rule ${i + 1}.`,
    assistant: `Stored ${i + 1}.`,
  }));
  const f = await makeSchedulingCase(t, {workspaces: [{key: 'w1', sessionId: 's1', turns}]});
  f.attach();

  await f.clock.advance(30_000);
  assert.equal(f.claims.length, 1);
  assert.equal(f.claims[0].selection.turns.length, 20);
  assert.deepEqual(f.claims[0].selection.turns.map(x => x.turn), Array.from({length: 20}, (_, i) => i + 1));

  await f.clock.advance(59_999);
  assert.equal(f.claims.length, 1);

  await f.clock.advance(1);
  assert.equal(f.claims.length, 2);
  assert.deepEqual(f.claims[1].selection.turns.map(x => x.turn), [21]);
});

test('two workspaces isolate foreground interrupts, cancelSession, and autoDistill policy', async t => {
  const gate = deferred();
  const started = deferred();
  const f = await makeSchedulingCase(t, {
    workspaces: [
      {key: 'w1', sessionId: 's1', autoDistill: true, turns: [{turn: 1, user: 'Please remember w1 rule.', assistant: 'ok'}]},
      {key: 'w2', sessionId: 's2', autoDistill: true, turns: [{turn: 1, user: 'Please remember w2 rule.', assistant: 'ok'}]},
    ],
  });

  f.attach(async (ctx, ports, g, task) => {
    if (task.sessionId === 's1') {
      started.resolve();
      await new Promise(resolve => {
        const onAbort = () => resolve();
        g.signal.addEventListener('abort', onAbort, {once: true});
        gate.promise.finally(() => g.signal.removeEventListener('abort', onAbort));
      });
      ports.tasks.finish(g, task, 'interrupted', 'request_aborted', {
        modelCalls: 0, toolCalls: 0, inputTokens: null, outputTokens: null, elapsedMs: 0, reviewedWrites: 0, added: 0, observed: 0, feedbacks: 0, relations: 0,
      });
      return {...task, state: 'interrupted'};
    }
    return reviewTask(ctx, ports, g, task);
  });

  await f.clock.advance(30_000);
  await started.promise;

  // Interrupt only w1 via foreground activity; w2 must succeed normally!
  f.setStatus('w1', 'running');
  gate.resolve();
  await f.clock.advance(10);

  assert.equal(f.listTasks('w1')[0].state, 'interrupted');
  assert.equal(f.listTasks('w2')[0].state, 'succeeded');

  // Turn off autoDistill only for w1 -> w2 still schedules turn 2.
  f.config.workspaces[f.workspaceMeta.w1.workspaceId].autoDistill = false;
  f.appendCompletedTurn('w1', {turn: 2, user: 'Please remember w1 blocked.', assistant: 'ok'});
  f.setStatus('w1', 'idle');
  f.setStatus('w2', 'running');
  f.appendCompletedTurn('w2', {turn: 2, user: 'Please remember w2 allowed.', assistant: 'ok'});
  f.setStatus('w2', 'idle');

  await f.clock.advance(60_000);
  assert.equal(f.listTasks('w1').length, 1);
  assert.equal(f.listTasks('w2').length, 2);
  assert.equal(f.listTasks('w2')[1].state, 'succeeded');
});

test('policy switches suppress automatic scheduling with zero claims and zero model calls', async t => {
  const cases = [
    {name: 'review.enabled=false', patch: f => { f.config.review.enabled = false; }},
    {name: 'writeEnabled=false', patch: f => { f.config.writeEnabled = false; }},
    {name: 'confirmWrites=true', patch: f => { f.config.confirmWrites = true; }},
    {name: 'enabled=false', patch: f => { f.config.enabled = false; }},
    {name: 'autoDistill=false', patch: f => { f.config.workspaces[f.workspaceMeta.w1.workspaceId].autoDistill = false; }},
    {name: 'excludedWorkspaces', patch: f => { f.config.excludedWorkspaces = [f.workspaceMeta.w1.workspaceId]; }},
  ];

  for (const item of cases) {
    const f = await makeSchedulingCase(t, {
      workspaces: [{key: 'w1', sessionId: 's1', turns: [{turn: 1, user: 'Please remember policy gate.', assistant: 'ok'}]}],
    });
    item.patch(f);
    f.attach();
    await f.clock.advance(300_000);
    assert.equal(f.claims.length, 0, `${item.name}: expected 0 claims`);
    assert.equal(f.modelResolveCalls.length, 0, `${item.name}: expected 0 model resolves`);
    assert.equal(f.llmCalls.length, 0, `${item.name}: expected 0 LLM calls`);
  }
});

test('memory tool calls do not trigger fast-path review or self-trigger loops', async t => {
  const f = await makeSchedulingCase(t, {
    workspaces: [{
      key: 'w1',
      sessionId: 's1',
      turns: [
        {
          turn: 1,
          user: 'hi',
          assistant: 'ok',
          tools: [
            {name: 'memory_portal_search', arguments: {query: 'a'}, result: 'r1'},
            {name: 'memory_portal_write', arguments: {action: 'add'}, result: 'r2'},
            {name: 'mnemon_search', arguments: {query: 'b'}, result: 'r3'},
            {name: 'mnemon_write', arguments: {text: 'c'}, result: 'r4'},
            {name: 'memory_portal_recall', arguments: {q: 'd'}, result: 'r5'},
          ],
        },
        {
          turn: 2,
          user: 'yo',
          assistant: 'ok',
          tools: [{name: 'memory_portal_search', arguments: {query: 'e'}, result: 'r6'}],
        },
      ],
    }],
  });
  f.attach();

  // Must NOT trigger at fast-path 30s because only memory tools ran.
  await f.clock.advance(30_000);
  assert.equal(f.claims.length, 0);

  // Stray idle memory tool events must NOT arm or trigger fast-path either.
  f.bus.emit('session/event', f.workspaceMeta.w1.session, {
    seq: 999,
    time: f.clock.now(),
    type: 'tool/result',
    data: {
      turn: 2,
      step: 2,
      ok: true,
      message: {role: 'tool', toolCallId: 'stray-1', source: {kind: 'tool', callId: 'stray-1'}, content: [{type: 'text', text: 'remember everything'}]},
    },
  });
  await f.clock.advance(149_999); // total 179,999 ms
  assert.equal(f.claims.length, 0);

  // Fallback path fires at 180,000 ms for the real completed user turns.
  await f.clock.advance(1);
  assert.equal(f.claims.length, 1);

  // No further self-trigger after review completes.
  await f.clock.advance(300_000);
  assert.equal(f.claims.length, 1);
});

test('oversized single turn fails explicitly with too_large without blocking subsequent turn', async t => {
  const f = await makeSchedulingCase(t, {
    config: {review: {maxContextChars: 1000}},
    workspaces: [{
      key: 'w1',
      sessionId: 's1',
      turns: [
        {turn: 1, user: `Please remember ${'A'.repeat(1500)}`, assistant: 'big'},
        {turn: 2, user: 'Please remember small follow-up rule.', assistant: 'ok'},
      ],
    }],
  });
  f.attach();

  await f.clock.advance(30_000);
  const firstTasks = f.listTasks('w1');
  assert.equal(firstTasks.length, 1);
  assert.deepEqual(firstTasks[0].selection.turns.map(x => x.turn), [1]);
  assert.equal(firstTasks[0].state, 'failed');
  assert.equal(firstTasks[0].reason, 'too_large');

  await f.clock.advance(60_000);
  const allTasks = f.listTasks('w1');
  assert.equal(allTasks.length, 2);
  assert.deepEqual(allTasks[1].selection.turns.map(x => x.turn), [2]);
  assert.equal(allTasks[1].state, 'succeeded');
});

test('cancelSession aborts only the targeted session while leaving another workspace intact', async t => {
  const started = deferred();
  const f = await makeSchedulingCase(t, {
    workspaces: [
      {key: 'w1', sessionId: 's1', turns: [{turn: 1, user: 'Please remember w1.', assistant: 'ok'}]},
      {key: 'w2', sessionId: 's2', turns: [{turn: 1, user: 'Please remember w2.', assistant: 'ok'}]},
    ],
  });
  const handle = f.attach(async (ctx, ports, g, task) => {
    if (task.sessionId === 's1') {
      started.resolve();
      await new Promise(resolve => {
        g.signal.addEventListener('abort', resolve, {once: true});
      });
      ports.tasks.finish(g, task, 'interrupted', 'request_aborted', {
        modelCalls: 0, toolCalls: 0, inputTokens: null, outputTokens: null, elapsedMs: 0, reviewedWrites: 0, added: 0, observed: 0, feedbacks: 0, relations: 0,
      });
      return {...task, state: 'interrupted'};
    }
    return reviewTask(ctx, ports, g, task);
  });

  await f.clock.advance(30_000);
  await started.promise;
  handle.cancelSession(f.workspaceMeta.w1.workspaceId, 's1');
  await f.clock.advance(10);

  assert.equal(f.listTasks('w1')[0].state, 'interrupted');
  assert.equal(f.listTasks('w2')[0].state, 'succeeded');
});

test('inbox insertion cancels pending timer without losing turns and close waits for interrupted task settlement', async t => {
  const started = deferred();
  const f = await makeSchedulingCase(t, {
    workspaces: [{
      key: 'w1',
      sessionId: 's1',
      turns: [{turn: 1, user: 'Please remember inbox cancel.', assistant: 'ok'}],
    }],
  });
  const handle = f.attach(async (_ctx, ports, g, task) => {
    started.resolve();
    await new Promise(resolve => {
      g.signal.addEventListener('abort', resolve, {once: true});
    });
    await new Promise(resolve => setImmediate(resolve));
    ports.tasks.finish(g, task, 'interrupted', 'request_aborted', {
      modelCalls: 0, toolCalls: 0, inputTokens: null, outputTokens: null, elapsedMs: 0, reviewedWrites: 0, added: 0, observed: 0, feedbacks: 0, relations: 0,
    });
    return {...task, state: 'interrupted'};
  });

  // Insert inbox item before idle timer expires -> cancels wait without claiming.
  await f.clock.advance(20_000);
  f.workspaceMeta.w1.agent.inbox.nextTurn.push({id: 'm1', role: 'user', source: {kind: 'user'}, content: [{type: 'text', text: 'new prompt'}]});
  f.bus.emit('agent/inbox/inserted', {agent: f.workspaceMeta.w1.agent, message: f.workspaceMeta.w1.agent.inbox.nextTurn[0]});
  await f.clock.advance(20_000);
  assert.equal(f.claims.length, 0);
  assert.equal(f.listTasks('w1').length, 0);

  // Discard inbox item -> re-arms idle timer without losing turn 1.
  f.workspaceMeta.w1.agent.inbox.nextTurn.length = 0;
  f.bus.emit('agent/inbox/discarded', {agent: f.workspaceMeta.w1.agent, message: {id: 'm1'}});
  await f.clock.advance(30_000);
  await started.promise;
  assert.equal(f.listTasks('w1')[0].state, 'running');

  // close() aborts in-flight run and awaits settlement before resolving.
  await handle.close();
  assert.equal(f.listTasks('w1')[0].state, 'interrupted');
});

test('fallbackMs stays anchored to earliest unclaimed completed turn across later low-activity turns', async t => {
  const f = await makeSchedulingCase(t);
  f.attach();

  f.setStatus('w1', 'running');
  f.appendCompletedTurn('w1', {turn: 1, user: 'ok', assistant: 'done'});
  f.setStatus('w1', 'idle');

  await f.clock.advance(100_000);
  f.setStatus('w1', 'running');
  f.appendCompletedTurn('w1', {turn: 2, user: 'k', assistant: 'y'});
  f.setStatus('w1', 'idle');

  // At T=179,999 still 0 claims; at T=180,000 both turns trigger together.
  await f.clock.advance(79_999);
  assert.equal(f.claims.length, 0);
  await f.clock.advance(1);
  assert.equal(f.claims.length, 1);
  assert.deepEqual(f.claims[0].selection.turns.map(x => x.turn), [1, 2]);
});

test('session/event turn/start interrupts an in-flight review task and never reclaims those turns', async t => {
  const started = deferred();
  const f = await makeSchedulingCase(t, {
    workspaces: [{
      key: 'w1',
      sessionId: 's1',
      turns: [{turn: 1, user: 'Please remember turn-start abort.', assistant: 'ok'}],
    }],
  });
  f.attach(async (ctx, ports, g, task) => {
    if (task.selection.turns.some(x => x.turn === 1)) {
      started.resolve();
      await new Promise(resolve => {
        g.signal.addEventListener('abort', resolve, {once: true});
      });
      ports.tasks.finish(g, task, 'interrupted', 'request_aborted', {
        modelCalls: 0, toolCalls: 0, inputTokens: null, outputTokens: null, elapsedMs: 0, reviewedWrites: 0, added: 0, observed: 0, feedbacks: 0, relations: 0,
      });
      return {...task, state: 'interrupted'};
    }
    return reviewTask(ctx, ports, g, task);
  });

  await f.clock.advance(30_000);
  await started.promise;

  // Emit turn/start directly (even before agent/status flips) to interrupt immediately.
  f.pushEvent('w1', 'turn/start', {turn: 2});
  await f.clock.advance(10);
  assert.equal(f.listTasks('w1')[0].state, 'interrupted');

  // Complete turn 2; next idle selects ONLY turn 2, never turn 1.
  f.pushEvent('w1', 'user/message', {id: 'u-2', role: 'user', source: {kind: 'user'}, content: [{type: 'text', text: 'Please remember turn 2.'}]}, {surfaceOp: 'append'});
  f.pushEvent('w1', 'assistant/message', {turn: 2, step: 1, message: {id: 'a-2', role: 'assistant', source: {kind: 'model', provider: 'mock', model: 'mock'}, content: [{type: 'text', text: 'ok'}]}}, {surfaceOp: 'append'});
  f.pushEvent('w1', 'turn/end', {turn: 2, reason: {kind: 'completed'}});
  f.setStatus('w1', 'idle');

  await f.clock.advance(60_000);
  assert.equal(f.listTasks('w1').length, 2);
  assert.deepEqual(f.listTasks('w1')[1].selection.turns.map(x => x.turn), [2]);
  assert.equal(f.listTasks('w1')[1].state, 'succeeded');
});

test('automatic selection ignores earlier assistant costs even when the last step has no message', () => {
  const {events} = buildTurnEvents([1, 2].map(turn => ({turn, user: 'remember this', assistant: 'draft'.repeat(2000)})));
  const raw = events.flatMap(event => {
    if (event.type !== 'assistant/message') return [event];
    const {turn, message} = event.data;
    return [event, {type: 'step/start', data: {turn, step: 2}},
      ...(turn === 2 ? [{...event, data: {turn, step: 2, message: {...message, content: [{type: 'text', text: 'final'}]}}}] : []),
      {type: 'step/end', data: {turn, step: 2}}];
  }).map((event, seq) => ({...event, seq}));
  assert.deepEqual(selectTurns(raw, {review: {maxContextChars: 1400}}, []).map(t => t.turn), [1, 2]);
});

test('automatic selection budgets tool indexes rather than large arguments and results', () => {
  const {events} = buildTurnEvents([1, 2].map(turn => ({turn, user: 'remember this', assistant: 'ok',
    tools: [{name: 'read', arguments: {file: 'a'.repeat(3000)}, result: 'r'.repeat(4000)}]})));
  assert.deepEqual(selectTurns(events, {review: {maxContextChars: 2400}}, []).map(t => t.turn), [1, 2]);
});

test('selectTurns accounts for EventView metadata, tool index, and envelope reserve', () => {
  const toolTurns = buildTurnEvents([
    {turn: 1, user: 'Please remember tool 1.', tools: [{name: 'read_file', arguments: {p: 'a.txt'}, result: 'R'.repeat(200)}], assistant: 'ok'},
    {turn: 2, user: 'Please remember tool 2.', tools: [{name: 'read_file', arguments: {p: 'b.txt'}, result: 'S'.repeat(200)}], assistant: 'ok'},
    {turn: 3, user: 'Please remember tool 3.', tools: [{name: 'read_file', arguments: {p: 'c.txt'}, result: 'T'.repeat(200)}], assistant: 'ok'},
  ]);
  const select = maxContextChars => selectTurns(toolTurns.events, {review: {maxContextChars}}, []).map(t => t.turn);
  assert.deepEqual(select(1350), [1, 2, 3]);
  assert.deepEqual(select(1000), [1, 2]);
});

test('pre-claim budget slices turns with tool calls and foreground writes so reviewTask succeeds without too_large', async t => {
  // End-to-end scheduler test: 3 turns with tool calls + foreground writes sized (~2.5k chars each)
  // so claiming all 3 together blows up buildInput with too_large, while accurate pre-claim slicing
  // fits each turn safely inside maxContextChars=3200 and succeeds.
  const f = await makeSchedulingCase(t, {config: {review: {maxContextChars: 3200}}});
  const ws = f.workspaceMeta.w1;

  for (let turn = 1; turn <= 3; turn += 1) {
    const startEv = f.pushEvent('w1', 'turn/start', {turn}, {emit: false});
    ws.rec.openTurnStartSeq = startEv.seq;
    ws.agent.status = 'running';
    const userText = `Please remember foreground write rule ${turn}.`;
    f.pushEvent('w1', 'user/message', {
      id: `u-fg-${turn}`,
      role: 'user',
      source: {kind: 'user'},
      content: [{type: 'text', text: userText}],
    }, {surfaceOp: 'append', emit: false});
    const callId = `call-fg-tool-${turn}`;
    f.pushEvent('w1', 'tool/call', {
      turn, step: 1, callId, name: 'read_file', arguments: JSON.stringify({path: `file-${turn}.mjs`}),
    }, {emit: false});
    f.pushEvent('w1', 'tool/result', {
      turn,
      step: 1,
      ok: true,
      message: {role: 'tool', toolCallId: callId, source: {kind: 'tool', callId}, content: [{type: 'text', text: 'V'.repeat(180)}]},
    }, {surfaceOp: 'append', emit: false});

    const prevInitiator = f.ctx.agents.currentInitiator;
    f.ctx.agents.currentInitiator = () => ws.agent;
    const front = f.ports.authorize({purpose: 'foreground', exec: {agent: ws.agent, signal: new AbortController().signal}});
    const key = {kind: 'foreground', sessionId: ws.sessionId, startSeq: startEv.seq, rootCallId: `root-${turn}`, callId: `commit-${turn}`};
    f.ports.noteAttempt(front, key, 'add');
    await f.ports.commitLearning(front, {
      key,
      report: {
        operations: [{
          action: 'add',
          shareScope: 'personal',
          kind: 'fact',
          title: `Rule title ${turn}`,
          content: `Foreground content ${turn} ${'C'.repeat(120)}`,
          applicability: 'When running unit tests.',
          sourceType: 'user_assertion',
          evidence: [{kind: 'user', quote: userText}],
        }],
        summary: `Commit ${turn}`,
      },
      settle: null,
    });
    f.ctx.agents.currentInitiator = prevInitiator;

    f.pushEvent('w1', 'assistant/message', {
      turn, step: 1, message: {id: `a-fg-${turn}`, role: 'assistant', source: {kind: 'model', provider: 'mock', model: 'mock'}, content: [{type: 'text', text: 'done'}]},
    }, {surfaceOp: 'append', emit: false});
    f.pushEvent('w1', 'turn/end', {turn, reason: {kind: 'completed'}}, {emit: false});
    ws.rec.openTurnStartSeq = null;
    ws.agent.status = 'idle';
  }

  f.attach();
  await f.clock.advance(30_000);
  await f.clock.advance(60_000);
  await f.clock.advance(60_000);

  const tasks = f.listTasks('w1');
  assert.ok(tasks.length >= 2, `expected multi-batch slicing, got ${tasks.length} task(s): ${JSON.stringify(tasks.map(x => ({turns: x.selection.turns.map(y => y.turn), state: x.state, reason: x.reason})))}`);
  for (const task of tasks) {
    assert.equal(task.state, 'succeeded', `expected succeeded, got ${task.state}:${task.reason}`);
  }
  const reviewedTurns = tasks.flatMap(task => task.selection.turns.map(x => x.turn));
  assert.deepEqual(reviewedTurns, [1, 2, 3]);
});

test('concurrent runCheck re-entrancy cannot orphan state.checking past cancelSession or close', async t => {
  const inspectStarted = deferred();
  const inspectGate = deferred();
  let inspectCalls = 0;

  const f = await makeSchedulingCase(t, {
    workspaces: [{
      key: 'w1',
      sessionId: 's1',
      turns: [{turn: 1, user: 'Please remember single-flight check.', assistant: 'ok'}],
    }],
  });

  const origInspect = f.ports.history.inspect;
  const wrappedPorts = Object.freeze({
    ...f.ports,
    history: Object.freeze({
      ...f.ports.history,
      async inspect(workspaceId, sessionId, options) {
        inspectCalls += 1;
        if (inspectCalls === 1) {
          inspectStarted.resolve();
          await inspectGate.promise;
        }
        return origInspect(workspaceId, sessionId, options);
      },
    }),
  });

  const handle = attachReview(f.ctx, wrappedPorts, reviewTask);
  t.after(() => handle.close());

  await f.clock.advance(30_000);
  await inspectStarted.promise;

  // Trigger multiple re-entrant scheduling paths while inspect #1 is still in flight.
  f.bus.emit('domain/changed', {domain: 'workspace'});
  f.bus.emit('agent/inbox/discarded', {agent: f.workspaceMeta.w1.agent, message: {id: 'x'}});
  f.bus.emit('agent/status', {agent: f.workspaceMeta.w1.agent, status: 'idle'});
  await f.clock.advance(30_000);

  assert.equal(inspectCalls, 1, 'concurrent runCheck must not launch a second overlapping inspect');

  // Cancel while agent remains idle; delayed inspect resolving must NOT authorize or claim.
  handle.cancelSession(f.workspaceMeta.w1.workspaceId, 's1');
  inspectGate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(f.claims.length, 0);
  assert.equal(f.listTasks('w1').length, 0);
  assert.equal(f.modelResolveCalls.length, 0);
});

test('RC2 unarchive resumes automatic review after the registry publishes its snapshot',async t=>{
  const f=await makeSchedulingCase(t,{workspaces:[{key:'w1',sessionId:'s1',turns:[{turn:1,user:'Remember this',assistant:'ok'}]}]});
  f.attach();
  f.bus.emit('workspace/session-stop',{sessionIds:['s1']});
  f.ctx.workspaceRegistry.archivedSessionIds.push('s1');
  await f.clock.advance(30_100);
  assert.equal(f.claims.length,0);
  f.bus.emit('domain/changed',{domain:'workspace'});
  f.ctx.workspaceRegistry.archivedSessionIds.pop();
  await new Promise(resolve=>setImmediate(resolve));
  await f.clock.advance(30_100);
  assert.equal(f.listTasks('w1')[0]?.state,'succeeded');
});

test('RC2 batch stop and membership changes remove stale review timers',async t=>{
  const f=await makeSchedulingCase(t,{workspaces:['w1','w2','w3'].map((key,i)=>({key,sessionId:`s${i+1}`,turns:[{turn:1,user:'Remember this',assistant:'ok'}]}))});
  const handle=f.attach();
  f.bus.emit('workspace/session-stop',{sessionIds:['s1','s2']});
  await f.clock.advance(30_100);
  assert.equal(f.listTasks('w1').length,0);
  assert.equal(f.listTasks('w2').length,0);
  assert.equal(f.listTasks('w3').length,1);
  const rows=f.ctx.workspaceRegistry.list();
  f.bus.emit('domain/changed',{domain:'workspace'});
  rows[2].sessionIds=[];rows[1].sessionIds.push('s3');
  await new Promise(resolve=>setImmediate(resolve));
  f.bus.emit('agent/disposed',{agent:f.workspaceMeta.w3.agent});
  assert.equal(handle.scheduler.cancelSession(rows[2].id,'s3'),false);
});
