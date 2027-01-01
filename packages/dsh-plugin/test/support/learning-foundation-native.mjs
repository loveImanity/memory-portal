import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import * as plugin from '../../src/plugin.mjs';
import {createMemoryHandler, createHistoryHandler} from '../../src/dsh/rpc.mjs';
import {createTeamServer} from '../../../team-server/test/support/synthetic-server.mjs';
import {all, mountClient, text} from '../client-fixture.mjs';
import {host, owner} from './native-host.mjs';
import {makeClock} from './learning-clock.mjs';
import {syntheticEmbedding} from './synthetic-embedding.mjs';

const sampleCard = {
  cardId: 'card-foundation-1',
  workspaceId: 'a'.repeat(64),
  revision: 1,
  contentRevision: 1,
  shareScope: 'shareable',
  kind: 'fact',
  title: 'Run checks offline',
  content: 'Always pass npm_config_offline=true.',
  applicability: 'CI builds',
  sourceType: 'user_assertion',
  actorType: 'owner',
  actorId: 'owner',
  createdAt: 1_700_000_000_000,
  isMine: true,
  hasRefutation: false,
  evidence: [{evidenceId: 'ev-1', sourceKind: 'user_assertion', observedAt: 1_700_000_000_000, excerpt: 'Always pass npm_config_offline=true.', ref: null}],
  feedbacks: [],
  relations: [],
  visibility: {state: 'visible', stateVersion: 0, updatedBy: 'owner', updatedAt: 1_700_000_000_000, reason: null, remoteSyncStatus: 'committed'},
};

async function uiCase(t) {
  const f = host(t, {enabled: true, writeEnabled: true, confirmWrites: false});
  const wsPath = join(f.root, 'ws');
  mkdirSync(wsPath, {recursive: true});
  const wsId = 'native-ws';
  f.services.workspaceRegistry.list = () => [{id: 'native-ws', title: 'WS', path: wsPath, sessionIds: ['s1']}];

  const teamToken = 'synthetic-foundation-token-123456';
  const server = createTeamServer({dataDir: join(f.root, 'team'), tokens: [teamToken], allowRegistration: false, allowAnonymous: false});
  const {port} = await server.listen({host: '127.0.0.1', port: 0});
  let remoteWrites = 0;
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).startsWith(`http://127.0.0.1:${port}/v4`)) {
      try {
        const body = JSON.parse(options?.body ?? '{}');
        if (body.operation === 'execute') remoteWrites++;
      } catch { /* ignore non-JSON */ }
      return realFetch(url, options);
    }
    throw new Error(`unexpected fetch: ${url}`);
  });

  // Explicitly pass empty test-only feature slots via createRuntime (no production config switch).
  const emptyReview = () => ({
    available: false,
    status: async () => ({ok: false, error: {code: 'feature_unavailable', message: 'feature_unavailable', details: {}}}),
    history: async () => ({ok: false, error: {code: 'feature_unavailable', message: 'feature_unavailable', details: {}}}),
    close: async () => {},
  });
  const emptyActive = () => ({available: false, close: async () => {}});
  const runtime = plugin.createRuntime(f.ctx, {
    ...f.entry.options.config,
    teamEndpoint: `http://127.0.0.1:${port}/v4`,
    workspaces: {[wsId]: {projectId: 'proj-foundation', contributeRemote: true}},
  }, {
    embedding: syntheticEmbedding(),
    clock: makeClock(1_700_000_000_000),
    installReview: emptyReview,
    installActiveLearning: emptyActive,
  });
  const historyRpc = createHistoryHandler({getRuntime: () => runtime, getConfig: () => runtime.getConfig(), signal: runtime.signal});
  const memoryRpc = createMemoryHandler({
    getRuntime: () => runtime,
    workspaceRegistry: f.services.workspaceRegistry,
    getConfig: () => runtime.getConfig(),
    activation: () => ({state: 'active'}),
    signal: runtime.signal,
  });

  const card = {...sampleCard, workspaceId: wsId};
  const view = mountClient(c => c.portalComponents.MemoryView, {
    locale: 'en',
    domain: 'personal',
    workspaceId: wsId,
    writable: true,
    exactDetail: true,
    management: {
      read: async (op) => (op === 'browse' ? {revision: '1', value: [card], hasNext: false} : {revision: '1', value: card}),
      mutate: async () => ({value: {completion: 'committed'}}),
    },
  });
  await view.ready();
  const detailBtn = all(view.tree, n => n.type === 'button' && /View details/i.test(text(n)))[0];
  detailBtn?.props.onClick();
  await view.ready();

  const textAll = text(view.tree);
  const managementActions = [...new Set(
    all(view.tree, n => typeof n.props?.['data-management-action'] === 'string').map(n => n.props['data-management-action']),
  )];
  const hasBodyEditor =
    all(view.tree, n => n.props?.['aria-label'] === 'Memory management command' || n.props?.className?.includes?.('mp-advanced')).length > 0 ||
    all(view.tree, n => n.type === 'input' && /title|content|applicability/i.test(n.props?.['aria-label'] ?? '')).length > 0 ||
    all(view.tree, n => n.type === 'textarea' && /content|body|command/i.test(n.props?.['aria-label'] ?? '')).length > 0;
  const hasHumanCreate =
    all(view.tree, n => n.type === 'button' && /(create|new|add)\s+(memory|card)/i.test(text(n))).length > 0 ||
    /"op"\s*:\s*"learn"/.test(textAll);
  view.unmount();

  return {
    app: {
      history: () => historyRpc('history-workspaces', {}, new AbortController().signal, owner),
      reviewStatus: () => memoryRpc('review-status', {}, new AbortController().signal, owner),
      get remoteWrites() { return remoteWrites; },
    },
    ui: {hasBodyEditor, hasHumanCreate, managementActions},
    async close() {
      await runtime.close();
      await server.close();
    },
  };
}

test('base-is-loadable-not-release', async t => {
  const {app, ui, close} = await uiCase(t);
  try {
    assert.equal(ui.hasBodyEditor, false);
    assert.equal(ui.hasHumanCreate, false);
    assert.equal((await app.history()).error.code, 'feature_unavailable');
    assert.equal(app.remoteWrites, 0);
    assert.deepEqual(ui.managementActions.sort(), ['feedback', 'visibility']);
  } finally {
    await close();
  }
});

test('bundle exports split history components and renders feature_unavailable honestly', async () => {
  const unavailableRpc = async () => ({ok: false, error: {code: 'feature_unavailable', message: 'feature_unavailable', details: {}}});
  const wb = mountClient(c => {
    assert.equal(typeof c.portalComponents.HistoryPanel, 'function');
    assert.equal(typeof c.portalComponents.HistoryOverview, 'function');
    assert.equal(typeof c.portalComponents.ReviewStatus, 'function');
    return c.portalComponents.Workbench;
  }, {locale: 'en', memoryRpc: unavailableRpc, historyRpc: unavailableRpc});
  await wb.ready();
  const historyTab = all(wb.tree, n => n.props?.role === 'tab' && /History distillation/i.test(text(n)))[0];
  historyTab.props.onClick();
  await wb.ready();
  assert.match(text(wb.tree), /unavailable/i);
  assert.doesNotMatch(text(wb.tree), /Distilled 0 turns|No eligible sessions/i);
  wb.unmount();

  const review = mountClient(c => c.portalComponents.ReviewStatus, {
    rpc: unavailableRpc,
    t: (_zh, en) => en,
    date: () => '',
  });
  await review.ready();
  assert.match(text(review.tree), /unavailable/i);
  assert.doesNotMatch(text(review.tree), /No live review status|No runs on this page/i);
  review.unmount();
});

test('withNative runs isolated v4 host with synthetic transport fence and owner routes', async t => {
  const {withNative} = await import('./learning-native.mjs');
  await withNative(t, {
    installReview: () => ({
      available: true,
      status: async () => ({ok: true, value: {items: [], nextCursor: null}}),
      history: async () => ({ok: true, value: {workspaces: []}}),
      close: async () => {},
    }),
  }, async ({ctx, agent, session, call, send, wire}) => {
    assert.ok(ctx && agent && session);
    const catalog = await call('/memory-portal-memory', 'catalog', {});
    assert.equal(catalog.ok, true);
    assert.equal(catalog.value.activation.state, 'active');
    const hist = await call('/memory-portal-history', 'history-workspaces', {});
    assert.equal(hist.ok, true);
    const cfg = await call('/memory-portal-config', 'bootstrap', {});
    assert.equal(cfg.ok, true);
    assert.equal(cfg.value.defaults.activeLearning.enabled, true);
    await send('Synthetic foundation turn.');
    assert.ok(Array.isArray(wire));
  });
});

test('A/B public interfaces and shared fixtures import cleanly', async () => {
  const reviewMod = await import('../../src/review-agent/index.mjs');
  const activeMod = await import('../../src/active-learning/index.mjs');
  const serviceMod = await import('../../src/memory-service.mjs');
  const rigMod = await import('./learning-rig.mjs');
  const nativeMod = await import('./learning-native.mjs');
  const clockMod = await import('./learning-clock.mjs');
  assert.equal(typeof reviewMod.installReview, 'function');
  assert.equal(typeof activeMod.installActiveLearning, 'function');
  assert.equal(typeof serviceMod.createLearningPorts, 'function');
  assert.equal(typeof rigMod.makeRig, 'function');
  assert.equal(typeof nativeMod.withNative, 'function');
  assert.equal(typeof clockMod.makeClock, 'function');
});
