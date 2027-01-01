import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {MemoryError} from '../../src/domain.mjs';
import {buildInput} from '../../src/review-agent/context.mjs';
import {reviewTask} from '../../src/review-agent/loop.mjs';
import {mountClient, all, text} from '../client-fixture.mjs';
import {makeRig} from './learning-rig.mjs';

const CALL_CONFIG_KEYS = ['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens', 'stop'];

function buildCallChunks({text, calls = [], usage, finish, replayState}) {
  const chunks = [];
  let index = 0;
  if (text !== undefined) {
    chunks.push({type: 'block-start', index, blockType: 'text'});
    chunks.push({type: 'text-delta', index, text});
    chunks.push({type: 'block-end', index, block: {type: 'text', text}});
    index += 1;
  }
  for (const call of calls) {
    const args = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {});
    chunks.push({type: 'block-start', index, blockType: 'tool-call'});
    chunks.push({type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: args});
    chunks.push({type: 'block-end', index, block: {type: 'tool-call', id: call.id, name: call.name, arguments: args}});
    index += 1;
  }
  if (usage !== undefined && usage !== null) {
    chunks.push({type: 'usage', usage});
  }
  const finishKind = finish ?? (calls.length > 0 ? 'tool-calls' : 'stop');
  chunks.push({
    type: 'finish',
    reason: typeof finishKind === 'string' ? {kind: finishKind} : finishKind,
    ...(replayState === undefined ? {} : {replayState}),
  });
  return chunks;
}

function expandNamedScript(name) {
  if (name === 'manual' || name === 'bulk') {
    return [{
      calls: [{
        id: 'submit-manual-empty',
        name: 'submit_review',
        arguments: {operations: [], summary: 'No durable cards needed.'},
      }],
      usage: {inputTokens: 15, outputTokens: 8},
    }];
  }
  if (name === '28-then-2-then-submit') {
    const script = [];
    let callSeq = 1;
    // Steps 1..6: 4 calls each (24 reads); steps 7..8: 2 calls each (28 reads total).
    for (let s = 1; s <= 8; s++) {
      const count = s <= 6 ? 4 : 2;
      const calls = [];
      for (let j = 1; j <= count; j++) {
        calls.push({
          id: `call-${callSeq++}`,
          name: 'search_memory',
          arguments: {query: `probe-${s}-${j}`, limit: 1},
        });
      }
      script.push({calls, usage: {inputTokens: 10, outputTokens: 5}});
    }
    // Step 9: requests 2 more reads (28 + 2 = 30 > 29), must be rejected as a whole batch.
    script.push({
      calls: [
        {id: `call-${callSeq++}`, name: 'search_memory', arguments: {query: 'probe-9-1', limit: 1}},
        {id: `call-${callSeq++}`, name: 'search_memory', arguments: {query: 'probe-9-2', limit: 1}},
      ],
      usage: {inputTokens: 10, outputTokens: 5},
    });
    // Step 10: submit-only final turn.
    script.push({
      calls: [{
        id: `call-${callSeq++}`,
        name: 'submit_review',
        arguments: {operations: [], summary: 'No durable memories after 28 reads.'},
      }],
      usage: {inputTokens: 10, outputTokens: 5},
    });
    return script;
  }
  throw new Error(`unknown loopCase script: ${name}`);
}

function createEventBus(ctx) {
  const listeners = new Map();
  ctx.on = (name, fn) => {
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
  };
  ctx.emit = (name, ...args) => {
    const list = listeners.get(name);
    if (!list) return;
    for (const fn of [...list]) {
      fn(...args);
    }
  };
  return {
    listenerCount(name) {
      return name ? (listeners.get(name)?.length ?? 0) : [...listeners.values()].reduce((sum, arr) => sum + arr.length, 0);
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

function installStreamDriver(rig, {script, route, hooks = {}}) {
  const stepSpecs = typeof script === 'string' ? expandNamedScript(script) : [...script];
  const defaultRoute = Object.freeze(route ?? {
    provider: 'portal-fixture',
    model: 'm-1',
    maxTokens: 1024,
    reasoningEffort: 'low',
  });
  const steps = [];
  const emittedByStep = [];
  const checkVisibleCalls = [];
  const finishCalls = [];
  const modelResolveCalls = [];
  let modelStarted = false;
  let commitEntered = false;
  let executedReads = 0;
  let commitCount = 0;
  let callAutoId = 1;

  const origRecall = rig.ports.recall;
  const origCheckVisible = rig.ports.checkVisible;
  const origCommitLearning = rig.ports.commitLearning;
  const origReadEvents = rig.ports.history.readEvents;
  const origFinish = rig.ports.tasks.finish;

  rig.ctx.llm = {
    async prepareCall(config, signal) {
      if (steps.length === 0) {
        modelStarted = true;
      }
      const stepIndex = steps.length;
      const spec = stepSpecs[stepIndex];
      if (!spec) {
        throw new Error(`loopCase script exhausted at step ${stepIndex + 1}`);
      }
      const resolvedConfig = Object.freeze(
        Object.fromEntries(
          CALL_CONFIG_KEYS.filter(k => config[k] !== undefined).map(k => [k, structuredClone(config[k])]),
        ),
      );
      let dispatched = false;
      const handle = {
        config: resolvedConfig,
        retryPolicy: Object.freeze({mode: 'normal', maxRetries: 0, retryableCodes: []}),
        adapterDefaults: Object.freeze({}),
        stream(options) {
          if (dispatched) throw new Error('INVALID_PREPARED_CALL: reused');
          dispatched = true;
          const record = {
            index: stepIndex,
            route: resolvedConfig,
            purpose: options.purpose,
            system: options.system,
            messages: structuredClone(options.messages),
            tools: options.tools ? structuredClone(options.tools) : [],
            signal: options.signal,
          };
          steps.push(record);
          return (async function* () {
            const resolved = typeof spec === 'function'
              ? await spec({stepIndex, options, messages: options.messages, tools: options.tools ?? [], signal: options.signal ?? signal, rig})
              : spec;
            if (resolved?.prepareError) throw resolved.prepareError;
            if (resolved?.streamError) throw resolved.streamError;
            const normalizedCalls = (resolved?.calls ?? []).map(call => ({
              ...call,
              id: call.id ?? `auto-call-${callAutoId++}`,
            }));
            emittedByStep.push(normalizedCalls.map(call => call.id));
            const chunkList = resolved?.chunks ?? buildCallChunks({
              text: resolved?.text,
              calls: normalizedCalls,
              usage: resolved?.usage,
              finish: resolved?.finish,
              replayState: resolved?.replayState,
            });
            for (let i = 0; i < chunkList.length; i++) {
              const item = typeof chunkList[i] === 'function' ? await chunkList[i]() : chunkList[i];
              yield item;
            }
          })();
        },
      };
      if (typeof spec === 'object' && spec?.prepareError) throw spec.prepareError;
      return Object.freeze(handle);
    },
  };

  const models = Object.freeze({
    async resolve(req = {}) {
      modelResolveCalls.push(req);
      if (hooks.onResolveModel) return hooks.onResolveModel(req, defaultRoute);
      return defaultRoute;
    },
    async resolveForCatalog() {
      return {provider: defaultRoute.provider, model: defaultRoute.model, source: 'fixed'};
    },
    async catalog() {
      return [{provider: defaultRoute.provider, model: defaultRoute.model, name: 'Fixture'}];
    },
  });

  const wrappedHistory = Object.freeze({
    ...rig.ports.history,
    async readEvents(g, range, opts) {
      if (modelStarted && !commitEntered) executedReads += 1;
      if (hooks.onReadEvents) return hooks.onReadEvents(() => origReadEvents(g, range, opts), g, range, opts);
      return origReadEvents(g, range, opts);
    },
  });

  const wrappedTasks = Object.freeze({
    ...rig.ports.tasks,
    finish(g, task, state, reason, stats) {
      finishCalls.push({taskId: task?.taskId, state, reason, stats: structuredClone(stats)});
      return origFinish(g, task, state, reason, stats);
    },
  });

  const wrappedPorts = Object.freeze({
    ...rig.ports,
    models,
    history: wrappedHistory,
    tasks: wrappedTasks,
    async recall(g, q) {
      if (modelStarted && !commitEntered) executedReads += 1;
      if (hooks.onRecall) return hooks.onRecall(() => origRecall(g, q), g, q);
      return origRecall(g, q);
    },
    async checkVisible(g, refs) {
      checkVisibleCalls.push(structuredClone(refs));
      if (hooks.onCheckVisible) return hooks.onCheckVisible(() => origCheckVisible(g, refs), g, refs);
      return origCheckVisible(g, refs);
    },
    async commitLearning(g, req) {
      if (req?.key?.kind === 'review') {
        commitEntered = true;
        if (hooks.beforeCommit) await hooks.beforeCommit(g, req);
        const result = await origCommitLearning(g, req);
        commitCount += 1;
        if (hooks.afterCommit) await hooks.afterCommit(g, req, result);
        return result;
      }
      return origCommitLearning(g, req);
    },
  });

  return {
    ports: wrappedPorts,
    steps,
    checkVisibleCalls,
    finishCalls,
    modelResolveCalls,
    get executedReads() { return executedReads; },
    get commitCount() { return commitCount; },
    get replyIds() {
      const last = steps.at(-1);
      if (!last) return [];
      return last.messages.filter(m => m.role === 'tool').map(m => m.toolCallId);
    },
    get callIdsInRequestOrder() {
      if (emittedByStep.length <= 1) return [];
      return emittedByStep.slice(0, -1).flat();
    },
    allCallIdsInRequestOrder() {
      return emittedByStep.flat();
    },
    resetCounters() {
      steps.length = 0;
      emittedByStep.length = 0;
      checkVisibleCalls.length = 0;
      finishCalls.length = 0;
      modelResolveCalls.length = 0;
      modelStarted = false;
      commitEntered = false;
      executedReads = 0;
      commitCount = 0;
    },
    error(code) { return new MemoryError(code); },
  };
}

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

function findTurnEventSlice(events, startSeq) {
  let startIndex = -1;
  for (let i = 0; i < events.length; i++) {
    if (events[i].seq === startSeq) {
      startIndex = i;
      break;
    }
  }
  if (startIndex < 0) throw new Error(`turn startSeq ${startSeq} not found`);
  let endIndex = events.length;
  for (let i = startIndex + 1; i < events.length; i++) {
    if (events[i].type === 'turn/end') {
      endIndex = i;
      break;
    }
  }
  return {startIndex, endIndex};
}

function patchTurnUserAndAssistant(events, startSeq, {user, assistant}) {
  const {startIndex, endIndex} = findTurnEventSlice(events, startSeq);
  for (let i = startIndex; i < endIndex; i++) {
    const ev = events[i];
    if (user !== undefined && ev.type === 'user/message') {
      ev.data.content = [{type: 'text', text: user}];
    }
    if (assistant !== undefined && ev.type === 'assistant/message') {
      ev.data.message.content = [{type: 'text', text: assistant}];
    }
  }
}

function patchTurnTool(events, startSeq, toolSpec) {
  const {startIndex, endIndex} = findTurnEventSlice(events, startSeq);
  let callId = null;
  for (let i = startIndex; i < endIndex; i++) {
    const ev = events[i];
    if (ev.type === 'tool/call' && callId === null) {
      callId = ev.data.callId;
      if (toolSpec.name !== undefined) ev.data.name = toolSpec.name;
      if (toolSpec.arguments !== undefined) {
        ev.data.arguments = typeof toolSpec.arguments === 'string'
          ? toolSpec.arguments
          : JSON.stringify(toolSpec.arguments);
      }
    } else if (ev.type === 'tool/result' && callId !== null && ev.data?.message?.toolCallId === callId) {
      if (toolSpec.ok !== undefined) ev.data.ok = toolSpec.ok;
      if (toolSpec.result !== undefined) {
        ev.data.message.content = [{type: 'text', text: toolSpec.result}];
      }
      return;
    }
  }
  throw new Error(`tool event pair not found in turn startSeq=${startSeq}`);
}

function getTurnUserText(events, startSeq) {
  const {startIndex, endIndex} = findTurnEventSlice(events, startSeq);
  for (let i = startIndex; i < endIndex; i++) {
    const ev = events[i];
    if (ev.type === 'user/message' && typeof ev.data?.content?.[0]?.text === 'string') {
      return ev.data.content[0].text;
    }
  }
  throw new Error(`user message not found in turn startSeq=${startSeq}`);
}

function resolveTurnEntries(rig, spec) {
  if (!spec) {
    return rig.turns.filter(row => row.turn === 20);
  }
  return spec.map(item => {
    if (typeof item === 'number') {
      const hit = rig.turns.find(row => row.turn === item);
      if (!hit) throw new Error(`completed turn ${item} not found`);
      return hit;
    }
    return item;
  });
}

function buildSyntheticSessionEvents({title, now, turns}) {
  const events = [];
  let seq = 0;
  const push = (type, data, extra = {}) => {
    events.push({seq: seq++, time: now + seq * 100, type, data, ...extra});
  };
  if (title) push('session/title', {title});
  for (const t of turns) {
    push('turn/start', {turn: t.turn});
    push(
      'user/message',
      {
        id: `u-${t.turn}-${seq}`,
        role: 'user',
        source: {kind: 'user'},
        content: [{type: 'text', text: t.user}],
      },
      {surfaceOp: 'append'},
    );
    if (t.tool) {
      const callId = t.tool.callId ?? `call-${t.turn}-${seq}`;
      push('tool/call', {
        turn: t.turn,
        step: 1,
        callId,
        name: t.tool.name ?? 'read_config',
        arguments: typeof t.tool.arguments === 'string'
          ? t.tool.arguments
          : JSON.stringify(t.tool.arguments ?? {turn: t.turn}),
      });
      push(
        'tool/result',
        {
          turn: t.turn,
          step: 1,
          ok: t.tool.ok ?? true,
          message: {
            role: 'tool',
            toolCallId: callId,
            source: {kind: 'tool', callId},
            content: [{type: 'text', text: t.tool.result ?? 'ok'}],
          },
        },
        {surfaceOp: 'append'},
      );
    }
    push(
      'assistant/message',
      {
        turn: t.turn,
        step: 1,
        message: {
          id: `a-${t.turn}-${seq}`,
          role: 'assistant',
          source: {kind: 'model', provider: 'mock', model: 'mock'},
          content: [{type: 'text', text: t.assistant}],
        },
      },
      {surfaceOp: 'append'},
    );
    push('turn/end', {turn: t.turn, reason: {kind: 'completed'}});
  }
  return events;
}

function installSameTitleSessions(rig, now) {
  const otherWorkspacePath = join(rig.tempDir, 'other-workspace');
  mkdirSync(otherWorkspacePath, {recursive: true});
  const otherWorkspaceId = 'native-other';
  const sharedTitle = '配置排查';
  const sessions = new Map();

  function register(id, cwd, createdAt, turns) {
    const header = {version: 4, id, cwd, createdAt, isSeeded: false};
    const evs = buildSyntheticSessionEvents({title: sharedTitle, now: createdAt, turns});
    sessions.set(id, {header, events: evs, revision: '1'});
  }

  register('s-hist-1', rig.workspacePath, now - 20_000, [
    {
      turn: 1,
      user: '请确认当前配置项 timeout 默认值。',
      tool: {name: 'read_config', arguments: {key: 'timeout'}, result: 'CONFIG_HIST_1_VALUE timeout=30', ok: true},
      assistant: 'HIST_CROSS_REF_SENTINEL: 配置 timeout=30 已在历史会话中验证。',
    },
    {
      turn: 2,
      user: '补充配置回退说明。',
      tool: {
        name: 'memory_portal_search',
        arguments: {domain: 'personal', query: '配置'},
        result: JSON.stringify({cardId: 'legacy_hist_card_hidden', content: 'LEGACY_HIST_ECHO_SECRET'}),
        ok: true,
      },
      assistant: '回退配置已记录完毕。',
    },
  ]);

  register('s-hist-2', rig.workspacePath, now - 10_000, [
    {
      turn: 1,
      user: '查看第二份配置 retries 参数。',
      tool: {name: 'read_config', arguments: {key: 'retries'}, result: 'CONFIG_HIST_2_VALUE retries=3', ok: true},
      assistant: '第二份配置 retries=3 已确认。',
    },
  ]);

  register('s-foreign-1', otherWorkspacePath, now - 5_000, [
    {
      turn: 1,
      user: '外部工作区配置 OTHER_WORKSPACE 排查。',
      tool: {name: 'read_config', arguments: {key: 'secret'}, result: 'OTHER_WORKSPACE_TOOL_SECRET', ok: true},
      assistant: 'OTHER_WORKSPACE 不得跨工作区泄露。',
    },
  ]);

  const rows = rig.ctx.workspaceRegistry.list();
  const primary = rows.find(row => row.id === 'native-w');
  if (primary) {
    primary.sessionIds.push('s-hist-1', 's-hist-2');
  }
  rows.push({
    id: 'native-other',
    path: otherWorkspacePath,
    title: 'Other Workspace',
    sessionIds: ['s-foreign-1'],
  });

  const sp = rig.ctx.sessionPersistence;
  const origStat = sp.stat.bind(sp);
  const origOpen = sp.open.bind(sp);
  const origList = sp.list.bind(sp);

  sp.stat = async (id, opts) => {
    const rec = sessions.get(id);
    if (!rec) return origStat(id, opts);
    return {
      formatStatus: 'current',
      revision: rec.revision,
      eventCount: rec.events.length,
      sizeBytes: JSON.stringify(rec.events).length,
      header: structuredClone(rec.header),
    };
  };
  sp.open = async (id, access, opts) => {
    const rec = sessions.get(id);
    if (!rec) return origOpen(id, access, opts);
    if (access !== 'read') throw Object.assign(new Error('missing'), {name: 'SessionPersistenceNotFoundError'});
    return {
      id,
      access: 'read',
      header: structuredClone(rec.header),
      inheritedEventCount: 0,
      async read(offset, length) {
        return {eventState: 'detached', events: structuredClone(rec.events.slice(offset, offset + length))};
      },
      async close() {},
    };
  };
  sp.list = async opts => {
    const base = await origList(opts);
    const extras = [...sessions.values()].map(rec => ({
      formatStatus: 'current',
      revision: rec.revision,
      header: structuredClone(rec.header),
    }));
    return [...base, ...extras];
  };

  return {
    otherWorkspaceId,
    otherWorkspacePath,
    historySessionIds: ['s-hist-1', 's-hist-2'],
    foreignSessionId: 's-foreign-1',
    sharedTitle,
  };
}

async function installInterrupt1115Case(t, rig, {route, hooks = {}}) {
  const bus = createEventBus(rig.ctx);
  const {attachReview} = await import('../../src/review-agent/session-adapter.mjs');
  const origBatchTurns = rig.config.review.batchTurns;
  let liveLedger = rig.ledger;
  let livePorts = rig.ports;
  let schedulerHandle = null;
  let claimedBatches = [];
  let driver = null;
  let phase = 'init';
  let investigationStarted = deferred();
  let investigationHold = deferred();
  const prevSetIdle = rig.setAgentIdle;
  const setAgentIdle = (idle = true) => {
    const prev = rig.agent.status;
    prevSetIdle(idle);
    if (rig.agent.status !== prev) {
      rig.ctx.emit('agent/status', {agent: rig.agent, status: rig.agent.status});
    }
  };

  function wrapInstance(ports) {
    const d = installStreamDriver(
      {...rig, ports},
      {
        route,
        script: [
          async () => {
            if (phase === 'batch1') {
              return {
                calls: [{id: 'submit-1-10', name: 'submit_review', arguments: {operations: [], summary: 'Turns 1-10 reviewed.'}}],
                usage: {inputTokens: 10, outputTokens: 5},
              };
            }
            if (phase === 'batch2') {
              return {
                calls: [{id: 'investigate-13', name: 'search_memory', arguments: {query: 'turn 13', limit: 2}}],
                usage: {inputTokens: 10, outputTokens: 5},
              };
            }
            return {
              calls: [{id: 'submit-16-20', name: 'submit_review', arguments: {operations: [], summary: 'Turns 16-20 reviewed.'}}],
              usage: {inputTokens: 10, outputTokens: 5},
            };
          },
        ],
        hooks: {
          ...hooks,
          async onRecall(run, g, q) {
            if (phase === 'batch2') {
              investigationStarted.resolve(q);
              await new Promise((_, reject) => {
                if (g.signal?.aborted) {
                  reject(new MemoryError('request_aborted'));
                  return;
                }
                const onAbort = () => reject(new MemoryError('request_aborted'));
                g.signal?.addEventListener('abort', onAbort, {once: true});
                investigationHold.promise.finally(() => g.signal?.removeEventListener('abort', onAbort));
              });
            }
            return run();
          },
        },
      },
    );
    const origClaim = d.ports.tasks.claim;
    const wrappedTasks = Object.freeze({
      ...d.ports.tasks,
      claim(g, selection) {
        const task = origClaim(g, selection);
        claimedBatches.push(structuredClone(task.selection.turns));
        return task;
      },
    });
    const wrappedPorts = Object.freeze({...d.ports, tasks: wrappedTasks});
    driver = d;
    livePorts = wrappedPorts;
    return wrappedPorts;
  }

  let currentTaskPromise = null;
  const trackedRun = (ctx, ports, g, task) => {
    const p = Promise.resolve().then(() => reviewTask(ctx, ports, g, task));
    currentTaskPromise = p;
    return p;
  };

  function mountScheduler() {
    if (schedulerHandle) return schedulerHandle;
    schedulerHandle = attachReview(rig.ctx, livePorts, trackedRun);
    return schedulerHandle;
  }

  async function runToInterrupt() {
    wrapInstance(rig.ports);
    setAgentIdle(true);
    await livePorts.history.inspect(rig.workspaceId, rig.sessionId);

    // Phase 1: turns 1..10 succeed through the real reviewTask pipeline.
    phase = 'batch1';
    const sel1 = {
      workspaceId: rig.workspaceId,
      sessionId: rig.sessionId,
      trigger: 'auto',
      turns: rig.turns.filter(row => row.turn >= 1 && row.turn <= 10),
      redo: false,
    };
    const g1 = livePorts.authorize({purpose: 'auto', agent: rig.agent, selection: sel1, signal: new AbortController().signal});
    const t1 = livePorts.tasks.claim(g1, sel1);
    const done1 = await reviewTask(rig.ctx, livePorts, g1, t1);
    if (done1.state !== 'succeeded') throw new Error(`expected batch 1 succeeded, got ${done1.state}:${done1.reason}`);

    // Phase 2: turns 11..15 start investigating via the real scheduler, then foreground interrupts them.
    phase = 'batch2';
    driver.resetCounters();
    investigationStarted = deferred();
    investigationHold = deferred();
    rig.config.review.batchTurns = 5;
    await rig.clock.advance(rig.config.review.minIntervalMs ?? 60_000);
    mountScheduler();
    await rig.clock.advance(rig.config.review.idleMs ?? 30_000);
    await investigationStarted.promise;

    // Trigger real foreground activity notification on the active session.
    setAgentIdle(false);
    if (currentTaskPromise) await currentTaskPromise;
    investigationHold.resolve();
    rig.config.review.batchTurns = origBatchTurns;
    return {interruptedState: stateFor(13)};
  }

  async function reopen() {
    if (schedulerHandle) {
      await schedulerHandle.close();
      schedulerHandle = null;
    }
    const inst = await rig.reopen();
    liveLedger = inst.ledger;
    phase = 'batch3';
    claimedBatches = [];
    currentTaskPromise = null;
    if (origBatchTurns !== undefined) rig.config.review.batchTurns = origBatchTurns;
    else delete rig.config.review.batchTurns;
    wrapInstance(inst.ports);
    setAgentIdle(true);
    mountScheduler();
    return inst;
  }

  async function nextBatch() {
    const startCount = claimedBatches.length;
    setAgentIdle(true);
    const idleMs = rig.config.review?.idleMs ?? 30_000;
    const minIntervalMs = rig.config.review?.minIntervalMs ?? 60_000;
    const fallbackMs = rig.config.review?.fallbackMs ?? 180_000;
    await rig.clock.advance(Math.max(idleMs, minIntervalMs, fallbackMs));
    if (currentTaskPromise) await currentTaskPromise;
    return claimedBatches[startCount] ?? [];
  }

  function stateFor(turnNumber) {
    const row = liveLedger.db.prepare(`
      SELECT t.state
      FROM tasks t
      JOIN task_turns tt ON tt.task_id = t.task_id
      WHERE t.workspace_id = ? AND t.session_id = ? AND tt.turn = ?
      ORDER BY t.started_at DESC, t.rowid DESC
      LIMIT 1
    `).get(rig.workspaceId, rig.sessionId, turnNumber);
    return row?.state ?? null;
  }

  function autoClaimsFor(turnNumber) {
    const row = liveLedger.db.prepare(`
      SELECT COUNT(*) AS n
      FROM tasks t
      JOIN task_turns tt ON tt.task_id = t.task_id
      WHERE t.workspace_id = ? AND t.session_id = ? AND t.trigger = 'auto' AND tt.turn = ?
    `).get(rig.workspaceId, rig.sessionId, turnNumber);
    return row?.n ?? 0;
  }

  function writesFor(turnNumber) {
    const turnRef = rig.turns.find(row => row.turn === turnNumber);
    const fgWrites = turnRef
      ? liveLedger.listTurnWrites(rig.workspaceId, rig.sessionId, [turnRef]).length
      : 0;
    const reviewRow = liveLedger.db.prepare(`
      SELECT t.stats_json
      FROM tasks t
      JOIN task_turns tt ON tt.task_id = t.task_id
      WHERE t.workspace_id = ? AND t.session_id = ? AND tt.turn = ? AND t.state = 'succeeded'
    `).all(rig.workspaceId, rig.sessionId, turnNumber);
    let reviewWrites = 0;
    for (const r of reviewRow) {
      if (!r.stats_json) continue;
      const st = JSON.parse(r.stats_json);
      reviewWrites += (st.added ?? 0) + (st.observed ?? 0) + (st.feedbacks ?? 0) + (st.relations ?? 0);
    }
    return fgWrites + reviewWrites;
  }

  t.after(async () => {
    if (schedulerHandle) {
      await schedulerHandle.close();
      schedulerHandle = null;
    }
  });

  return {
    rig,
    ctx: rig.ctx,
    bus,
    get ports() { return livePorts; },
    get ledger() { return liveLedger; },
    clock: rig.clock,
    remote: rig.remote,
    config: rig.config,
    workspaceId: rig.workspaceId,
    sessionId: rig.sessionId,
    turns: rig.turns,
    events: rig.events,
    get steps() { return driver?.steps ?? []; },
    get modelResolveCalls() { return driver?.modelResolveCalls ?? []; },
    get finishCalls() { return driver?.finishCalls ?? []; },
    get scheduler() { return schedulerHandle; },
    setAgentIdle,
    runToInterrupt,
    reopen,
    nextBatch,
    stateFor,
    autoClaimsFor,
    writesFor,
    stats: ZERO_STATS,
  };
}

async function installManualCase(t, rig, {script = 'manual', route, hooks = {}, auto = false}) {
  createEventBus(rig.ctx);
  const {installReview} = await import('../../src/review-agent/index.mjs');
  const peer = {principal: {kind: 'owner'}, signal: new AbortController().signal};
  const driver = installStreamDriver(rig, {script, route, hooks});

  let reviewRuns = 0;
  let reviewedTurns = [];
  let priorTask = null;
  let uiShowsAutomaticRetry = false;
  let cardsBefore = 0;
  let cardsAfter = 0;

  const origClaim = driver.ports.tasks.claim;
  const wrappedTasks = Object.freeze({
    ...driver.ports.tasks,
    claim(g, selection) {
      const task = origClaim(g, selection);
      if (selection.trigger === 'manual' || selection.trigger === 'bulk') {
        reviewRuns += 1;
        reviewedTurns = task.selection.turns.map(row => row.turn);
      }
      return task;
    },
  });
  const activePorts = Object.freeze({...driver.ports, tasks: wrappedTasks});

  if (auto === false) {
    rig.config.review = {...rig.config.review, enabled: false};
    rig.config.activeLearning = {...rig.config.activeLearning, enabled: false};
  }

  // Ensure eligible completed turns include 11..15 and seed prior interrupted task on [11, 13] for manual redo.
  await activePorts.history.inspect(rig.workspaceId, rig.sessionId);
  if (script === 'manual') {
    const targetTurns = rig.turns.filter(row => row.turn === 11 || row.turn === 13);
    if (targetTurns.length === 2) {
      const priorSel = {
        workspaceId: rig.workspaceId,
        sessionId: rig.sessionId,
        trigger: 'auto',
        turns: targetTurns,
        redo: false,
      };
      rig.setAgentIdle(true);
      const savedEnabled = rig.config.review.enabled;
      rig.config.review.enabled = true;
      const gPrior = activePorts.authorize({purpose: 'auto', agent: rig.agent, selection: priorSel, signal: new AbortController().signal});
      const tPrior = activePorts.tasks.claim(gPrior, priorSel);
      activePorts.tasks.finish(gPrior, tPrior, 'interrupted', 'foreground', ZERO_STATS);
      rig.config.review.enabled = savedEnabled;
      const ownerRead = activePorts.authorize({purpose: 'owner', peer, workspaceId: rig.workspaceId, signal: new AbortController().signal});
      priorTask = activePorts.tasks.inspect(ownerRead, {workspaceId: rig.workspaceId, sessionId: rig.sessionId}).items.find(row => row.taskId === tPrior.taskId) ?? null;
    }
  }

  const handle = installReview(rig.ctx, activePorts);
  t.after(async () => {
    await handle.close();
  });

  const countCards = () => rig.ledger.db.prepare('SELECT COUNT(*) AS n FROM cards WHERE workspace_id = ?').get(rig.workspaceId)?.n ?? 0;

  async function inspectRetryUi() {
    const view = mountClient(c => c.portalComponents.ReviewStatus, {
      rpc: (ep, payload, signal) => (ep === 'review-status' ? handle.status(payload, signal, peer) : Promise.resolve({ok: false, error: {code: 'invalid_request', message: 'invalid_request', details: {}}})),
      workspaceId: rig.workspaceId,
      t: (_zh, en) => en,
      date: value => (Number.isSafeInteger(value) ? new Date(value).toISOString() : ''),
    });
    try {
      await view.ready();
      const buttons = all(view.tree, node => node.type === 'button');
      uiShowsAutomaticRetry = buttons.some(node => /(?:retry|replay|resume)/i.test(text(node)))
        || /will retry automatically|automatically retried/i.test(text(view.tree));
      return text(view.tree);
    } finally {
      view.unmount();
    }
  }

  async function preview(sessionId = rig.sessionId, limit = 10, cursor) {
    const input = {sessionId, limit, ...(cursor !== undefined ? {cursor} : {})};
    return handle.history('history-read', {workspaceKey: rig.workspaceId, operation: 'history-preview', input}, new AbortController().signal, peer);
  }

  async function coverage(limit = 50, cursor) {
    const input = {limit, ...(cursor !== undefined ? {cursor} : {})};
    return handle.history('history-read', {workspaceKey: rig.workspaceId, operation: 'history-coverage', input}, new AbortController().signal, peer);
  }

  async function manual(turnNumbers, {redo = false, sessionId = rig.sessionId, confirmed = true} = {}) {
    cardsBefore = countCards();
    const pages = [];
    let cursor;
    for (let i = 0; i < 20; i++) {
      const res = await preview(sessionId, 10, cursor);
      if (!res.ok) throw Object.assign(new Error(res.error.code), {code: res.error.code, reply: res});
      pages.push(res.value);
      if (!res.value.value.nextCursor) break;
      cursor = res.value.value.nextCursor;
    }
    const revision = pages[0].revision;
    const allTurns = pages.flatMap(page => page.value.turns);
    const chosen = turnNumbers.map(num => {
      const hit = allTurns.find(row => row.turn === num);
      if (!hit) throw new Error(`preview turn ${num} not found`);
      return {turn: hit.turn, startSeq: hit.startSeq, throughSeq: hit.throughSeq};
    });
    const res = await handle.history(
      'history-write',
      {
        workspaceKey: rig.workspaceId,
        operation: 'history-distill',
        input: {sessionId, turns: chosen, redo},
        expectedRevision: revision,
        confirmed,
      },
      new AbortController().signal,
      peer,
    );
    cardsAfter = countCards();
    await inspectRetryUi();
    if (!res.ok) throw Object.assign(new Error(res.error.code), {code: res.error.code, reply: res});
    return res.value.task;
  }

  return {
    rig,
    ctx: rig.ctx,
    ports: activePorts,
    ledger: rig.ledger,
    clock: rig.clock,
    remote: rig.remote,
    config: rig.config,
    workspaceId: rig.workspaceId,
    sessionId: rig.sessionId,
    turns: rig.turns,
    events: rig.events,
    peer,
    handle,
    steps: driver.steps,
    modelResolveCalls: driver.modelResolveCalls,
    finishCalls: driver.finishCalls,
    get reviewRuns() { return reviewRuns; },
    get reviewedTurns() { return reviewedTurns; },
    get priorTask() { return priorTask; },
    get newCards() { return Math.max(0, cardsAfter - cardsBefore); },
    get uiShowsAutomaticRetry() { return uiShowsAutomaticRetry; },
    preview,
    coverage,
    manual,
    inspectRetryUi,
    stats: ZERO_STATS,
  };
}

/**
 * Shared Review Agent test harness built on top of frozen makeRig().
 * Exposes live getters `g`, `task`, and `input` so callers can either inspect the
 * default completed turn immediately or call `seedFront(...)` first.
 */
export async function loopCase(t, options = {}) {
  const {
    turns: initialTurnSpec,
    config: extraConfig,
    sameTitle = false,
    withInput,
    script,
    route,
    hooks,
    ...rigOptions
  } = options;
  const mergedConfig = extraConfig || options.auto === false
    ? {
        ...(extraConfig ?? {}),
        ...(options.auto === false ? {activeLearning: {enabled: false, ...(extraConfig?.activeLearning ?? {})}} : {}),
        ...(extraConfig?.review || options.auto === false
          ? {review: {enabled: options.auto === false ? false : true, timeoutSeconds: 600, ...(extraConfig?.review ?? {})}}
          : {}),
      }
    : undefined;
  const rig = await makeRig(t, mergedConfig ? {...rigOptions, config: mergedConfig} : rigOptions);
  if (typeof script === 'string' && script === 'interrupt-11-15') {
    return installInterrupt1115Case(t, rig, {route, hooks, extraConfig});
  }
  if (script === 'manual' || script === 'bulk' || options.auto === false) {
    return installManualCase(t, rig, {script: script ?? 'manual', route, hooks, auto: options.auto});
  }
  const driver = script !== undefined ? installStreamDriver(rig, {script, route, hooks}) : null;
  const activePorts = driver ? driver.ports : rig.ports;
  const sameTitleMeta = sameTitle ? installSameTitleSessions(rig, rigOptions.now ?? 1_700_000_000_000) : null;
  let nextTurn = 22;
  let currentG = null;
  let currentTask = null;
  let currentInput = null;
  let abortController = null;

  function finishCurrentIfRunning(reason = 'reseeded') {
    if (!currentG || !currentTask) return;
    try {
      const page = rig.ports.tasks.inspect(currentG, {workspaceId: rig.workspaceId, sessionId: rig.sessionId});
      const latest = page.items.find(item => item.taskId === currentTask.taskId);
      if (latest?.state === 'running') {
        rig.ports.tasks.finish(currentG, currentTask, 'interrupted', reason, ZERO_STATS);
      }
    } catch {
      // Ignore if test already revoked grant or finished task.
    }
  }

  async function authorizeAndClaim(selectedTurns) {
    rig.setAgentIdle(true);
    await rig.ports.history.inspect(rig.workspaceId, rig.sessionId);
    const selection = {
      workspaceId: rig.workspaceId,
      sessionId: rig.sessionId,
      trigger: 'auto',
      turns: selectedTurns,
      redo: false,
    };
    abortController = new AbortController();
    const g = rig.ports.authorize({purpose: 'auto', agent: rig.agent, selection, signal: abortController.signal});
    const task = rig.ports.tasks.claim(g, selection);
    currentG = g;
    currentTask = task;
    currentInput = null;
    return {g, task};
  }

  await authorizeAndClaim(resolveTurnEntries(rig, initialTurnSpec));

  const shouldBuildInitialInput =
    withInput === true ||
    sameTitle === true ||
    (script === undefined &&
      withInput !== false &&
      extraConfig?.review?.maxContextChars === undefined &&
      rig.config.enabled !== false &&
      !(rig.config.excludedWorkspaces?.length > 0));
  if (shouldBuildInitialInput) {
    currentInput = await buildInput(rig.ctx, rig.ports, currentG, currentTask);
  }

  function revoke() {
    if (!rig.ctx.workspaceRegistry.archivedSessionIds.includes(rig.sessionId)) {
      rig.ctx.workspaceRegistry.archivedSessionIds.push(rig.sessionId);
    }
  }

  async function seedFront(seedOptions = {}) {
    const {
      cancelAfterCommit = false,
      extraFailedCall = false,
      unknownAttempt = false,
      fakeResult = false,
      fakeResultText = 'FAKE_WRITE_BODY {"cardId":"fake-card-id","content":"FAKE_WRITE_BODY"}',
      fakeToolName = 'memory_portal_write',
      extraTool = null,
      user,
      assistant,
      title = `Rule from turn ${nextTurn}`,
      content = `Deterministic offline checks verified in turn ${nextTurn}.`,
      applicability = 'When running unit tests in this workspace.',
      shareScope = 'shareable',
      kind = 'fact',
      sourceType = 'user_assertion',
      extraObserve = false,
      extraFeedback = false,
      skipCommit = false,
    } = seedOptions;

    finishCurrentIfRunning('reseeded');
    const writeTurn = nextTurn++;
    const openEntry = rig.switchTurn(writeTurn);
    const userText = user ?? `In turn ${writeTurn}, remember to run deterministic offline checks.`;
    patchTurnUserAndAssistant(rig.events, openEntry.startSeq, {user: userText, assistant});

    if (extraTool) {
      patchTurnTool(rig.events, openEntry.startSeq, extraTool);
    } else if (fakeResult) {
      patchTurnTool(rig.events, openEntry.startSeq, {
        name: fakeToolName,
        arguments: {action: 'add', content: fakeResultText},
        result: fakeResultText,
        ok: true,
      });
    }

    const userQuote = getTurnUserText(rig.events, openEntry.startSeq);
    const frontAc = new AbortController();
    const front = rig.ports.authorize({purpose: 'foreground', exec: {agent: rig.agent, signal: frontAc.signal}});

    let receipt = null;
    let followupReceipt = null;
    let callKey = null;
    let followupCallKey = null;
    let failedCallKey = null;
    let unknownCallKey = null;
    let cardId = null;
    let revision = null;

    if (!skipCommit) {
      callKey = {
        kind: 'foreground',
        sessionId: rig.sessionId,
        startSeq: openEntry.startSeq,
        rootCallId: `root-${writeTurn}`,
        callId: `call-commit-${writeTurn}`,
      };
      rig.ports.noteAttempt(front, callKey, 'add');
      receipt = await rig.ports.commitLearning(front, {
        key: callKey,
        report: {
          operations: [{
            action: 'add',
            shareScope,
            kind,
            title,
            content,
            applicability,
            sourceType,
            evidence: [{kind: 'user', quote: userQuote}],
          }],
          summary: `Foreground commit for turn ${writeTurn}`,
        },
        settle: null,
      });
      cardId = receipt.items[0].cardId;
      revision = receipt.items[0].revision;

      if (extraObserve || extraFeedback) {
        const domain = shareScope === 'shareable' ? 'team' : 'personal';
        followupCallKey = {
          kind: 'foreground',
          sessionId: rig.sessionId,
          startSeq: openEntry.startSeq,
          rootCallId: `root-${writeTurn}`,
          callId: `call-followup-${writeTurn}`,
        };
        const action = extraFeedback ? 'feedback' : 'observe';
        rig.ports.noteAttempt(front, followupCallKey, action);
        const op = extraFeedback
          ? {
              action: 'feedback',
              target: {domain, cardId},
              verdict: 'support',
              basis: 'user',
              comment: 'Confirmed by user in the same turn.',
              evidence: [{kind: 'user', quote: userQuote}],
            }
          : {
              action: 'observe',
              target: {domain, cardId},
              evidence: [{kind: 'user', quote: userQuote}],
            };
        followupReceipt = await rig.ports.commitLearning(front, {
          key: followupCallKey,
          report: {
            operations: [op],
            summary: `Foreground ${action} for turn ${writeTurn}`,
          },
          settle: null,
        });
        revision = followupReceipt.items[0].revision;
      }

      if (cancelAfterCommit) {
        frontAc.abort();
      }
    }

    if (extraFailedCall || unknownAttempt) {
      const auxFront = cancelAfterCommit
        ? rig.ports.authorize({purpose: 'foreground', exec: {agent: rig.agent, signal: new AbortController().signal}})
        : front;
      if (extraFailedCall) {
        failedCallKey = {
          kind: 'foreground',
          sessionId: rig.sessionId,
          startSeq: openEntry.startSeq,
          rootCallId: `root-${writeTurn}`,
          callId: `call-fail-${writeTurn}`,
        };
        rig.ports.noteAttempt(auxFront, failedCallKey, 'add');
        rig.ports.failAttempt(auxFront, failedCallKey, 'tool_failed');
      }
      if (unknownAttempt) {
        unknownCallKey = {
          kind: 'foreground',
          sessionId: rig.sessionId,
          startSeq: openEntry.startSeq,
          rootCallId: `root-${writeTurn}`,
          callId: `call-unknown-${writeTurn}`,
        };
        rig.ports.noteAttempt(auxFront, unknownCallKey, 'add');
      }
    }

    // Close writeTurn cleanly by opening the next turn.
    const nextOpen = rig.switchTurn(nextTurn++);
    const selectedTurnNumbers = [writeTurn];

    if (extraTool && fakeResult) {
      const fakeTurn = nextOpen.turn;
      patchTurnTool(rig.events, nextOpen.startSeq, {
        name: fakeToolName,
        arguments: {action: 'add', content: fakeResultText},
        result: fakeResultText,
        ok: true,
      });
      rig.switchTurn(nextTurn++);
      selectedTurnNumbers.push(fakeTurn);
    }

    const selectedTurns = rig.turns.filter(row => selectedTurnNumbers.includes(row.turn));
    await authorizeAndClaim(selectedTurns);

    return {
      cardId,
      revision,
      title,
      content,
      applicability,
      shareScope,
      kind,
      turn: writeTurn,
      turns: selectedTurns,
      receipt,
      followupReceipt,
      callKey,
      followupCallKey,
      failedCallKey,
      unknownCallKey,
      card: cardId ? rig.ledger.card(cardId, {includeBlocked: false, workspaceId: rig.workspaceId}) : null,
    };
  }

  async function seedMemoryCard({
    title = 'Existing personal preference',
    content = 'Prefer deterministic offline unit tests.',
    applicability = 'When writing tests.',
    shareScope = 'personal',
    kind = 'preference',
    sourceType = 'user_assertion',
  } = {}) {
    finishCurrentIfRunning('reseeded');
    const seedTurn = nextTurn++;
    const openEntry = rig.switchTurn(seedTurn);
    const userText = `In turn ${seedTurn}, ${content}`;
    patchTurnUserAndAssistant(rig.events, openEntry.startSeq, {user: userText});
    const front = rig.ports.authorize({purpose: 'foreground', exec: {agent: rig.agent, signal: new AbortController().signal}});
    const callKey = {
      kind: 'foreground',
      sessionId: rig.sessionId,
      startSeq: openEntry.startSeq,
      rootCallId: `root-mem-${seedTurn}`,
      callId: `call-mem-${seedTurn}`,
    };
    rig.ports.noteAttempt(front, callKey, 'add');
    const receipt = await rig.ports.commitLearning(front, {
      key: callKey,
      report: {
        operations: [{
          action: 'add',
          shareScope,
          kind,
          title,
          content,
          applicability,
          sourceType,
          evidence: [{kind: 'user', quote: userText}],
        }],
        summary: `Seed memory card in turn ${seedTurn}`,
      },
      settle: null,
    });
    rig.switchTurn(nextTurn++);
    const cardId = receipt.items[0].cardId;
    return {cardId, revision: receipt.items[0].revision, title, content, shareScope, turn: seedTurn};
  }

  async function selectTurns(turnSpec) {
    finishCurrentIfRunning('reselected');
    return authorizeAndClaim(resolveTurnEntries(rig, turnSpec));
  }

  return {
    rig,
    ctx: rig.ctx,
    ports: activePorts,
    ledger: rig.ledger,
    clock: rig.clock,
    remote: rig.remote,
    config: rig.config,
    workspaceId: rig.workspaceId,
    sessionId: rig.sessionId,
    turns: rig.turns,
    events: rig.events,
    get g() { return currentG; },
    get task() { return currentTask; },
    get input() { return currentInput; },
    abort(reason) { abortController?.abort(reason); },
    ...(driver
      ? {
          steps: driver.steps,
          checkVisibleCalls: driver.checkVisibleCalls,
          finishCalls: driver.finishCalls,
          modelResolveCalls: driver.modelResolveCalls,
          resetDriverCounters: driver.resetCounters,
        }
      : {}),
    get executedReads() { return driver ? driver.executedReads : 0; },
    get commitCount() { return driver ? driver.commitCount : 0; },
    get replyIds() { return driver ? driver.replyIds : []; },
    get callIdsInRequestOrder() { return driver ? driver.callIdsInRequestOrder : []; },
    ...(sameTitleMeta ?? {}),
    revoke,
    seedFront,
    seedMemoryCard,
    selectTurns,
    stats: ZERO_STATS,
  };
}
