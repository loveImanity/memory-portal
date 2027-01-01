import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, writeFileSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import * as plugin from '../../src/plugin.mjs';
import {host, owner} from './native-host.mjs';
import {syntheticEmbedding} from './synthetic-embedding.mjs';
import {makeClock} from './learning-clock.mjs';

test('Config defaults are standalone v4 learning defaults with strict integer bounds', () => {
  const config = plugin.Config({});
  assert.equal(config.enabled, false);
  assert.equal(config.originalTool, false);
  assert.equal(config.historyEnabled, true);
  assert.equal(config.writeEnabled, true);
  assert.equal(config.confirmWrites, false);
  assert.deepEqual(config.activeLearning, {enabled: true});
  assert.equal(config.review.enabled, true);
  assert.equal(config.review.maxIterations, 10);
  assert.equal(config.review.maxToolCalls, 30);
  assert.equal(config.review.timeoutSeconds, 600);
  assert.equal(config.review.maxTokens, 16384);
  assert.deepEqual(config.extractionContext, {previousTurns: 5, maxTokens: 4096});
  assert.deepEqual(config.semanticRetrieval, {personal: true, team: true, threshold: 0.74});
  assert.equal(plugin.Config({semanticRetrieval: {threshold: 0.8}}).semanticRetrieval.threshold, 0.8);
  for (const value of [127, 32769, 1.5]) assert.throws(() => plugin.Config({review: {maxTokens: value}}));
  for (const value of [0, 51, 1.5]) assert.throws(() => plugin.Config({review: {maxIterations: value}}));
  for (const value of [0, 151, 1.5]) assert.throws(() => plugin.Config({review: {maxToolCalls: value}}));
  for (const value of [0, 3601, 1.5]) assert.throws(() => plugin.Config({review: {timeoutSeconds: value}}));
  for (const value of [{previousTurns: 21}, {maxTokens: 32769}]) assert.throws(() => plugin.Config({extractionContext: value}));
  assert.equal(plugin.name, 'memory-portal');
  assert.deepEqual(plugin.inject, []);
});

test('disabled plugin always registers settings but creates no storage, models, native capture or network', async t => {
  const f = host(t, {enabled: false});
  f.services.llm = new Proxy({}, {get() { assert.fail('disabled llm work'); }});
  await plugin.apply(f.ctx, f.entry.options.config);
  await f.settle();
  assert.deepEqual([...f.routes.keys()].sort(), ['/memory-portal-config', '/memory-portal-history', '/memory-portal-memory']);
  assert.equal(f.tools.size, 0);
  assert.equal(existsSync(join(f.root, 'data')), false);
  assert.equal((await f.call('/memory-portal-config', 'bootstrap')).value.activation.state, 'disabled');
  assert.equal((await f.call('/memory-portal-history', 'history-workspaces')).error.code, 'feature_unavailable');
  assert.equal((await f.call('/memory-portal-memory', 'review-status')).error.code, 'feature_unavailable');
  assert.equal(existsSync(join(f.root, 'data')), false);
  for (const channel of f.routes.keys()) {
    assert.equal((await f.call(channel, 'bootstrap', {}, {principal: {kind: 'guest'}})).error.code, 'forbidden');
  }
  const saved = f.routes.get('/memory-portal-config');
  await f.ctx.dispose();
  assert.equal(f.routes.size, 0);
  assert.equal((await saved('bootstrap', {}, undefined, owner)).error.code, 'request_aborted');
});

test('missing dependencies keep settings available; later activation enables model-free lexical reads and unregisters on loss', async t => {
  const f = host(t, {enabled: true});
  delete f.services.tools;
  await plugin.apply(f.ctx, f.entry.options.config);
  await f.settle();
  assert.equal((await f.call('/memory-portal-config', 'bootstrap')).value.activation.state, 'waiting-dependencies');
  assert.equal(existsSync(join(f.root, 'data')), false);
  f.services.tools = {register: def => { f.tools.set(def.name, def); return () => f.tools.delete(def.name); }};
  await f.settle();
  assert.equal((await f.call('/memory-portal-config', 'bootstrap')).value.activation.state, 'active');
  for (const name of ['memory_portal_search', 'memory_portal_detail', 'memory_portal_evidence']) {
    assert.equal(f.tools.has(name), true, `missing baseline read tool ${name}`);
  }
  const wsPath = join(f.root, 'ws');
  mkdirSync(wsPath, {recursive: true});
  f.services.workspaceRegistry.list = () => [{id: 'native', title: 'WS', path: wsPath, sessionIds: []}];
  const r = await f.call('/memory-portal-memory', 'read', {domain: 'personal', workspaceId: 'native', operation: 'search', input: {query: ''}});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.value.value, []);
  assert.equal(existsSync(join(f.root, 'data', 'review-state.sqlite')), false);
  assert.equal(existsSync(join(f.root, 'data', 'review-work.sqlite')), false);
  delete f.services.tools;
  await f.settle();
  assert.equal(f.tools.size, 0);
  assert.equal((await f.call('/memory-portal-config', 'bootstrap')).value.activation.state, 'waiting-dependencies');
});

test('legacy failed activation preserves bytes and owner can save confirmed fresh directory then reload', async t => {
  const f = host(t, {enabled: true});
  const dir=join(f.entry.options.config.dataDir,'.memory-portal-learning-04');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir, 'personal.sqlite'), 'legacy');
  await plugin.apply(f.ctx, f.entry.options.config);
  await f.settle();
  const boot = (await f.call('/memory-portal-config', 'bootstrap')).value;
  assert.equal(boot.activation.state, 'failed');
  assert.equal(boot.canSave, true);
  assert.equal(readFileSync(join(dir, 'personal.sqlite'), 'utf8'), 'legacy');
  const fresh = join(f.root, 'fresh');
  assert.equal((await f.call('/memory-portal-config', 'save', {revision: boot.revision, config: {enabled: true, dataDir: fresh}, confirmedDataDir: join(fresh,'.memory-portal-learning-04')})).ok, true);
  assert.equal(existsSync(fresh), false);
});

test('runtime wires learning ports and isolated feature slots once; policy changes invalidate sync and cleanup removes all listeners', async t => {
  const f = host(t, {enabled: true});
  let reviewClosed = 0;
  let activeClosed = 0;
  const runtime = plugin.createRuntime(f.ctx, f.entry.options.config, {
    embedding: syntheticEmbedding(),
    clock: makeClock(1_700_000_000_000),
    installReview: () => ({
      available: false,
      history: async () => ({ok: false, error: {code: 'feature_unavailable', message: 'off', details: {}}}),
      status: async () => ({ok: false, error: {code: 'feature_unavailable', message: 'off', details: {}}}),
      async close() { reviewClosed++; },
    }),
    installActiveLearning: () => ({
      available: false,
      async close() { activeClosed++; },
    }),
  });
  const beforeAbort = runtime.historySignal();
  assert.equal(beforeAbort.aborted, false);
  for (const fn of f.listeners.get('domain/changed') ?? []) fn({domain: 'workspace', table: 'workspaces', operation: 'put'});
  assert.equal(beforeAbort.aborted, true);
  await runtime.close();
  await runtime.close();
  assert.equal(reviewClosed, 1);
  assert.equal(activeClosed, 1);
  assert.equal(f.tools.size + [...f.listeners.values()].reduce((n, set) => n + set.size, 0), 0);
});

test('configuration save cannot deadlock on its own editor-driven reload', async t => {
  const f = host(t, {enabled: false});
  f.services.configEditor = {async edit(e, change) { e.options.config = change(e.options.config); await f.ctx.dispose(); }};
  await plugin.apply(f.ctx, f.entry.options.config);
  await f.settle();
  const boot = (await f.call('/memory-portal-config', 'bootstrap')).value;
  const result = await Promise.race([
    f.call('/memory-portal-config', 'save', {revision: boot.revision, config: {enabled: false, dataDir: boot.config.dataDir, historyEnabled: false}}),
    new Promise(resolve => setTimeout(() => resolve('deadlock'), 500)),
  ]);
  assert.notEqual(result, 'deadlock');
  assert.equal(result.ok, true);
});

test('pending model directory RPC settles safely on disposal even when provider ignores cancellation', async t => {
  const f = host(t, {enabled: false});
  let began;
  const started = new Promise(r => began = r);
  f.services.llm = {listProviders: () => [{id: 'fake'}], listModels: () => { began(); return new Promise(() => {}); }};
  await plugin.apply(f.ctx, f.entry.options.config);
  await f.settle();
  const work = f.call('/memory-portal-config', 'models');
  await started;
  await f.ctx.dispose();
  assert.equal((await work).error.code, 'request_aborted');
  assert.equal(existsSync(join(f.root, 'data')), false);
});
