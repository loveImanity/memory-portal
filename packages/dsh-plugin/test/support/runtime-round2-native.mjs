import test from 'node:test';
import assert from 'node:assert/strict';
import {Context} from '@deepseek-ai/cordis';
import * as plugin from '../../src/plugin.mjs';
import {host, owner} from './native-host.mjs';
import {syntheticEmbedding} from './synthetic-embedding.mjs';
import {makeClock} from './learning-clock.mjs';
import {tick} from './review.mjs';

const emit = (f, event, ...args) => {
  for (const fn of f.listeners.get(event) ?? []) fn(...args);
};

test('I3 historySignal aborts on relevant provider credentials update and leaves unrelated updates alive', async t => {
  const f = host(t, {enabled: true, extractionModel: {provider: 'session-provider', model: 'model'}});
  f.services.llm = {
    listProviders: () => [{id: 'session-provider'}, {id: 'other-provider'}],
    listConfigurableProviders: () => [{
      provider: 'session-provider',
      settingsNs: 'model-owner',
      settingsPath: ['providers', 'session-provider'],
      nativeAuth: {env: ['SESSION_KEY'], oauth: true},
    }],
  };
  const runtime = plugin.createRuntime(f.ctx, f.entry.options.config, {
    embedding: syntheticEmbedding(),
    clock: makeClock(1_700_000_000_000),
  });
  try {
    const first = runtime.historySignal();
    assert.equal(first.aborted, false);
    emit(f, 'credentials/record-updated', 'llm-pi-ai/other-provider');
    assert.equal(first.aborted, false);

    emit(f, 'credentials/record-updated', 'llm-pi-ai/session-provider');
    assert.equal(first.aborted, true);

    const second = runtime.historySignal();
    assert.equal(second.aborted, false);
    emit(f, 'credentials/reference-updated', 'SESSION_KEY');
    assert.equal(second.aborted, true);
  } finally {
    await runtime.close();
  }
});

for (const unmapped of [false, true]) {
  test(`I3 sibling volatile update (${unmapped ? 'mixed unknown' : 'known'} ownership) aborts historySignal without firing ordinary sibling`, async t => {
    const f = host(t, {enabled: true, extractionModel: {provider: 'session-provider', model: 'model'}});
    const ctx = new Context();
    const sessionMetadata = {
      provider: 'session-provider',
      settingsNs: 'model-owner',
      settingsPath: ['providers', 'session-provider'],
      nativeAuth: {env: ['SESSION_KEY']},
    };
    const llm = {
      listProviders: () => [{id: 'session-provider'}],
      listConfigurableProviders: () => (unmapped ? [] : [sessionMetadata]),
    };
    let providerContext;
    let ordinaryObserved = 0;
    for (const [name, service] of Object.entries(f.services)) {
      if (name !== 'llm') ctx.provide(name, service);
    }
    const provider = ctx.plugin({
      name: 'synthetic-model-provider',
      apply(scope) {
        providerContext = scope;
        Object.defineProperty(scope.fiber, 'entry', {value: {options: {id: 'model-owner'}}});
        scope.provide('llm', llm);
      },
    });
    await provider;
    const runtime = plugin.createRuntime(ctx, f.entry.options.config, {
      embedding: syntheticEmbedding(),
      clock: makeClock(1_700_000_000_000),
    });
    for (let i = 0; i < 10; i++) await tick();
    ctx.on('loader/volatile-update', () => { ordinaryObserved++; });
    try {
      const sig = runtime.historySignal();
      assert.equal(sig.aborted, false);
      const self = Object.create(providerContext);
      self[Context.filter] = listener => listener.fiber === providerContext.fiber;
      providerContext.emit(self, 'loader/volatile-update', [['providers']]);
      assert.equal(ordinaryObserved, 0);
      assert.equal(sig.aborted, true);
      assert.equal(owner.principal.kind, 'owner');
    } finally {
      await runtime.close();
      await provider.dispose();
    }
  });
}
