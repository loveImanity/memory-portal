import {registryFor} from './support/registry.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createTaskModels} from '../src/dsh/task-models.mjs';

function fixture({config = {}} = {}) {
  let selection = {provider: 'session', model: 's', reasoningEffort: 'high'};
  const agent = {session: {id: 's1', header: {cwd: process.cwd()}}, model: {current: () => selection}};
  const ctx = {workspaceRegistry:registryFor(()=>[{id:'native',sessionIds:['s1']}]),
    agents: {get: id => (id === 's1' ? agent : undefined)},
    agentDefaultModel: {currentSelection: () => ({provider: 'default', model: 'd'})},
    llm: {
      listProviders: () => ['fixed', 'session', 'default'].map(id => ({id, name: id})),
      listModels: async provider => [{provider, id: 'model', name: 'Model'}],
      prepareCall: () => assert.fail('legacy extract dispatch must be unreachable'),
    },
  };
  const models = createTaskModels({ctx, getConfig: () => config});
  const request = {sessionId: 's1', workspaceId:'native'};
  return {models, ctx, config, request, setSelection: v => { selection = v; }};
}

test('createTaskModels exposes only catalog, resolve, and resolveForCatalog (no legacy extract)', () => {
  const f = fixture();
  assert.deepEqual(Object.keys(f.models).sort(), ['catalog', 'resolve', 'resolveForCatalog']);
  assert.equal(Object.hasOwn(f.models, 'extract'), false);
  assert.equal(Object.hasOwn(f.models, 'supportsBeforeDispatch'), false);
});

test('fixed route beats exact session; resolved route stays pinned and unrelated agents fall back to DSH default', async () => {
  const fixed = fixture({config: {extractionModel: {provider: 'fixed', model: 'f'}}});
  assert.deepEqual(await fixed.models.resolve(fixed.request), {provider: 'fixed', model: 'f'});
  assert.deepEqual(await fixed.models.resolveForCatalog(fixed.request), {provider: 'fixed', model: 'f', source: 'fixed'});

  const f = fixture();
  const pin = await f.models.resolve(f.request);
  assert.equal(pin.provider, 'session');
  f.setSelection({provider: 'fixed', model: 'new'});
  assert.equal(await f.models.resolve({...f.request, modelOverride: pin}), pin);
  assert.equal((await f.models.resolve({...f.request, sessionId: 'unrelated'})).provider, 'default');
  assert.deepEqual(await f.models.resolve({workspaceId:'native'}), {provider: 'default', model: 'd'});
  delete f.ctx.agentDefaultModel;
  await assert.rejects(f.models.resolve({...f.request, sessionId: 'unrelated'}), /model_unavailable/);
});

test('catalog uses registered routes; missing adapter fails closed', async () => {
  const f = fixture();
  assert.equal((await f.models.catalog({provider: 'fixed'}))[0].provider, 'fixed');
  f.config.extractionModel = {provider: 'missing', model: 'm'};
  await assert.rejects(f.models.resolve(f.request), /model_unavailable/);
});

test('maxTokens and reasoningEffort validation and route pin invalidation', async () => {
  for (const cap of [127, 32769, 128.5, NaN]) {
    const f = fixture({config: {review: {maxTokens: cap}}});
    await assert.rejects(f.models.resolve(f.request), /invalid_max_tokens/);
  }
  const badEffort = fixture({config: {review: {reasoningEffort: 'bogus'}}});
  await assert.rejects(badEffort.models.resolve(badEffort.request), /invalid_reasoning_effort/);

  const f = fixture();
  const pin = await f.models.resolve(f.request);
  f.config.extractionModel = {provider: 'fixed', model: 'new'};
  await assert.rejects(f.models.resolve({...f.request, modelOverride: pin}), /model_changed/);

  const f2 = fixture({config: {review: {reasoningEffort: 'medium'}}});
  const pin2 = await f2.models.resolve(f2.request);
  f2.config.review = {reasoningEffort: 'low'};
  await assert.rejects(f2.models.resolve({...f2.request, modelOverride: pin2}), /model_changed/);
});

test('resolveForCatalog returns provenance for fixed, session, and dsh-default routes', async () => {
  const f = fixture();
  assert.deepEqual(await f.models.resolveForCatalog({sessionId: 's1'}), {provider: 'session', model: 's', source: 'session'});
  assert.deepEqual(await f.models.resolveForCatalog({sessionId: 'other'}), {provider: 'default', model: 'd', source: 'dsh-default'});
});
