import {registryFor} from './registry.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {Context} from '@deepseek-ai/cordis';
import * as plugin from '../../src/plugin.mjs';
import {host, owner} from './native-host.mjs';
import {tick} from './review.mjs';

const emitNative = (f, name, ...args) => {
  for (const fn of f.listeners.get(name) ?? []) fn(...args);
};

test('installed Cordis inject Fiber lifetimes mount and clean native public registrations', async t => {
  const f = host(t, {enabled: true});
  const wsPath = join(f.root, 'ws');
  mkdirSync(wsPath, {recursive: true});
  const wsId = 'ws-native';
  const ctx = new Context();
  const routes = new Map();
  const defs = new Map();
  ctx.provide('connection', {rpc: {handle: (channel, handler) => { routes.set(channel, handler); return async () => routes.delete(channel); }}});
  ctx.provide('webServer', {});
  ctx.provide('workspaceRegistry', registryFor(()=>[{id:'ws-native',title:'WS',sessionIds:[]}]));
  ctx.provide('tools', {register: def => { defs.set(def.name, def); return () => defs.delete(def.name); }});
  const fiber = ctx.plugin({...plugin, apply(scope, config) { Object.defineProperty(scope.fiber, 'entry', {value: f.entry}); plugin.apply(scope, config); }}, f.entry.options.config);
  await fiber;
  for (let i = 0; i < 10; i++) await tick();
  t.after(() => fiber.dispose());
  assert.equal(routes.size, 3);
  for (const name of ['memory_portal_search', 'memory_portal_detail', 'memory_portal_evidence']) {
    assert.equal(defs.has(name), true, `missing baseline read tool ${name}`);
  }
  assert.equal((await routes.get('/memory-portal-memory')('read', {domain: 'personal', workspaceId: wsId, operation: 'search', input: {query: ''}}, undefined, owner)).ok, true);
  const statusRes = await routes.get('/memory-portal-memory')('review-status', {workspaceId: wsId}, undefined, owner);
  assert.equal(typeof statusRes.ok, 'boolean');
  if (!statusRes.ok) assert.equal(statusRes.error.code, 'feature_unavailable');
  const histRes = await routes.get('/memory-portal-history')('history-workspaces', {}, undefined, owner);
  assert.equal(typeof histRes.ok, 'boolean');
  if (!histRes.ok) assert.ok(['feature_unavailable', 'history_unavailable'].includes(histRes.error.code), histRes.error.code);
  await fiber.dispose();
  assert.equal(routes.size, 0);
  assert.equal(defs.size, 0);
});

test('guests are denied on all native RPC channels before slot forwarding', async t => {
  const f = host(t, {enabled: true});
  await plugin.apply(f.ctx, f.entry.options.config);
  await f.settle();
  const guest = {principal: {kind: 'guest'}, signal: new AbortController().signal};
  for (const [channel, ep] of [
    ['/memory-portal-config', 'bootstrap'],
    ['/memory-portal-history', 'history-workspaces'],
    ['/memory-portal-memory', 'review-status'],
  ]) {
    assert.equal((await f.call(channel, ep, {}, guest)).error.code, 'forbidden');
  }
});

test('persistent history dependency withdrawal invalidates historySignal while keeping personal reads available', async t => {
  const f = host(t, {enabled: true, extractionModel: {provider: 'fake', model: 'fixed'}});
  const wsPath = join(f.root, 'ws');
  mkdirSync(wsPath, {recursive: true});
  f.services.workspaceRegistry.list = () => [{id: 'ws-native', title: 'WS', path: wsPath, sessionIds: []}];
  f.services.sessionPersistence = {list: async () => [], stat: async () => undefined, open: async () => { throw new Error('unused'); }};
  const runtime = plugin.createRuntime(f.ctx, f.entry.options.config);
  try {
    await f.settle();
    const before = runtime.historySignal();
    assert.equal(before.aborted, false);
    delete f.services.sessionPersistence;
    await f.settle();
    assert.equal(before.aborted, true);
    const afterWithdraw = runtime.historySignal();
    assert.equal(afterWithdraw.aborted, false);
    const ctx = runtime.authority.forOwner(owner).atWorkspace('ws-native');
    const read = await runtime.service.read('personal', 'search', {query: ''}, ctx);
    assert.deepEqual(read.items, []);
    f.services.sessionPersistence = {list: async () => [], stat: async () => undefined, open: async () => { throw new Error('unused'); }};
    await f.settle();
    assert.equal(afterWithdraw.aborted, true);
  } finally {
    await runtime.close();
  }
});

test('credential and adapter notifications revoke historySignal selectively', async t => {
  const {createTeamAccess} = await import('../../src/team-credentials.mjs');
  const f = host(t, {enabled: true, teamEndpoint: 'https://team.invalid/v4', extractionModel: {provider: 'fake', model: 'fixed'}});
  let record;
  f.services.llm = {
    listProviders: () => [{id: 'fake'}],
    listConfigurableProviders: () => [{provider: 'fake', settingsNs: 'fake-models', settingsPath: ['providers', 'fake'], nativeAuth: {env: ['NATIVE_MODEL_KEY'], oauth: false}}],
  };
  f.services.settings = {describe: () => [{ns: 'fake-models', value: {providers: {fake: {apiKeyEnv: 'CONFIGURED_MODEL_KEY'}}}}]};
  f.services.credentials = {
    readRecord: async () => record,
    async modifyRecord(key, fn) {
      const next = await fn(record);
      if (next !== undefined) {
        record = next;
        emitNative(f, 'credentials/record-updated', key);
      }
      return record;
    },
  };
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === 'https://team.invalid/v4/access') return Response.json({ok: true, anonymous: false});
    assert.equal(url, 'https://team.invalid/v4/register');
    return Response.json({ok: true, token: 'synthetic-registration-token-123456'}, {status: 201});
  });

  const teamCredentials = createTeamAccess({credentials: () => f.services.credentials, signal: new AbortController().signal});
  const runtime = plugin.createRuntime(f.ctx, f.entry.options.config, {teamCredentials});
  try {
    await f.settle();
    const sig0 = runtime.historySignal();
    assert.equal(sig0.aborted, false);

    // Unrelated credential notifications do not revoke historySignal.
    emitNative(f, 'credentials/record-updated', 'unrelated/access');
    emitNative(f, 'credentials/reference-updated', 'UNRELATED_KEY');
    assert.equal(sig0.aborted, false);

    // Own initial provisioning notification does not revoke historySignal.
    await teamCredentials.provision('https://team.invalid/v4');
    assert.equal(sig0.aborted, false);

    // Manual token replacement revokes historySignal.
    await teamCredentials.save('https://team.invalid/v4', 'synthetic-manual-replacement-123456');
    assert.equal(sig0.aborted, true);

    // Adapter topology update revokes historySignal.
    const sig1 = runtime.historySignal();
    assert.equal(sig1.aborted, false);
    emitNative(f, 'llm/adapters-updated');
    assert.equal(sig1.aborted, true);

    // Configured model credential reference update revokes historySignal.
    const sig2 = runtime.historySignal();
    assert.equal(sig2.aborted, false);
    emitNative(f, 'credentials/reference-updated', 'CONFIGURED_MODEL_KEY');
    assert.equal(sig2.aborted, true);
  } finally {
    await runtime.close();
  }
});
