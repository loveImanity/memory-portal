import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import * as plugin from '../../src/plugin.mjs';
import {createMemoryHandler} from '../../src/dsh/rpc.mjs';
import {openLedger} from '../../src/learning/ledger.mjs';
import {createSync} from '../../src/learning/sync.mjs';
import {host, owner} from './native-host.mjs';
import {syntheticEmbedding} from './synthetic-embedding.mjs';
import {makeClock} from './learning-clock.mjs';

function makeTurnEvents(wsPath, sessionId) {
  return {
    header: {id: sessionId, cwd: wsPath, version: 4, createdAt: 1, isSeeded: false},
    events: [
      {seq: 0, time: 1, type: 'turn/start', data: {turn: 1}},
      {seq: 1, time: 2, type: 'user/message', surfaceOp: 'append', data: {id: 'u1', role: 'user', source: {kind: 'user'}, content: [{type: 'text', text: 'Keep tests deterministic.'}]}},
      {seq: 2, time: 3, type: 'turn/end', data: {turn: 1, reason: {kind: 'completed'}}},
    ],
  };
}

for (const activeEnabled of [true, false]) {
  for (const reviewEnabled of [true, false]) {
    test(`switch-matrix-and-dispose: activeLearning=${activeEnabled}, review=${reviewEnabled}`, async t => {
      const events = [];
      const f = host(t, {
        enabled: true,
        activeLearning: {enabled: activeEnabled},
        review: {enabled: reviewEnabled},
      });
      const wsPath = join(f.root, 'ws');
      mkdirSync(wsPath, {recursive: true});
      const wsId = 'native-ws';
      const sessionId = 's-matrix';
      const data = makeTurnEvents(wsPath, sessionId);
      const session = {id: sessionId, header: structuredClone(data.header), seq: data.events.length, inheritedEventCount: 0};
      let agentStatus = 'running';
      const agent = {session, get status() { return agentStatus; }, inbox: {nextTurn: [], nextStep: []}};
      f.services.workspaceRegistry.list = () => [{id: 'native-ws', title: 'WS', path: wsPath, sessionIds: [sessionId]}];
      f.services.agents = {
        get: id => (id === sessionId ? agent : undefined),
        list: () => [agent],
        currentInitiator: () => (agentStatus === 'running' ? agent : undefined),
        turnBoundaryOf: s => (s.id === sessionId && agentStatus === 'running' ? {openTurnStartSeq: 0} : undefined),
      };
      f.services.sessions = {get: id => (id === sessionId ? session : undefined), flush: async () => {}};
      f.services.sessionPersistence = {
        list: async () => [{formatStatus: 'current', revision: 'r1', eventCount: data.events.length, header: structuredClone(data.header)}],
        stat: async () => ({formatStatus: 'current', revision: 'r1', eventCount: data.events.length, header: structuredClone(data.header)}),
        open: async id => ({
          id,
          access: 'read',
          header: structuredClone(data.header),
          inheritedEventCount: 0,
          read: async (offset, limit) => ({eventState: 'detached', events: structuredClone(data.events.slice(offset, offset + limit))}),
          close: async () => {},
        }),
      };
      agent.ctx = {agents: f.services.agents, sessions: f.services.sessions};

      let modelCalls = 0;
      f.services.llm = {
        listProviders: () => [{id: 'fake', name: 'Fake'}],
        listModels: async () => [{id: 'm1', name: 'M1'}],
        prepareCall: () => {
          modelCalls++;
          throw new Error('unexpected model call');
        },
      };

      const cfg = {
        ...f.entry.options.config,
        workspaces: {[wsId]: {autoDistill: true, contributeRemote: false}},
      };
      f.entry.options.config = cfg;

      let reviewCalls = 0;
      let activeCalls = 0;
      let capturedPorts;
      let reviewStatusCalls = 0;
      let reviewHistoryCalls = 0;

      const runtime = plugin.createRuntime(f.ctx, cfg, {
        embedding: syntheticEmbedding(),
        clock: makeClock(1_700_000_000_000),
        installReview: (_ctx, ports) => {
          reviewCalls++;
          capturedPorts = ports;
          events.push('install:review');
          return {
            available: true,
            async status(payload) {
              reviewStatusCalls++;
              return {ok: true, value: {spy: true, reviewEnabled, payload}};
            },
            async history(endpoint, payload) {
              reviewHistoryCalls++;
              return {ok: true, value: {spy: true, endpoint, payload}};
            },
            async close() { events.push('close:review'); },
          };
        },
        installActiveLearning: (_ctx, ports) => {
          activeCalls++;
          capturedPorts ??= ports;
          events.push('install:active');
          return {
            available: true,
            async close() { events.push('close:active'); },
          };
        },
      });
      t.after(() => runtime.close());

      runtime.signal.addEventListener('abort', () => events.push('abort:signal'), {once: true});

      assert.equal(reviewCalls, 1);
      assert.equal(activeCalls, activeEnabled ? 1 : 0);

      if (activeEnabled) {
        const fg = capturedPorts.authorize({purpose: 'foreground', exec: {agent, signal: runtime.signal}});
        fg.assert('write');
      } else {
        assert.throws(
          () => capturedPorts.authorize({purpose: 'foreground', exec: {agent, signal: runtime.signal}}),
          {code: 'scope_changed'},
        );
      }

      const readGrant = capturedPorts.authorize({purpose: 'read', exec: {agent, signal: runtime.signal}});
      readGrant.assert('read');
      agentStatus = 'idle';
      await capturedPorts.history.inspect(wsId, sessionId);
      const selection = {
        workspaceId: wsId,
        sessionId,
        trigger: 'manual',
        turns: [{turn: 1, startSeq: 0, throughSeq: 2}],
        redo: false,
      };
      const manualGrant = capturedPorts.authorize({purpose: 'manual', peer: owner, selection, confirmed: true, expectedRevision: '0'});
      manualGrant.assert('write');

      const autoSelection = {...selection, trigger: 'auto'};
      if (reviewEnabled) {
        const autoGrant = capturedPorts.authorize({purpose: 'auto', agent, selection: autoSelection});
        autoGrant.assert('write');
      } else {
        assert.throws(
          () => capturedPorts.authorize({purpose: 'auto', agent, selection: autoSelection}),
          {code: 'scope_changed'},
        );
      }

      const memoryHandler = createMemoryHandler({
        getRuntime: () => runtime,
        workspaceRegistry: f.services.workspaceRegistry,
        getConfig: runtime.getConfig,
        activation: () => ({state: 'active'}),
        signal: runtime.signal,
      });
      const st = await memoryHandler('review-status', {workspaceId: wsId}, undefined, owner);
      assert.equal(st.ok, true);
      assert.equal(st.value.spy, true);
      assert.equal(reviewStatusCalls, 1);

      const hist = await runtime.reviewHandle.history('history-workspaces', {}, runtime.signal, owner);
      assert.equal(hist.ok, true);
      assert.equal(hist.value.spy, true);
      assert.equal(reviewHistoryCalls, 1);

      await runtime.close();
      await runtime.close();
      const closeCountActive = events.filter(e => e === 'close:active').length;
      const closeCountReview = events.filter(e => e === 'close:review').length;
      assert.equal(closeCountActive, activeEnabled ? 1 : 0);
      assert.equal(closeCountReview, 1);
      assert.ok(events.indexOf('abort:signal') < events.indexOf('close:review'));
      if (activeEnabled) assert.ok(events.indexOf('abort:signal') < events.indexOf('close:active'));
      assert.equal(f.tools.size + [...f.listeners.values()].reduce((n, set) => n + set.size, 0), 0);
      assert.equal(modelCalls, 0);
    });
  }
}

test('shutdown strictly orders signal abort -> feature handle close -> sync close -> ledger close', async t => {
  const order = [];
  const f = host(t, {enabled: true, activeLearning: {enabled: true}, review: {enabled: true}});
  const rawLedger = openLedger({dir: f.entry.options.config.dataDir, clock: makeClock(1_700_000_000_000), embedding: syntheticEmbedding()});
  const rawSync = createSync({clock: makeClock(1_700_000_000_000), resolveTarget: () => null, ledger: rawLedger});
  t.after(async () => { await rawSync.close(); rawLedger.close(); });
  const ledger = {
    ...rawLedger,
    get db() { return rawLedger.db; },
    close() { order.push('close:ledger'); return rawLedger.close(); },
  };
  const sync = {
    ...rawSync,
    close() { order.push('close:sync'); return rawSync.close(); },
  };
  const runtime = plugin.createRuntime(f.ctx, f.entry.options.config, {
    embedding: syntheticEmbedding(),
    clock: makeClock(1_700_000_000_000),
    ledger,
    sync,
    installReview: () => ({
      available: false,
      history: async () => ({ok: false, error: {code: 'feature_unavailable', message: 'off', details: {}}}),
      status: async () => ({ok: false, error: {code: 'feature_unavailable', message: 'off', details: {}}}),
      async close() { order.push('close:review'); },
    }),
    installActiveLearning: () => ({
      available: false,
      async close() { order.push('close:active'); },
    }),
  });
  runtime.signal.addEventListener('abort', () => order.push('abort:signal'), {once: true});
  await runtime.close();
  await runtime.close();
  assert.deepEqual(order, ['abort:signal', 'close:active', 'close:review', 'close:sync', 'close:ledger']);
});
