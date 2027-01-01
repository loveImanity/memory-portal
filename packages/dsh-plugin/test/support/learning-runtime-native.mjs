import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import * as plugin from '../../src/plugin.mjs';
import {createConfigurationHandler} from '../../src/configuration.mjs';
import {createTaskModels} from '../../src/dsh/task-models.mjs';
import * as modelModule from '../../src/model.mjs';
import {host, owner} from './native-host.mjs';
import {syntheticEmbedding} from './synthetic-embedding.mjs';
import {makeClock} from './learning-clock.mjs';

function runtimeCase(t, configPatch = {}, options = {}) {
  const f = host(t, {enabled: true, ...configPatch});
  const wsPath = join(f.root, 'ws');
  mkdirSync(wsPath, {recursive: true});
  const wsId = 'native-ws';
  f.services.workspaceRegistry.list = () => [{id: 'native-ws', title: 'WS', path: wsPath, sessionIds: ['s1']}];
  let modelCalls = 0;
  f.services.llm = {
    listProviders: () => [{id: 'fake', name: 'Fake'}],
    listModels: async () => [{id: 'm1', name: 'M1'}],
    prepareCall: async () => {
      modelCalls++;
      throw new Error('unexpected model call');
    },
  };
  const cfg = f.entry.options.config;
  const runtime = plugin.createRuntime(f.ctx, cfg, {
    embedding: syntheticEmbedding(),
    clock: makeClock(1_700_000_000_000),
    ...options,
  });
  const closeOnce = async () => {
    await runtime.close();
  };
  t.after(closeOnce);
  return {
    f,
    wsPath,
    wsId,
    runtime,
    config: runtime.getConfig(),
    get modelCalls() { return modelCalls; },
    liveRegistrations: () => f.tools.size + [...f.listeners.values()].reduce((n, set) => n + set.size, 0),
    reviewStatus: () => runtime.reviewHandle.status({}, runtime.signal, owner),
    historyCall: (endpoint = 'history-workspaces', payload = {}) => runtime.reviewHandle.history(endpoint, payload, runtime.signal, owner),
    async closeTwice() {
      await closeOnce();
      await runtime.close();
    },
  };
}

test('default Config schema exposes activeLearning, review loop bounds, and learning dataDir without legacy .memory-portal', () => {
  const cfg = plugin.Config({});
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.originalTool, false);
  assert.equal(cfg.historyEnabled, true);
  assert.equal(cfg.writeEnabled, true);
  assert.equal(cfg.confirmWrites, false);
  assert.deepEqual(cfg.activeLearning, {enabled: true});
  assert.equal(cfg.review.enabled, true);
  assert.equal(cfg.review.maxIterations, 10);
  assert.equal(cfg.review.maxToolCalls, 30);
  assert.equal(cfg.review.timeoutSeconds, 600);
  assert.equal(cfg.review.idleMs, 30000);
  assert.equal(cfg.review.minIntervalMs, 60000);
  assert.equal(cfg.review.fallbackMs, 180000);
  assert.equal(cfg.review.batchTurns, 20);
  assert.equal(cfg.review.lookbackTurns, 10);
  assert.equal(cfg.review.dialogTokens, 32768);
  assert.equal(cfg.review.maxTokens, 16384);
  assert.deepEqual(cfg.semanticRetrieval, {personal: true, team: true, threshold: 0.74});

  for (const [key, min, max] of [
    ['maxIterations', 1, 50],
    ['maxToolCalls', 1, 150],
    ['timeoutSeconds', 1, 3600],
  ]) {
    assert.equal(plugin.Config({review: {[key]: min}}).review[key], min);
    assert.equal(plugin.Config({review: {[key]: max}}).review[key], max);
    for (const bad of [min - 1, max + 1, 1.5]) {
      assert.throws(() => plugin.Config({review: {[key]: bad}}), `${key}=${bad} must reject`);
    }
  }
  assert.throws(() => plugin.Config({activeLearning: {enabled: 'yes'}}));
  assert.equal(plugin.Config({activeLearning: {enabled: false}}).activeLearning.enabled, false);
});

test('empty feature slots return available:false, feature_unavailable, and zero model calls', async t => {
  const {installReview} = await import('../../src/review-agent/index.mjs');
  const {installActiveLearning} = await import('../../src/active-learning/index.mjs');
  assert.equal(typeof installReview, 'function');
  assert.equal(typeof installActiveLearning, 'function');

  // Per L1 §5, only assert feature_unavailable when explicitly injecting empty slots;
  // never lock default src/review-agent or src/active-learning entrypoints to unavailable.
  const emptyReviewSlot = () => ({
    available: false,
    history: async () => ({ok: false, error: {code: 'feature_unavailable', message: 'feature_unavailable', details: {}}}),
    status: async () => ({ok: false, error: {code: 'feature_unavailable', message: 'feature_unavailable', details: {}}}),
    close: async () => {},
  });
  const emptyActiveSlot = () => ({available: false, close: async () => {}});

  const f = await runtimeCase(t, {}, {installReview: emptyReviewSlot, installActiveLearning: emptyActiveSlot});
  assert.equal(f.config.activeLearning.enabled, true);
  assert.deepEqual(['maxIterations', 'maxToolCalls', 'timeoutSeconds'].map(k => f.config.review[k]), [10, 30, 600]);
  assert.equal(f.runtime.reviewHandle.available, false);
  assert.equal(f.runtime.activeLearningHandle.available, false);

  const status = await f.reviewStatus();
  assert.equal(status.ok, false);
  assert.equal(status.error.code, 'feature_unavailable');

  const hist = await f.historyCall();
  assert.equal(hist.ok, false);
  assert.equal(hist.error.code, 'feature_unavailable');

  await f.closeTwice();
  assert.equal(f.liveRegistrations(), 0);
  assert.equal(f.modelCalls, 0);
});

test('runtime uses v4 learning dir/format only and never creates legacy review DBs or accesses .memory-portal', async t => {
  const f = await runtimeCase(t);
  const files = readdirSync(join(f.f.entry.options.config.dataDir,'.memory-portal-learning-04')).sort();
  assert.ok(files.includes('portal-format.json'));
  assert.ok(files.includes('personal.sqlite'));
  for (const legacy of ['review-state.sqlite', 'review-work.sqlite', 'session-progress.sqlite', 'origins.sqlite']) {
    assert.equal(existsSync(join(f.f.entry.options.config.dataDir,'.memory-portal-learning-04',legacy)), false, `legacy ${legacy} must not exist`);
  }
  const source = readFileSync(new URL('../../src/plugin.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\.memory-portal(?!-learning)/);
  assert.doesNotMatch(source, /revokeDisabled|createReviewState|createReviewCoordinator|attachSessionAdapter|createLocalHistoryHandler|store\.mjs/);
  await f.closeTwice();
});

test('dsh/task-models omits legacy extract (tools:[]) and model.mjs keeps only boundedJson', async () => {
  assert.equal(Object.hasOwn(modelModule, 'createExtractor'), false);
  assert.equal(typeof modelModule.boundedJson, 'function');

  const ctx = {
    llm: {
      listProviders: () => [{id: 'p1', name: 'P1'}],
      listModels: async () => [{id: 'm1', name: 'M1'}],
      prepareCall: () => assert.fail('must never prepare legacy extract call'),
    },
    agentDefaultModel: {currentSelection: () => ({provider: 'p1', model: 'm1'})},
  };
  const models = createTaskModels({ctx, getConfig: () => ({})});
  assert.equal(Object.hasOwn(models, 'extract'), false);
  assert.equal(Object.hasOwn(models, 'supportsBeforeDispatch'), false);
  assert.deepEqual(Object.keys(models).sort(), ['catalog', 'resolve', 'resolveForCatalog']);
  const route = await models.resolve({});
  assert.deepEqual(route, {provider: 'p1', model: 'm1'});
});

test('config save and apply RPC forwarding: review-status/history forward, manage accepts only feedback or visibility, zero sync or legacy DB reopen', async t => {
  const f = host(t, {enabled: true, teamEndpoint: 'https://team.invalid/v4'});
  const wsPath = join(f.root, 'ws');
  mkdirSync(wsPath, {recursive: true});
  const wsId = 'native-ws';
  f.services.workspaceRegistry.list = () => [{id: 'native-ws', title: 'WS', path: wsPath, sessionIds: ['s1']}];
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches++;
    throw new Error('no network on config save');
  });
  await plugin.apply(f.ctx, f.entry.options.config);
  await f.settle();

  const guest = {principal: {kind: 'guest'}, signal: new AbortController().signal};
  assert.equal((await f.call('/memory-portal-history', 'history-workspaces', {}, guest)).error.code, 'forbidden');
  assert.equal((await f.call('/memory-portal-memory', 'review-status', {}, guest)).error.code, 'forbidden');

  // Owner forwarding produces a valid RpcReply without locking default A/B slots to unavailable.
  // Without sessionPersistence, a live Line A reviewHandle may return history_unavailable.
  const histReply = await f.call('/memory-portal-history', 'history-workspaces', {});
  assert.equal(typeof histReply.ok, 'boolean');
  if (!histReply.ok) assert.ok(['feature_unavailable', 'history_unavailable'].includes(histReply.error.code), histReply.error.code);
  const statusReply = await f.call('/memory-portal-memory', 'review-status', {workspaceId: wsId});
  assert.equal(typeof statusReply.ok, 'boolean');
  if (!statusReply.ok) assert.equal(statusReply.error.code, 'feature_unavailable');

  for (const legacyCmd of [
    {op: 'learn', card: {}},
    {op: 'correct', cardId: 'c1', card: {}},
    {op: 'observe', cardId: 'c1'},
    {action: 'add'},
    {action: 'observe', target: 'c1'},
    {action: 'link', from: 'c1', to: 'c2'},
  ]) {
    const res = await f.call('/memory-portal-memory', 'manage', {
      domain: 'personal',
      workspaceId: wsId,
      command: legacyCmd,
      confirmed: true,
      expectedRevision: '0',
    });
    assert.equal(res.ok, false, JSON.stringify(legacyCmd));
    assert.equal(res.error.code, 'invalid_operation', JSON.stringify(legacyCmd));
  }

  const boot = (await f.call('/memory-portal-config', 'bootstrap')).value;
  assert.equal(boot.defaults.activeLearning.enabled, true);
  assert.deepEqual(boot.reviewBounds.maxIterations, [1, 50]);
  assert.deepEqual(boot.reviewBounds.maxToolCalls, [1, 150]);
  assert.deepEqual(boot.reviewBounds.timeoutSeconds, [1, 3600]);
  const saveRes = await f.call('/memory-portal-config', 'save', {
    revision: boot.revision,
    config: {
      enabled: true,
      dataDir: f.entry.options.config.dataDir,
      activeLearning: {enabled: false},
      review: {enabled: false, maxIterations: 12, maxToolCalls: 40, timeoutSeconds: 900},
      teamEndpoint: 'https://other.invalid/v4',
      workspaces: {[wsId]: {projectId: 'proj', contributeRemote: false}},
    },
  });
  assert.equal(saveRes.ok, true, JSON.stringify(saveRes));
  assert.equal(fetches, 0);
  assert.equal(existsSync(join(f.entry.options.config.dataDir, 'review-work.sqlite')), false);
  assert.equal(existsSync(join(f.entry.options.config.dataDir, 'review-state.sqlite')), false);
});

test('configuration handler preserves activeLearning and loop bounds with CAS and rejects /v3 endpoint', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mp-f7-cfg-'));
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 20, retryDelay: 100}));
  const entry = {options: {config: {}}};
  const handler = createConfigurationHandler({
    entry,
    environment: {DSH_HOME: root},
    configEditor: {async edit(_e, fn) { entry.options.config = fn(structuredClone(entry.options.config)); }},
  });
  const boot = (await handler('bootstrap', {}, undefined, owner)).value;
  assert.equal(boot.defaults.dataDir, join(root, '.memory-portal-learning-04'));
  assert.deepEqual(boot.defaults.activeLearning, {enabled: true});
  assert.equal(boot.defaults.review.maxIterations, 10);
  assert.equal(boot.defaults.review.maxToolCalls, 30);
  assert.equal(boot.defaults.review.timeoutSeconds, 600);

  const v3 = await handler('save', {revision: boot.revision, config: {teamEndpoint: 'https://team.example/v3'}}, undefined, owner);
  assert.equal(v3.ok, false);
  assert.equal(v3.error.code, 'invalid_configuration');

  for (const bad of [
    {activeLearning: {enabled: 1}},
    {activeLearning: {extra: true}},
    {review: {maxIterations: 0}},
    {review: {maxIterations: 51}},
    {review: {maxToolCalls: 0}},
    {review: {maxToolCalls: 151}},
    {review: {timeoutSeconds: 0}},
    {review: {timeoutSeconds: 3601}},
  ]) {
    const res = await handler('save', {revision: boot.revision, config: bad}, undefined, owner);
    assert.equal(res.error?.code, 'invalid_configuration', JSON.stringify(bad));
  }

  const ok = await handler('save', {
    revision: boot.revision,
    config: {
      teamEndpoint: 'https://team.example/v4',
      activeLearning: {enabled: false},
      review: {enabled: true, maxIterations: 15, maxToolCalls: 45, timeoutSeconds: 1200},
    },
  }, undefined, owner);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(entry.options.config.activeLearning, {enabled: false});
  assert.equal(entry.options.config.review.maxIterations, 15);
  assert.equal(entry.options.config.review.maxToolCalls, 45);
  assert.equal(entry.options.config.review.timeoutSeconds, 1200);
});

test('missing dependencies keep configuration available and never create storage', async t => {
  const f = host(t, {enabled: true});
  delete f.services.tools;
  await plugin.apply(f.ctx, f.entry.options.config);
  await f.settle();
  const boot = (await f.call('/memory-portal-config', 'bootstrap')).value;
  assert.equal(boot.activation.state, 'waiting-dependencies');
  assert.equal(existsSync(f.entry.options.config.dataDir), false);
});

test('origin.mjs and review/scope.mjs have no legacy message-command or work-schema dependencies', () => {
  const originSrc = readFileSync(new URL('../../src/origin.mjs', import.meta.url), 'utf8');
  const scopeSrc = readFileSync(new URL('../../src/review/scope.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(originSrc, /message-command/);
  assert.doesNotMatch(scopeSrc, /work-schema/);
});

test('client configuration.mjs validates /v4 and exposes switches, loop bounds, and sync notice copy', () => {
  const clientSrc = readFileSync(new URL('../../client/configuration.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(clientSrc, /\/v3\b/);
  assert.match(clientSrc, /\/v4/);
  assert.match(clientSrc, /activeLearning/);
  assert.match(clientSrc, /maxIterations/);
  assert.match(clientSrc, /maxToolCalls/);
  assert.match(clientSrc, /timeoutSeconds/);
  assert.match(clientSrc, /可共享记忆在写入时同步、读取发现缺失时异步补传。切换开关或团队地址不会上传记忆。/);
  assert.match(clientSrc, /Shareable memories sync on write and backfill asynchronously when missing on read\. Toggling settings or changing the team endpoint does not upload memories\./);
});

test('manageOwner feedback persists owner_action evidence, syncs shareable feedback to v4 team server, and enforces CAS on feedback and visibility', async t => {
  const {openLedger} = await import('../../src/learning/ledger.mjs');
  const {createSync} = await import('../../src/learning/sync.mjs');
  const {parseReport} = await import('../../src/learning/operations.mjs');
  const {createTeamServer} = await import('../../../team-server/test/support/synthetic-server.mjs');
  const {TeamClient} = await import('../../src/team-client.mjs');

  const f = host(t, {enabled: true, writeEnabled: true, confirmWrites: true});
  const wsPath = join(f.root, 'ws');
  mkdirSync(wsPath, {recursive: true});
  const wsId = 'native-ws';
  const token = 'synthetic-owner-fb-token-123456';
  const server = createTeamServer({dataDir: join(f.root, 'team'), tokens: [token], allowRegistration: false, allowAnonymous: false});
  const {port} = await server.listen();
  const endpoint = `http://127.0.0.1:${port}/v4`;
  const client = new TeamClient({endpoint, token, teamId: 'default', projectId: 'proj-fb'});
  const clock = makeClock(1_700_000_000_000);
  const rawLedger = openLedger({dir: f.entry.options.config.dataDir, clock, embedding: syntheticEmbedding()});
  const rawSync = createSync({
    clock,
    ledger: rawLedger,
    resolveTarget: () => ({
      client,
      endpoint,
      teamId: 'default',
      projectId: 'proj-fb',
      workspaceId: wsId,
      actorId: 'owner',
      targetKey: 'fb-target',
      generation: 'g1',
      bindingFingerprint: 'g1',
      contributeRemote: true,
      writable: true,
    }),
  });
  f.services.workspaceRegistry.list = () => [{id: 'native-ws', title: 'WS', path: wsPath, sessionIds: ['s1']}];
  const session = {id: 's1', header: {id: 's1', cwd: wsPath, version: 4, createdAt: 1, isSeeded: false}};
  const agent = {session, status: 'running', inbox: {nextTurn: [], nextStep: []}};
  f.services.agents = {
    get: id => (id === 's1' ? agent : undefined),
    list: () => [agent],
    currentInitiator: () => agent,
    turnBoundaryOf: () => ({openTurnStartSeq: 0}),
  };
  f.services.sessions = {get: id => (id === 's1' ? session : undefined), flush: async () => {}};
  agent.ctx = {agents: f.services.agents, sessions: f.services.sessions};

  const runtime = plugin.createRuntime(f.ctx, {...f.entry.options.config, teamEndpoint: endpoint, workspaces: {[wsId]: {projectId: 'proj-fb', contributeRemote: true}}}, {
    embedding: syntheticEmbedding(),
    clock,
    ledger: rawLedger,
    sync: rawSync,
  });
  try {
  // Seed a shareable card locally and sync it to the team server first.
  const seedBatch = {
    workspaceId: wsId,
    actorType: 'owner',
    actorId: 'owner',
    key: {kind: 'owner', requestId: 'seed-share-1'},
    operations: [{
      action: 'add',
      shareScope: 'shareable',
      kind: 'fact',
      title: 'Shared rule',
      content: 'Always validate CAS.',
      applicability: 'repo',
      sourceType: 'user_assertion',
      evidence: [{evidenceId: 'ev-seed-1', sourceKind: 'user_assertion', observedAt: 1, excerpt: 'Always validate CAS.'}],
    }],
    summary: 'seed shareable',
  };
  const prepared = await rawLedger.prepare(seedBatch);
  const seeded = rawLedger.commit(seedBatch, {prepared});
  const cardId = seeded.items[0].cardId;
  const ownerGrant = runtime.ports.authorize({purpose: 'owner', peer: owner, workspaceId: wsId, confirmed: true});
  await rawSync.afterCommit(seeded, ownerGrant);

  // Non-owner callers can never use owner_action evidence.
  assert.throws(() => parseReport({
    operations: [{action: 'feedback', target: cardId, verdict: 'support', comment: 'forge', basis: 'user', evidence: [{kind: 'owner', quote: 'forge'}]}],
    summary: 'forge',
  }), {code: 'invalid_evidence'});
  const readGrant = runtime.ports.authorize({purpose: 'read', exec: {agent, signal: runtime.signal}});
  await assert.rejects(runtime.ports.resolveEvidence(readGrant, [{kind: 'owner', quote: 'forge'}]), {code: 'forbidden'});

  // Stale expectedRevision and invalid feedback payloads reject.
  await assert.rejects(runtime.manageOwner({
    domain: 'personal',
    workspaceId: wsId,
    command: {action: 'feedback', target: cardId, verdict: 'verified', comment: 'Confirmed manually.', basis: 'user'},
    confirmed: true,
    expectedRevision: '0',
    peer: owner,
  }), {code: 'revision_conflict'});
  await assert.rejects(runtime.manageOwner({
    domain: 'personal',
    workspaceId: wsId,
    command: {action: 'feedback', target: cardId, verdict: 'support', comment: 'bad', evidence: ['forged']},
    confirmed: true,
    expectedRevision: '1',
    peer: owner,
  }), {code: 'invalid_evidence'});
  await assert.rejects(runtime.manageOwner({
    domain: 'personal',
    workspaceId: wsId,
    command: {action: 'feedback', target: cardId, verdict: 'verified', comment: 'bad', basis: 'execution'},
    confirmed: true,
    expectedRevision: '1',
    peer: owner,
  }), {code: 'invalid_source'});

  // Real manageOwner feedback succeeds end-to-end, writes owner_action evidence, and syncs to v4 team server.
  const receipt = await runtime.manageOwner({
    domain: 'personal',
    workspaceId: wsId,
    command: {action: 'feedback', requestId: 'owner-fb-1', target: cardId, verdict: 'verified', comment: 'Verified in review.', basis: 'user'},
    confirmed: true,
    expectedRevision: '1',
    peer: owner,
  });
  assert.equal(receipt.items[0].local, 'committed');
  assert.equal(receipt.items[0].remote, 'committed', JSON.stringify(receipt.items[0]));
  const evRow = rawLedger.db.prepare("SELECT source_kind, excerpt FROM evidence WHERE source_kind = 'owner_action'").get();
  assert.deepEqual({source_kind: evRow.source_kind, excerpt: evRow.excerpt}, {source_kind: 'owner_action', excerpt: 'Verified in review.'});
  const remoteDetail = await client.detail(cardId);
  assert.ok(JSON.stringify(remoteDetail.items[0]).includes('Verified in review.'), JSON.stringify(remoteDetail));

  // Idempotent retry after clock advances returns replayed:true with unchanged feedback count; modified comment conflicts.
  const feedbackCountBefore = rawLedger.db.prepare('SELECT COUNT(*) AS n FROM feedbacks WHERE card_id = ?').get(cardId).n;
  await clock.advance(5000);
  const replayed = await runtime.manageOwner({
    domain: 'personal',
    workspaceId: wsId,
    command: {action: 'feedback', requestId: 'owner-fb-1', target: cardId, verdict: 'verified', comment: 'Verified in review.', basis: 'user'},
    confirmed: true,
    expectedRevision: '1',
    peer: owner,
  });
  assert.equal(replayed.replayed, true);
  assert.equal(rawLedger.db.prepare('SELECT COUNT(*) AS n FROM feedbacks WHERE card_id = ?').get(cardId).n, feedbackCountBefore);
  await assert.rejects(runtime.manageOwner({
    domain: 'personal',
    workspaceId: wsId,
    command: {action: 'feedback', requestId: 'owner-fb-1', target: cardId, verdict: 'verified', comment: 'Changed comment.', basis: 'user'},
    confirmed: true,
    expectedRevision: '1',
    peer: owner,
  }), {code: 'idempotency_conflict'});

  // visibility requires expectedStateVersion and enforces CAS.
  await assert.rejects(runtime.manageOwner({
    domain: 'personal',
    workspaceId: wsId,
    command: {action: 'visibility', cardId, state: 'blocked'},
    confirmed: true,
    expectedRevision: '2',
    peer: owner,
  }), {code: 'revision_conflict'});
  await assert.rejects(runtime.manageOwner({
    domain: 'personal',
    workspaceId: wsId,
    command: {action: 'visibility', cardId, state: 'blocked', expectedStateVersion: 9},
    confirmed: true,
    expectedRevision: '2',
    peer: owner,
  }), {code: 'revision_conflict'});
  const vis = await runtime.manageOwner({
    domain: 'personal',
    workspaceId: wsId,
    command: {action: 'visibility', cardId, state: 'blocked', expectedStateVersion: 0},
    confirmed: true,
    expectedRevision: '2',
    peer: owner,
  });
  assert.equal(vis.visibility.state, 'blocked');
  assert.equal(vis.visibility.stateVersion, 1);
  } finally {
    await runtime.close();
    await rawSync.close();
    rawLedger.close();
    await server.close();
  }
});

test('/memory-portal-history enforces historyEnabled, sanitizes thrown errors, and rechecks owner and historySignal post-await', async t => {
  // 1. historyEnabled: false fails closed with history_unavailable before calling slot.
  const disabledHost = host(t, {enabled: true, historyEnabled: false});
  await plugin.apply(disabledHost.ctx, disabledHost.entry.options.config);
  await disabledHost.settle();
  assert.equal((await disabledHost.call('/memory-portal-history', 'history-workspaces', {})).error.code, 'history_unavailable');

  // 2. Direct apply test with mocked review-agent slot via createRuntime? Instead mount a custom plugin wrapper
  //    or exercise apply() with empty slot + verify error sanitization & post-await revocation by replacing the
  //    slot on an active runtime through a small loader hook — wait: verify via apply() + mocked active handle
  //    impossible externally, so test apply's historyEnabled + guest + aborted requestSignal + RPC review-status abort.
  const f = host(t, {enabled: true, historyEnabled: true});
  await plugin.apply(f.ctx, f.entry.options.config);
  await f.settle();
  const aborted = new AbortController();
  aborted.abort();
  const res = await f.routes.get('/memory-portal-history')('history-workspaces', {}, aborted.signal, owner);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'request_aborted');

  // Also test sanitizing/recheck logic through the exact createRuntime + history wrapper path using a spy handle.
  const spyHost = host(t, {enabled: true, historyEnabled: true});
  let mode = 'throw';
  const runtime = plugin.createRuntime(spyHost.ctx, spyHost.entry.options.config, {
    embedding: syntheticEmbedding(),
    clock: makeClock(1_700_000_000_000),
    installReview: () => ({
      available: true,
      close: async () => {},
      async status() {
        await runtime.close();
        return {ok: true, value: {stale: true}};
      },
      async history(_ep, _p, _sig, peer) {
        if (mode === 'throw') throw new Error('SECRET_INTERNAL_STACK');
        if (mode === 'guest') { peer.principal.kind = 'guest'; return {ok: true, value: {secret: true}}; }
        if (mode === 'revoke') { runtime.policyChanged(); return {ok: true, value: {stale: true}}; }
        return {ok: true, value: {}};
      },
    }),
  });
  t.after(() => runtime.close());
  const {createHistoryHandler, createMemoryHandler} = await import('../../src/dsh/rpc.mjs');
  const historyHandler = createHistoryHandler({getRuntime: () => runtime, getConfig: () => ({historyEnabled: true}), signal: runtime.signal});
  const errRes = await historyHandler('history-workspaces', {}, new AbortController().signal, {principal: {kind: 'owner'}, signal: new AbortController().signal});
  assert.equal(errRes.ok, false);
  assert.equal(errRes.error.code, 'memory_unavailable');
  assert.doesNotMatch(JSON.stringify(errRes), /SECRET_INTERNAL_STACK/);

  mode = 'guest';
  assert.equal((await historyHandler('history-workspaces', {}, new AbortController().signal, {principal: {kind: 'owner'}, signal: new AbortController().signal})).error.code, 'forbidden');

  mode = 'revoke';
  assert.equal((await historyHandler('history-workspaces', {}, new AbortController().signal, {principal: {kind: 'owner'}, signal: new AbortController().signal})).error.code, 'request_aborted');

  // Verify createMemoryHandler review-status also rejects when runtime.signal aborts during await.
  const memory = createMemoryHandler({getRuntime: () => runtime, activation: () => ({state: 'active'})});
  assert.equal((await memory('review-status', {}, undefined, owner)).error.code, 'request_aborted');
});
