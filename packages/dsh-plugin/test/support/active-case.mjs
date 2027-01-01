import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {attachLearning} from '../../src/active-learning/registration.mjs';
import {createAuthority} from '../../src/dsh/authority.mjs';
import {registryFor} from './registry.mjs';
import {makeRig} from './learning-rig.mjs';

const GLOBAL = Symbol('memory-portal-active-learning-global');

function foldSurfaceNodes(events) {
  const nodes = [];
  for (const event of events ?? []) {
    const op = event?.surfaceOp;
    if (op === 'append') {
      nodes.push(event.seq);
    } else if (
      op && typeof op === 'object' && op.op === 'replace' &&
      Number.isSafeInteger(op.startSeq) && Number.isSafeInteger(op.endSeq)
    ) {
      const start = op.startSeq;
      const end = op.endSeq;
      for (let index = nodes.length - 1; index >= 0; index -= 1) {
        if (nodes[index] >= start && nodes[index] <= end) nodes.splice(index, 1);
      }
      nodes.push(event.seq);
    }
  }
  return nodes;
}

/**
 * Build an observable two-scope Host fixture on top of the real makeRig ports/storage.
 * Agents get distinct contexts, which register into separate tool/prompt layers; the
 * plugin context only sees the global layer. The fixture uses the real F authority for
 * read-grant checks and never fabricates a Grant.
 */
export async function activeCase(t, options = {}) {
  let extraModelCalls = 0;
  let models = options.models;
  if (models && (typeof models === 'object' || typeof models === 'function')) {
    models = new Proxy(models, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        return (...args) => {
          extraModelCalls += 1;
          return value.apply(target, args);
        };
      },
    });
  }
  const rig = await makeRig(t, {
    team: options.team === true,
    config: options.config ?? {},
    ...(options.now !== undefined ? {now: options.now} : {}),
    ...(models !== undefined ? {models} : {}),
  });
  const originalContent = '在合成工作区中，先核对证据再保存可复用知识。';
  // One unique direct user message is the default evidence source. The duplicate
  // option appends an identical message so foreground selectors must not guess.
  rig.appendOpenUser('可以');
  if (options.duplicateQuotes === true) rig.appendOpenUser('可以');
  const {config, tempDir} = rig;
  const rootPath = rig.workspacePath;
  const excludedPath = join(tempDir, 'excluded-workspace');
  const otherPath = join(tempDir, 'other-workspace');
  mkdirSync(excludedPath, {recursive: true});
  mkdirSync(otherPath, {recursive: true});
  const excludedId='native-excluded';
  const otherId='native-other';
  config.excludedWorkspaces = [...(config.excludedWorkspaces ?? []), excludedId];
  config.workspaces = {
    ...config.workspaces,
    [excludedId]: {nativeWorkspaceId: 'native-excluded', autoDistill: true, contributeRemote: false},
    [otherId]: {nativeWorkspaceId: 'native-other', autoDistill: true, contributeRemote: false},
  };

  const workspaceRegistry = rig.ctx.workspaceRegistry;
  const rows = workspaceRegistry.list();
  const rootRow=rows.find(row=>row.id===rig.workspaceId);
  if (!rootRow) throw new Error('activeCase requires the root workspace in the registry');
  const excludedRow = {id: 'native-excluded', path: excludedPath, title: 'Workspace Excluded', sessionIds: []};
  const otherRow = {id: 'native-other', path: otherPath, title: 'Workspace Other', sessionIds: []};
  // Share the registry rows with the real makeRig authority so new sessions and
  // cross-session reads use the same native membership evidence.
  rows.push(excludedRow, otherRow);

  const listeners = new Map();
  const agentMap = new Map();
  const sessionMap = new Map();
  const toolLayers = new Map([[GLOBAL, new Map()]]);
  const sectionLayers = new Map([[GLOBAL, []]]);
  const cleanupLayers = new Map([[GLOBAL, []]]);

  function cleanupList(key) {
    let list = cleanupLayers.get(key);
    if (!list) {
      list = [];
      cleanupLayers.set(key, list);
    }
    return list;
  }
  function addCleanup(key, fn) {
    cleanupList(key).push(fn);
  }
  function toolsFor(key) {
    let layer = toolLayers.get(key);
    if (!layer) {
      layer = new Map();
      toolLayers.set(key, layer);
    }
    return layer;
  }
  function sectionsFor(key) {
    let list = sectionLayers.get(key);
    if (!list) {
      list = [];
      sectionLayers.set(key, list);
    }
    return list;
  }
  function visibleTools(scopeKey) {
    const visible = new Map(toolLayers.get(GLOBAL));
    if (scopeKey && scopeKey !== GLOBAL) {
      for (const [name, definition] of toolLayers.get(scopeKey) ?? []) visible.set(name, definition);
    }
    return visible;
  }

  function toolsView(scopeKey) {
    return {
      register(definition) {
        if (!definition || typeof definition !== 'object' || typeof definition.name !== 'string' || definition.name.length === 0) {
          throw new TypeError('tool definition must have a non-empty name');
        }
        const layer = toolsFor(scopeKey);
        if (layer.has(definition.name)) {
          throw new Error(`tool "${definition.name}" is already registered in this scope`);
        }
        layer.set(definition.name, definition);
        let disposed = false;
        const dispose = () => {
          if (disposed) return;
          disposed = true;
          if (layer.get(definition.name) === definition) layer.delete(definition.name);
        };
        addCleanup(scopeKey, dispose);
        return dispose;
      },
      get(name) {
        return toolsFor(scopeKey).get(name) ?? toolLayers.get(GLOBAL).get(name);
      },
    };
  }

  function promptView(scopeKey) {
    return {
      section(definition) {
        if (!definition || typeof definition !== 'object' || typeof definition.name !== 'string' || definition.name.length === 0) {
          throw new TypeError('prompt section must have a non-empty name');
        }
        if (!Number.isFinite(definition.order)) throw new TypeError('prompt section order must be finite');
        const record = {definition};
        const list = sectionsFor(scopeKey);
        list.push(record);
        let disposed = false;
        const dispose = () => {
          if (disposed) return;
          disposed = true;
          const index = list.indexOf(record);
          if (index >= 0) list.splice(index, 1);
        };
        addCleanup(scopeKey, dispose);
        return dispose;
      },
    };
  }

  function outputSection(record) {
    const {name, order, text} = record.definition;
    return {name, order, text};
  }
  function sections(agent) {
    const result = sectionsFor(GLOBAL).map(outputSection);
    const scopeKey = agent?.ctx;
    if (scopeKey && scopeKey !== GLOBAL) {
      for (const record of sectionsFor(scopeKey)) result.push(outputSection(record));
    }
    return result;
  }
  function names(agent) {
    return [...visibleTools(agent?.ctx).keys()].sort();
  }

  function effectFor(key) {
    return function effect(fn) {
      if (typeof fn !== 'function') throw new TypeError('effect requires a callback');
      let cleanup;
      let stopped = false;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        return cleanup?.();
      };
      cleanup = fn();
      if (typeof cleanup !== 'function') cleanup = undefined;
      addCleanup(key, stop);
      return stop;
    };
  }

  function on(name, listener) {
    let set = listeners.get(name);
    if (!set) {
      set = new Set();
      listeners.set(name, set);
    }
    set.add(listener);
    let removed = false;
    const off = () => {
      if (removed) return;
      removed = true;
      set.delete(listener);
    };
    addCleanup(GLOBAL, off);
    return off;
  }
  async function emit(name, payload) {
    const set = listeners.get(name);
    if (!set) return;
    for (const listener of [...set]) await listener(payload);
  }
  async function runCleanup(key) {
    const list = cleanupLayers.get(key);
    if (!list) return;
    const pending = [];
    for (const stop of list.splice(0).reverse()) {
      try {
        const result = stop();
        if (result && typeof result.then === 'function') pending.push(result.catch(() => {}));
      } catch {
        // Cordis teardown swallows individual disposer failures.
      }
    }
    if (pending.length > 0) await Promise.all(pending);
  }

  const originalAgents = rig.ctx.agents;
  const agentsService = {
    get: id => agentMap.get(id),
    list: () => [...agentMap.values()],
    currentInitiator: () => originalAgents.currentInitiator?.(),
    turnBoundaryOf: session => originalAgents.turnBoundaryOf?.(session),
  };
  const sessionsService = {
    get: id => sessionMap.get(id),
    async flush() {},
  };

  function makeAgentCtx() {
    const ctx = {};
    ctx.agents = agentsService;
    ctx.sessions = sessionsService;
    ctx.tools = toolsView(ctx);
    ctx.systemPrompt = promptView(ctx);
    ctx.effect = effectFor(ctx);
    return ctx;
  }

  const pluginCtx = rig.ctx;
  pluginCtx.agents = agentsService;
  pluginCtx.sessions = sessionsService;
  pluginCtx.tools = toolsView(GLOBAL);
  pluginCtx.systemPrompt = promptView(GLOBAL);
  pluginCtx.on = on;
  pluginCtx.effect = effectFor(GLOBAL);

  function attachSessionReader(session) {
    if (!session) return session;
    const snapshot = (fromSeq = 0, toExclusive = rig.events.length) => {
      const from = Number.isSafeInteger(fromSeq) ? Math.max(0, fromSeq) : 0;
      const to = Number.isSafeInteger(toExclusive)
        ? Math.min(rig.events.length, Math.max(from, toExclusive))
        : rig.events.length;
      return structuredClone(rig.events.slice(from, to));
    };
    Object.defineProperty(session, 'snapshotEvents', {value: snapshot, configurable: true});
    Object.defineProperty(session, 'readEvents', {value: async (from, to) => snapshot(from, to), configurable: true});
    Object.defineProperty(session, 'surface', {
      get() {
        let replaceGeneration = 0;
        for (const event of rig.events) {
          const op = event?.surfaceOp;
          if (op && typeof op === 'object' && op.op === 'replace') replaceGeneration += 1;
        }
        return {
          nodes: foldSurfaceNodes(rig.events),
          systemNodes: [],
          replaceGeneration,
          contentGeneration: replaceGeneration,
        };
      },
      configurable: true,
    });
    return session;
  }

  function buildAgent({sessionId, path = rootPath, origin, parentSession, claim = true}) {
    const header = {
      version: 4,
      id: sessionId,
      cwd: path,
      createdAt: 1_700_000_000_000,
      isSeeded: false,
      ...(origin !== undefined ? {origin} : {}),
      ...(parentSession !== undefined ? {parentSession} : {}),
    };
    const session = attachSessionReader({id: sessionId, header, inheritedEventCount: 0});
    const agent = {id: sessionId, session, status: 'running', inbox: {nextTurn: [], nextStep: []}};
    agent.ctx = makeAgentCtx();
    agentMap.set(sessionId, agent);
    sessionMap.set(sessionId, session);
    if (claim && !rows.some(row => row.sessionIds.includes(sessionId))) {
      const row = rows.find(item => item.path===path);
      if (row) row.sessionIds.push(sessionId);
    }
    return agent;
  }

  const root = rig.agent;
  attachSessionReader(root.session);
  root.id = root.session.id;
  root.ctx = makeAgentCtx();
  agentMap.set(root.session.id, root);
  sessionMap.set(root.session.id, root.session);
  const child = buildAgent({sessionId: `${rig.sessionId}-child`, path: rootPath, origin: 'subagent', parentSession: root.session.id});
  const excluded = buildAgent({sessionId: 's-excluded', path: excludedPath});
  const otherRoot = options.twoRoots ? buildAgent({sessionId: `${rig.sessionId}-other`, path: otherPath}) : undefined;

  let extraSequence = 0;
  async function createAgent({sessionId, path = rootPath, origin, parentSession, claim = true} = {}) {
    const id = sessionId ?? `s-extra-${++extraSequence}`;
    if (agentMap.has(id)) throw new Error(`agent "${id}" is already registered`);
    const agent = buildAgent({sessionId: id, path, origin, parentSession, claim});
    await emit('agent/created', {agent, source: 'startup'});
    return agent;
  }
  async function disposeAgent(agent) {
    const id = agent?.session?.id;
    if (!id || agentMap.get(id) !== agent) return false;
    agentMap.delete(id);
    sessionMap.delete(id);
    await runCleanup(agent.ctx);
    await emit('agent/disposed', {agent});
    return true;
  }

  const authority = createAuthority({getConfig: () => config, workspaceRegistry});
  const attachPorts = {
    ...rig.ports,
    getConfig: () => rig.ports.getConfig(),
    authorize: input => authority.authorize(input),
  };

  const parsedReports = new WeakMap();
  let definitionsPromise;
  function loadDefinitions() {
    definitionsPromise ??= import('../../src/active-learning/input.mjs').then(({activeDefinitions, parseActive}) =>
      activeDefinitions(async (name, args, exec) => {
        const report = parseActive(name, args);
        if (exec !== null && (typeof exec === 'object' || typeof exec === 'function')) parsedReports.set(exec, report);
        return JSON.stringify(report);
      }),
    );
    return definitionsPromise;
  }
  async function parse(name, args) {
    const definitions = await loadDefinitions();
    const definition = definitions.find(item => item.name === name);
    if (!definition) throw new TypeError(`unknown active learning tool: ${name}`);
    const exec = {agent: root, signal: rig.exec.signal};
    await definition.execute(args, exec);
    const report = parsedReports.get(exec);
    if (!report) throw new Error(`active learning tool ${name} did not produce a report`);
    return report;
  }
  async function resolve(refs, resolveOptions) {
    const grant = rig.ports.authorize({purpose: 'foreground', exec: rig.exec, signal: rig.exec.signal});
    return rig.ports.resolveEvidence(grant, refs, resolveOptions);
  }
  function add(shareScope = 'personal') {
    return {
      action: 'add',
      shareScope,
      kind: 'fact',
      title: '可复用的合成事实',
      content: originalContent,
      applicability: 'Memory Portal 合成测试',
      sourceType: 'user_assertion',
      evidence: [{kind: 'user', quote: '可以'}],
    };
  }

  const executorDefinitions = new WeakMap();
  async function loadExecutorDefinitions(ports = rig.ports) {
    let pending = executorDefinitions.get(ports);
    if (!pending) {
      pending = Promise.all([
        import('../../src/active-learning/input.mjs'),
        import('../../src/active-learning/execute.mjs'),
      ]).then(([{activeDefinitions}, {createExecutor}]) => activeDefinitions(createExecutor(ports)));
      executorDefinitions.set(ports, pending);
    }
    return pending;
  }

  let toolCallSequence = 0;
  async function toolExec(name, args, execOptions = {}) {
    const agent = execOptions.agent ?? root;
    let definition = execOptions.definition;
    if (!definition) {
      if (execOptions.ports) {
        definition = (await loadExecutorDefinitions(execOptions.ports)).find(item => item.name === name);
      } else {
        definition = agent.ctx?.tools?.get?.(name)
          ?? (await loadExecutorDefinitions()).find(item => item.name === name);
      }
    }
    const callId = execOptions.callId ?? `active-call-${++toolCallSequence}`;
    const rootCallId = execOptions.rootCallId ?? callId;
    const toolStep = execOptions.toolStep ?? {
      agent,
      declarations: definition ? [definition] : [],
      declares: candidate => candidate === definition,
    };
    const exec = {
      callId,
      rootCallId,
      name,
      arguments: args,
      agent,
      toolStep,
      signal: execOptions.signal ?? new AbortController().signal,
      token: Symbol('dsh.tool.execution'),
      deferContext() {},
      concludeTurn() {},
      ...(definition ? {definition} : {}),
      ...(execOptions.parent !== undefined ? {parent: execOptions.parent} : {}),
      ...(execOptions.extra ?? {}),
    };
    return exec;
  }

  async function invoke(name, args, callOptions = {}) {
    const exec = Object.hasOwn(callOptions, 'exec') ? callOptions.exec : await toolExec(name, args, callOptions);
    const agent = exec?.agent ?? callOptions.agent ?? root;
    let definition;
    if (callOptions.ports) {
      definition = (await loadExecutorDefinitions(callOptions.ports)).find(item => item.name === name);
    } else {
      definition = agent?.ctx?.tools?.get?.(name)
        ?? (await loadExecutorDefinitions()).find(item => item.name === name);
    }
    if (!definition) throw new TypeError(`active learning tool ${name} is not constructed`);
    return definition.execute(args, exec);
  }

  let readSequence = 0;
  function openTurnNumber() {
    let open = null;
    for (const event of rig.events) {
      if (event.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) open = event.data.turn;
      else if (event.type === 'turn/end') open = null;
    }
    if (open === null) throw new Error('activeCase requires an open turn');
    return open;
  }

  function appendEvent(type, data, extra = {}) {
    const seq = rig.events.length;
    const event = {seq, time: rig.clock.now() + seq * 100, type, data, ...extra};
    rig.events.push(event);
    // makeRig advances a private sequence counter only through its own append
    // helpers. A throwaway append keeps that counter in step with the public log;
    // removing the padding event leaves native-shaped events with contiguous seqs.
    const padding = rig.appendOpenUser('synthetic event sequence sync');
    if (rig.events.at(-1) !== padding) throw new Error('activeCase could not synchronize synthetic event sequence');
    rig.events.pop();
    return event;
  }

  async function recordRead(cardId, readOptions = {}) {
    const {
      domain = 'personal',
      revision,
      tool = 'memory_portal_detail',
      agent = root,
      callId,
      ok = true,
      view = 'full',
      surfaceOp = 'append',
      sourceEventSeqs,
      content,
      extraBlocks = [],
    } = readOptions;
    const signal = new AbortController().signal;
    const grant = rig.ports.authorize({purpose: 'read', exec: {agent, signal}, signal});
    let args;
    let page;
    if (tool === 'memory_portal_search') {
      args = {domain, query: typeof readOptions.query === 'string' ? readOptions.query : '', limit: 10};
      page = await rig.ports.recall(grant, {op: 'search', ...args, view});
    } else {
      args = {domain, cardId, ...(revision !== undefined ? {revision} : {}), view};
      const op = tool === 'memory_portal_evidence' ? 'evidence' : 'detail';
      page = await rig.ports.recall(grant, {op, ...args});
    }
    const text = readOptions.resultText ?? JSON.stringify({
      revision: '0',
      items: page.items,
      nextCursor: page.nextCursor,
      incomplete: page.incomplete,
      truncated: page.nextCursor !== null || page.incomplete === true,
    });
    const turn = openTurnNumber();
    const id = callId ?? `active-read-${++readSequence}`;
    const call = appendEvent('tool/call', {turn, step: 1, callId: id, name: tool, arguments: JSON.stringify(args)});
    const message = {
      role: 'tool',
      toolCallId: id,
      source: {kind: 'tool', callId: id},
      content: content ?? [{type: 'text', text}, ...extraBlocks],
      ...(ok ? {} : {isError: true}),
    };
    let mappedSources = sourceEventSeqs;
    if (typeof mappedSources === 'function') mappedSources = mappedSources(call.seq);
    // Native BatchSettlement records [tool/call seq] for every logged tool/result.
    if (mappedSources === undefined) mappedSources = [call.seq];
    const surface = {surfaceOp};
    if (mappedSources !== null) surface.sourceEventSeqs = mappedSources;
    appendEvent(
      'tool/result',
      {turn, step: 1, message, ...(ok ? {} : {error: {name: 'MemoryError', code: 'invalid_source'}})},
      surface,
    );
    return {callId: id, callSeq: call.seq, page};
  }

  async function abortAfterLocalCommit(callOptions = {}) {
    const controller = new AbortController();
    const real = rig.ports;
    const ports = {
      ...real,
      async commitLearning(grant, request) {
        const receipt = await real.commitLearning(grant, request);
        controller.abort(new Error('synthetic foreground client aborted after local commit'));
        return receipt;
      },
    };
    const args = callOptions.args ?? add(callOptions.shareScope ?? 'shareable');
    const callId = callOptions.callId ?? `active-abort-${++toolCallSequence}`;
    const definition = (await loadExecutorDefinitions(ports)).find(item => item.name === 'memory_portal_write');
    const exec = await toolExec('memory_portal_write', args, {callId, signal: controller.signal, definition});
    const text = await definition.execute(args, exec);
    return {text, receipt: JSON.parse(text), signalAborted: controller.signal.aborted};
  }

  async function finishTurn() {
    const open = openTurnNumber();
    rig.switchTurn(open + 1);
    return rig.turns.at(-1);
  }

  async function listWrites(turnRef) {
    const signal = new AbortController().signal;
    const grant = rig.ports.authorize({purpose: 'read', exec: {agent: rig.agent, signal}, signal});
    return rig.ports.listTurnWrites(grant, [turnRef]);
  }

  async function writesForCompletedTurn(turnRef) {
    return listWrites(turnRef ?? await finishTurn());
  }

  let otherReader;
  async function readFromOtherSession(cardId, readOptions = {}) {
    otherReader ??= await createAgent({sessionId: `${rig.sessionId}-other-reader`});
    const signal = new AbortController().signal;
    const grant = rig.ports.authorize({purpose: 'read', exec: {agent: otherReader, signal}, signal});
    const page = await rig.ports.recall(grant, {
      op: 'detail',
      domain: readOptions.domain ?? 'personal',
      cardId,
      view: 'full',
    });
    return page.items[0] ?? null;
  }

  const handles = [];
  async function unmount() {
    const openHandles = handles.splice(0).reverse();
    for (const handle of openHandles) {
      try {
        await handle?.close?.();
      } catch {
        // test teardown mirrors Cordis disposal containment
      }
    }
    await runCleanup(GLOBAL);
  }
  async function mount(definitions) {
    const defs = definitions ?? options.definitions ?? await loadExecutorDefinitions();
    const handle = attachLearning(pluginCtx, attachPorts, defs);
    handles.push(handle);
    return handle;
  }
  async function remount() {
    await unmount();
    return mount();
  }
  async function dispose() {
    await unmount();
  }
  t.after(async () => {
    try {
      await unmount();
    } catch {
      // t.after cleanup is best effort; the rig's own t.after owns temp dirs.
    }
  });

  return {
    rig,
    config,
    ctx: pluginCtx,
    ports: attachPorts,
    root,
    excluded,
    child,
    otherRoot,
    names,
    sections,
    mount,
    remount,
    unmount,
    dispose,
    createAgent,
    disposeAgent,
    emit,
    parse,
    resolve,
    add,
    originalContent,
    remote: rig.remote,
    toolExec,
    invoke,
    recordRead,
    appendEvent,
    abortAfterLocalCommit,
    finishTurn,
    listWrites,
    writesForCompletedTurn,
    readFromOtherSession,
    surfaceNodes: () => foldSurfaceNodes(rig.events),
    get extraModelCalls() {
      return extraModelCalls;
    },
  };
}

/**
 * Independent minimal-scope probe for release retention. It deliberately avoids
 * makeRig and its agent/scope maps so only the handle under test can keep a
 * released agent scope alive. The caller passes a gc function (for example from
 * `node --expose-gc`) and must not call WeakRef#deref while collection is pending.
 */
export async function activeReleaseCollectionProbe(gc) {
  if (typeof gc !== 'function') throw new TypeError('activeReleaseCollectionProbe requires a gc function');
  const base = mkdtempSync(join(tmpdir(), 'mp-active-release-'));
  const workspacePath = join(base, 'workspace');
  mkdirSync(workspacePath, {recursive: true});
  let results = {
    agentDisposed: {scopeCollected: false, agentCollected: false},
    supersededHandle: {scopeCollected: false},
  };
  try {
    const ids = ['gc-agent-disposed', 'gc-superseded-handle'];
    const config = {
      enabled: true,
      activeLearning: {enabled: true},
      writeEnabled: true,
      confirmWrites: false,
      excludedWorkspaces: [],
    };
    const workspaceRegistry = { ...registryFor(()=>[]),
      list: () => [{id: 'gc-workspace', path: workspacePath, title: 'Release GC', sessionIds: [...ids]}],
      archivedSessionIds: [],
    };
    const authority = createAuthority({getConfig: () => config, workspaceRegistry});
    const ports = {
      authorize: input => authority.authorize(input),
      getConfig: () => config,
      signal: new AbortController().signal,
    };
    const definitions = [{name: 'memory_portal_feedback'}, {name: 'memory_portal_write'}];

    function makeHarness(sessionId) {
      const session = {
        id: sessionId,
        header: {version: 4, id: sessionId, cwd: workspacePath, createdAt: 1_700_000_000_000, isSeeded: false},
        inheritedEventCount: 0,
      };
      const agent = {id: sessionId, session, status: 'running', inbox: {nextTurn: [], nextStep: []}};
      let active = agent;
      const agents = {
        get: id => (id === sessionId && active ? active : undefined),
        list: () => (active ? [active] : []),
      };
      const sessions = {get: id => (id === sessionId && active ? active.session : undefined)};
      const tools = new Map();
      const sections = new Map();
      const scope = {
        agents,
        sessions,
        tools: {
          register(definition) {
            if (tools.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`);
            tools.set(definition.name, definition);
            let disposed = false;
            return () => {
              if (disposed) return;
              disposed = true;
              tools.delete(definition.name);
            };
          },
        },
        systemPrompt: {
          section(definition) {
            if (sections.has(definition.name)) throw new Error(`duplicate section ${definition.name}`);
            sections.set(definition.name, definition);
            let disposed = false;
            return () => {
              if (disposed) return;
              disposed = true;
              sections.delete(definition.name);
            };
          },
        },
      };
      agent.ctx = scope;
      const listeners = new Map();
      const ctx = {
        agents,
        on(name, listener) {
          let set = listeners.get(name);
          if (!set) {
            set = new Set();
            listeners.set(name, set);
          }
          set.add(listener);
          return () => set.delete(listener);
        },
        effect(fn) {
          const cleanup = fn();
          return () => cleanup?.();
        },
        async emit(name, payload) {
          if (name === 'agent/disposed') active = null;
          for (const listener of [...(listeners.get(name) ?? [])]) await listener(payload);
        },
      };
      const handle = attachLearning(ctx, ports, definitions);
      if (!handle.available) throw new Error('release probe scope did not attach');
      return {ctx, agent, handle};
    }

    async function settle(refs) {
      for (let round = 0; round < 6; round++) {
        gc();
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return refs.map(ref => ref.deref() === undefined);
    }

    async function checkAgentDisposed() {
      let harness = makeHarness(ids[0]);
      const scopeRef = new WeakRef(harness.agent.ctx);
      const agentRef = new WeakRef(harness.agent);
      const handle = harness.handle;
      await harness.ctx.emit('agent/disposed', {agent: harness.agent});
      harness = null;
      const collected = await settle([scopeRef, agentRef]);
      await handle.close();
      return {scopeCollected: collected[0], agentCollected: collected[1]};
    }

    async function checkSupersededHandle() {
      let harness = makeHarness(ids[1]);
      const scopeRef = new WeakRef(harness.agent.ctx);
      const first = harness.handle;
      const second = attachLearning(harness.ctx, ports, definitions);
      if (!second.available) throw new Error('release probe replacement scope did not attach');
      await second.close();
      await harness.ctx.emit('agent/disposed', {agent: harness.agent});
      harness = null;
      const collected = await settle([scopeRef]);
      await first.close();
      return {scopeCollected: collected[0]};
    }

    results = {
      agentDisposed: await checkAgentDisposed(),
      supersededHandle: await checkSupersededHandle(),
    };
  } finally {
    rmSync(base, {recursive: true, force: true, maxRetries: 20, retryDelay: 50});
  }
  return results;
}
