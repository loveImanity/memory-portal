import test from 'node:test';
import assert from 'node:assert/strict';
import {MemoryError} from '../src/domain.mjs';
import {streamStep, toolReply} from '../src/review-agent/stream.mjs';

const CALL_CONFIG_KEYS = ['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens', 'stop'];

function callConfigEquals(a, b) {
  for (const key of ['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens']) {
    if (a?.[key] !== b?.[key]) return false;
  }
  if (a?.stop === undefined || b?.stop === undefined) return a?.stop === b?.stop;
  return Array.isArray(a.stop) && Array.isArray(b.stop)
    && a.stop.length === b.stop.length
    && a.stop.every((value, index) => value === b.stop[index]);
}

function defaultChunks({fragments, finish, replayState, usage, callId = 'call-1', name = 'search_memory'}) {
  const chunks = [{type: 'block-start', index: 0, blockType: 'tool-call'}];
  for (const fragment of fragments) {
    chunks.push({type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: fragment});
  }
  chunks.push({
    type: 'block-end',
    index: 0,
    block: {type: 'tool-call', id: callId, name, arguments: fragments.join('')},
  });
  if (usage !== undefined) chunks.push({type: 'usage', usage});
  chunks.push({
    type: 'finish',
    reason: typeof finish === 'string' ? {kind: finish} : finish,
    ...(replayState === undefined ? {} : {replayState}),
  });
  return chunks;
}

function streamFixture({
  route = {provider: 'portal-fixture', model: 'm-1', maxTokens: 1024, reasoningEffort: 'low'},
  fragments = ['{"query":"构', '建"}'],
  finish = 'tool-calls',
  chunks,
  replayState,
  usage = {inputTokens: 12, outputTokens: 8},
  preparedExtra = {},
  materializedDefaults = {},
  prepareError,
  streamError,
  onChunk,
  onDispose,
  onStreamReturn,
  sameAdapterProviders = ['portal-fixture'],
} = {}) {
  const prepareCalls = [];
  const sent = [];
  const events = [];
  let finishKind = finish;
  let customChunks = chunks;

  const ctx = {
    llm: {
      async prepareCall(config, signal) {
        prepareCalls.push({config, signal});
        if (prepareError) throw prepareError;
        const resolvedConfig = Object.freeze({
          ...Object.fromEntries(CALL_CONFIG_KEYS.filter(k => config[k] !== undefined).map(k => [k, structuredClone(config[k])])),
          ...materializedDefaults,
        });
        let dispatched = false;
        const handle = {
          config: resolvedConfig,
          retryPolicy: Object.freeze({mode: 'normal', maxRetries: 0, retryableCodes: []}),
          adapterDefaults: Object.freeze(Object.fromEntries(Object.keys(materializedDefaults).map(k => [k, true]))),
          ...preparedExtra,
          ...(onDispose ? {dispose: onDispose} : {}),
          stream(options) {
            if (dispatched) throw new Error('INVALID_PREPARED_CALL: reused');
            if (!callConfigEquals(options, resolvedConfig)) throw new Error('INVALID_PREPARED_CALL: config mismatch');
            dispatched = true;
            // Mirror DSH LlmRuntime.forAdapter: keep replayState only when same adapter owns historical provider.
            const projectedMessages = options.messages.map(msg => {
              if (msg.role === 'assistant' && msg.source?.replayState !== undefined && !sameAdapterProviders.includes(msg.source.provider)) {
                return {...msg, source: {kind: 'model', provider: msg.source.provider, model: msg.source.model}};
              }
              return msg;
            });
            sent.push({...options, messages: projectedMessages});
            return (async function* () {
              try {
                if (streamError) throw streamError;
                const list = customChunks ?? defaultChunks({fragments, finish: finishKind, replayState, usage});
                for (let i = 0; i < list.length; i++) {
                  const item = typeof list[i] === 'function' ? await list[i]() : list[i];
                  events.push(item.type);
                  if (onChunk) await onChunk(item, i);
                  yield item;
                }
              } finally {
                if (onStreamReturn) onStreamReturn();
              }
            })();
          },
        };
        return Object.freeze(handle);
      },
    },
  };

  const request = {
    route,
    system: 'Review system prompt',
    messages: [{role: 'user', content: [{type: 'text', text: 'Inspect turn'}]}],
    tools: [{name: 'search_memory', description: 'Search memory', parameters: {type: 'object', properties: {query: {type: 'string'}}}}],
  };

  return {
    ctx,
    request,
    prepareCalls,
    sent,
    events,
    finish(next) { finishKind = next; },
    setChunks(next) { customChunks = next; },
  };
}

test('pi-ai may reserialize JSON without changing arguments', async () => {
  const chunks = defaultChunks({fragments: ['{"b": [1, ', '"\\u0061"], "a": true}'], finish: 'tool-calls'});
  const canonical = '{"a":true,"b":[1,"a"]}';
  chunks.at(-2).block.arguments = canonical;
  const f = streamFixture({chunks});
  const step = await streamStep(f.ctx, f.request);
  assert.equal(step.calls[0].arguments, canonical);
});

test('empty delta IDs are filled by block-end without losing any known ID', async () => {
  for (const id of ['', 'call-1', 'conflict', null]) {
    const chunks = defaultChunks({fragments: ['{', '}'], finish: 'tool-calls'});
    chunks[1].id = id;
    chunks[2].id = '';
    const f = streamFixture({chunks});
    if (id === 'conflict' || id === null) {
      await assert.rejects(streamStep(f.ctx, f.request), {code: 'invalid_model_response'});
    } else {
      assert.equal((await streamStep(f.ctx, f.request)).calls[0].id, 'call-1');
    }
  }
});

test('different JSON values, types, array order or truncated deltas remain invalid', async () => {
  for (const delta of ['{"a":[1,3]}', '{"a":[1,"2"]}', '{"a":[2,1]}', '{"a":[1,2']) {
    const chunks = defaultChunks({fragments: [delta], finish: 'tool-calls'});
    chunks.at(-2).block.arguments = '{"a":[1,2]}';
    const f = streamFixture({chunks});
    await assert.rejects(streamStep(f.ctx, f.request), {code: 'invalid_model_response'});
  }
});

test('argument comparisons reject numeric changes hidden by JS rounding or overflow', async () => {
  for (const [a, b] of [['9007199254740992', '9007199254740993'], ['1e400', '1e999'], ['1.00000000000000001', '1'], ['1e-400', '0']]) {
    const chunks = defaultChunks({fragments: [`{"limit":${a}}`], finish: 'tool-calls'});
    chunks.at(-2).block.arguments = `{"limit":${b}}`;
    const f = streamFixture({chunks});
    await assert.rejects(streamStep(f.ctx, f.request), {code: 'invalid_model_response'});
  }
});

test('equivalent numeric spellings remain valid, distinct from numeric strings', async () => {
  const chunks = defaultChunks({fragments: ['{"limit":0.10e2,"before":-0}'], finish: 'tool-calls'});
  chunks.at(-2).block.arguments = '{"before":0,"limit":10}';
  const f = streamFixture({chunks});
  assert.equal((await streamStep(f.ctx, f.request)).calls[0].arguments, chunks.at(-2).block.arguments);
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return {promise, resolve, reject};
}

test('chunked-call-and-cut-off: reassembles split quotes and Chinese args, isolates sessionId, sets purpose, rejects max-tokens', async () => {
  const f = streamFixture({fragments: ['{"query":"构', '建"}'], finish: 'tool-calls'});
  const s = await streamStep(f.ctx, f.request);
  assert.deepEqual(JSON.parse(s.calls[0].arguments), {query: '构建'});
  assert.equal(Object.hasOwn(f.sent[0], 'sessionId'), false);
  assert.equal(Object.hasOwn(f.prepareCalls[0].config, 'sessionId'), false);
  assert.equal(f.sent[0].purpose, 'memory-portal-review');
  assert.deepEqual(s.usage, {inputTokens: 12, outputTokens: 8});
  assert.equal(s.assistant.role, 'assistant');
  assert.equal(s.assistant.source.kind, 'model');
  assert.equal(s.assistant.source.provider, 'portal-fixture');
  assert.equal(s.assistant.source.model, 'm-1');
  assert.ok(Object.isFrozen(s.assistant));

  f.finish('max-tokens');
  await assert.rejects(streamStep(f.ctx, f.request), {code: 'model_output_incomplete'});
});

test('out-of-order parallel tool calls do not settle early and preserve first-seen block order', async () => {
  const releaseLast = deferred();
  const f = streamFixture({
    chunks: [
      {type: 'block-start', index: 0, blockType: 'tool-call'},
      {type: 'block-start', index: 1, blockType: 'tool-call'},
      {type: 'tool-call-delta', index: 1, id: 'call-b', name: 'read_turn', argumentsDelta: '{"ref":'},
      {type: 'tool-call-delta', index: 0, id: 'call-a', name: 'search_memory', argumentsDelta: '{"query":"测'},
      {type: 'tool-call-delta', index: 1, id: 'call-b', argumentsDelta: '"S1"}'},
      {type: 'block-end', index: 1, block: {type: 'tool-call', id: 'call-b', name: 'read_turn', arguments: '{"ref":"S1"}'}},
      {type: 'tool-call-delta', index: 0, id: 'call-a', argumentsDelta: '试"}'},
      async () => {
        await releaseLast.promise;
        return {type: 'block-end', index: 0, block: {type: 'tool-call', id: 'call-a', name: 'search_memory', arguments: '{"query":"测试"}'}};
      },
      {type: 'finish', reason: {kind: 'tool-calls'}, replayState: {response: {id: 'resp-1'}, blocks: [{sig: 'a'}, {sig: 'b'}]}},
    ],
  });

  let settled = false;
  const promise = streamStep(f.ctx, f.request).then(res => { settled = true; return res; });

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.events.includes('block-end'), true);
  assert.equal(settled, false, 'streamStep must not return when an earlier block-end completes before finish');

  releaseLast.resolve();
  const result = await promise;
  assert.deepEqual(
    result.calls.map(call => ({id: call.id, name: call.name, args: JSON.parse(call.arguments)})),
    [
      {id: 'call-a', name: 'search_memory', args: {query: '测试'}},
      {id: 'call-b', name: 'read_turn', args: {ref: 'S1'}},
    ],
  );
  assert.deepEqual(result.assistant.source.replayState, {response: {id: 'resp-1'}, blocks: [{sig: 'a'}, {sig: 'b'}]});
  assert.equal(result.usage, null);
});

test('non-stop truncation reasons reject model_output_incomplete even when JSON looks valid', async () => {
  for (const reason of [
    {kind: 'max-tokens'},
    {kind: 'length'},
    {kind: 'content-filter'},
    {kind: 'error', failure: {code: 'SERVER', message: 'upstream cut off'}},
  ]) {
    const f = streamFixture({fragments: ['{"query":"ok"}'], finish: reason});
    await assert.rejects(streamStep(f.ctx, f.request), {code: 'model_output_incomplete'}, JSON.stringify(reason));
  }
});

test('malformed, unclosed, missing-finish, duplicate-finish, and bad-call streams reject', async () => {
  const cases = [
    ['missing finish', [
      {type: 'block-start', index: 0, blockType: 'tool-call'},
      {type: 'block-end', index: 0, block: {type: 'tool-call', id: 'c1', name: 'search_memory', arguments: '{"query":"a"}'}},
    ], 'model_output_incomplete'],
    ['duplicate finish', [
      {type: 'block-start', index: 0, blockType: 'text'},
      {type: 'block-end', index: 0, block: {type: 'text', text: 'hi'}},
      {type: 'finish', reason: {kind: 'stop'}},
      {type: 'finish', reason: {kind: 'stop'}},
    ], 'invalid_model_response'],
    ['trailing chunk after finish', [
      {type: 'block-start', index: 0, blockType: 'text'},
      {type: 'block-end', index: 0, block: {type: 'text', text: 'hi'}},
      {type: 'finish', reason: {kind: 'stop'}},
      {type: 'text-delta', index: 0, text: 'late'},
    ], 'invalid_model_response'],
    ['unclosed block', [
      {type: 'block-start', index: 0, blockType: 'tool-call'},
      {type: 'tool-call-delta', index: 0, id: 'c1', name: 'search_memory', argumentsDelta: '{"query":"a"}'},
      {type: 'finish', reason: {kind: 'tool-calls'}},
    ], 'model_output_incomplete'],
    ['unknown block index delta', [
      {type: 'tool-call-delta', index: 9, id: 'c1', name: 'search_memory', argumentsDelta: '{"query":"a"}'},
      {type: 'finish', reason: {kind: 'tool-calls'}},
    ], 'invalid_model_response'],
    ['unknown block index block-end', [
      {type: 'block-end', index: 2, block: {type: 'text', text: 'x'}},
      {type: 'finish', reason: {kind: 'stop'}},
    ], 'invalid_model_response'],
    ['duplicate block-start', [
      {type: 'block-start', index: 0, blockType: 'text'},
      {type: 'block-start', index: 0, blockType: 'text'},
      {type: 'block-end', index: 0, block: {type: 'text', text: ''}},
      {type: 'finish', reason: {kind: 'stop'}},
    ], 'invalid_model_response'],
    ['delta after block-end', [
      {type: 'block-start', index: 0, blockType: 'text'},
      {type: 'block-end', index: 0, block: {type: 'text', text: 'a'}},
      {type: 'text-delta', index: 0, text: 'b'},
      {type: 'finish', reason: {kind: 'stop'}},
    ], 'invalid_model_response'],
    ['mismatched text block-end', [
      {type: 'block-start', index: 0, blockType: 'text'},
      {type: 'text-delta', index: 0, text: 'hello'},
      {type: 'block-end', index: 0, block: {type: 'text', text: 'world'}},
      {type: 'finish', reason: {kind: 'stop'}},
    ], 'invalid_model_response'],
    ['mismatched tool-call block-end arguments', [
      {type: 'block-start', index: 0, blockType: 'tool-call'},
      {type: 'tool-call-delta', index: 0, id: 'c1', name: 'search_memory', argumentsDelta: '{"query":"a'},
      {type: 'block-end', index: 0, block: {type: 'tool-call', id: 'c1', name: 'search_memory', arguments: '{"query":"a"}'}},
      {type: 'finish', reason: {kind: 'tool-calls'}},
    ], 'invalid_model_response'],
    ['missing tool-call id', [
      {type: 'block-start', index: 0, blockType: 'tool-call'},
      {type: 'block-end', index: 0, block: {type: 'tool-call', id: '', name: 'search_memory', arguments: '{}'}},
      {type: 'finish', reason: {kind: 'tool-calls'}},
    ], 'invalid_model_response'],
    ['duplicate tool-call id', [
      {type: 'block-start', index: 0, blockType: 'tool-call'},
      {type: 'block-start', index: 1, blockType: 'tool-call'},
      {type: 'block-end', index: 0, block: {type: 'tool-call', id: 'dup', name: 'search_memory', arguments: '{"query":"a"}'}},
      {type: 'block-end', index: 1, block: {type: 'tool-call', id: 'dup', name: 'read_turn', arguments: '{"ref":"S1"}'}},
      {type: 'finish', reason: {kind: 'tool-calls'}},
    ], 'invalid_model_response'],
    ['tool-calls finish with zero calls', [
      {type: 'block-start', index: 0, blockType: 'text'},
      {type: 'block-end', index: 0, block: {type: 'text', text: 'no tool used'}},
      {type: 'finish', reason: {kind: 'tool-calls'}},
    ], 'model_output_incomplete'],
    ['truncated JSON arguments on tool-calls finish', [
      {type: 'block-start', index: 0, blockType: 'tool-call'},
      {type: 'block-end', index: 0, block: {type: 'tool-call', id: 'c1', name: 'search_memory', arguments: '{"query":"cut'}},
      {type: 'finish', reason: {kind: 'tool-calls'}},
    ], 'model_output_incomplete'],
    ['non-object JSON arguments on tool-calls finish', [
      {type: 'block-start', index: 0, blockType: 'tool-call'},
      {type: 'block-end', index: 0, block: {type: 'tool-call', id: 'c1', name: 'search_memory', arguments: '["not-an-object"]'}},
      {type: 'finish', reason: {kind: 'tool-calls'}},
    ], 'invalid_model_response'],
  ];

  for (const [label, chunks, expectedCode] of cases) {
    const f = streamFixture({chunks});
    await assert.rejects(streamStep(f.ctx, f.request), {code: expectedCode}, label);
  }
});

test('plain text stop returns empty calls and unknown usage remains null without fabricating zero', async () => {
  const f = streamFixture({
    chunks: [
      {type: 'block-start', index: 0, blockType: 'text'},
      {type: 'text-delta', index: 0, text: 'Plain text only'},
      {type: 'block-end', index: 0, block: {type: 'text', text: 'Plain text only'}},
      {type: 'finish', reason: {kind: 'stop'}},
    ],
  });
  const s = await streamStep(f.ctx, f.request);
  assert.deepEqual(s.calls, []);
  assert.equal(s.usage, null);
  assert.deepEqual(s.assistant.content, [{type: 'text', text: 'Plain text only'}]);

  const partial = streamFixture({usage: {inputTokens: 17}});
  const s2 = await streamStep(partial.ctx, partial.request);
  assert.deepEqual(s2.usage, {inputTokens: 17, outputTokens: null});

  const zero = streamFixture({usage: {inputTokens: 0, outputTokens: 0}});
  const s3 = await streamStep(zero.ctx, zero.request);
  assert.deepEqual(s3.usage, {inputTokens: 0, outputTokens: 0});
});

test('same-provider multi-step assistant and toolReply preserve callId and replay fields', async () => {
  const step1 = streamFixture({
    chunks: [
      {type: 'block-start', index: 0, blockType: 'reasoning'},
      {type: 'reasoning-delta', index: 0, text: 'Need to check turn'},
      {type: 'block-end', index: 0, block: {type: 'reasoning', text: 'Need to check turn', thoughtSignature: 'sig-r0'}},
      {type: 'block-start', index: 1, blockType: 'tool-call'},
      {type: 'tool-call-delta', index: 1, id: 'call-99', name: 'search_memory', argumentsDelta: '{"query":"auth"}'},
      {type: 'block-end', index: 1, block: {type: 'tool-call', id: 'call-99', name: 'search_memory', arguments: '{"query":"auth"}', thoughtSignature: 'sig-tc1'}},
      {type: 'finish', reason: {kind: 'tool-calls'}, replayState: {response: {nativeId: 'rsp-99'}, blocks: [{r: 0}, {r: 1}]}},
    ],
  });
  const r1 = await streamStep(step1.ctx, step1.request);
  const reply = toolReply(r1.calls[0].id, '{"items":[]}');
  const errReply = toolReply('call-err', 'tool failed', true);

  assert.equal(reply.role, 'tool');
  assert.equal(reply.toolCallId, 'call-99');
  assert.deepEqual(reply.source, {kind: 'tool', callId: 'call-99'});
  assert.deepEqual(reply.content, [{type: 'text', text: '{"items":[]}'}]);
  assert.equal(reply.isError, false);
  assert.equal(typeof reply.id, 'string');
  assert.ok(reply.id.length > 0);
  assert.ok(Object.isFrozen(reply));
  assert.equal(errReply.isError, true);

  const step2 = streamFixture({
    chunks: [
      {type: 'block-start', index: 0, blockType: 'text'},
      {type: 'block-end', index: 0, block: {type: 'text', text: 'Done'}},
      {type: 'finish', reason: {kind: 'stop'}},
    ],
  });
  await streamStep(step2.ctx, {
    ...step2.request,
    messages: [...step2.request.messages, r1.assistant, reply],
  });
  const replayedAssistant = step2.sent[0].messages[1];
  const replayedTool = step2.sent[0].messages[2];
  assert.deepEqual(replayedAssistant.source.replayState, {response: {nativeId: 'rsp-99'}, blocks: [{r: 0}, {r: 1}]});
  assert.equal(replayedAssistant.content[0].thoughtSignature, 'sig-r0');
  assert.equal(replayedAssistant.content[1].thoughtSignature, 'sig-tc1');
  assert.equal(replayedTool.toolCallId, 'call-99');
  assert.equal(replayedTool.source.callId, 'call-99');

  // Mismatched replayState.blocks length is dropped cleanly to align with DSH BlockAssembler.
  const mismatch = streamFixture({
    fragments: ['{"query":"ok"}'],
    replayState: {response: {id: 'x'}, blocks: [{a: 1}, {b: 2}]},
  });
  const rMismatch = await streamStep(mismatch.ctx, mismatch.request);
  assert.equal(Object.hasOwn(rMismatch.assistant.source, 'replayState'), false);
});

test('prepareCall strips accidental sessionId, sends materialized defaults, checks capability, and disposes handle', async () => {
  let disposed = 0;
  const f = streamFixture({
    route: {provider: 'portal-fixture', model: 'm-1', sessionId: 'main-session-secret', stop: ['END']},
    materializedDefaults: {maxTokens: 2048, reasoningEffort: 'medium'},
    onDispose: async () => { disposed += 1; },
  });
  await streamStep(f.ctx, f.request);
  assert.equal(Object.hasOwn(f.prepareCalls[0].config, 'sessionId'), false);
  assert.equal(Object.hasOwn(f.sent[0], 'sessionId'), false);
  assert.equal(f.sent[0].maxTokens, 2048);
  assert.equal(f.sent[0].reasoningEffort, 'medium');
  assert.deepEqual(f.sent[0].stop, ['END']);
  assert.equal(disposed, 1);

  const unsupported = streamFixture({preparedExtra: {supportsToolCalls: false}});
  await assert.rejects(streamStep(unsupported.ctx, unsupported.request), {code: 'unsupported_tools'});

  const unsupportedErr = streamFixture({
    chunks: [{type: 'finish', reason: {kind: 'error', failure: {code: 'UNSUPPORTED_OPTION', message: 'model does not support tool calls'}}}],
  });
  await assert.rejects(streamStep(unsupportedErr.ctx, unsupportedErr.request), {code: 'unsupported_tools'});

  const errorEvent = streamFixture({
    chunks: [{type: 'error', failure: {code: 'unsupported_tools', message: 'no tools'}}],
  });
  await assert.rejects(streamStep(errorEvent.ctx, errorEvent.request), {code: 'unsupported_tools'});
});

test('abort signal and assertCurrent cancel promptly without starting another request', async () => {
  const controller = new AbortController();
  let returned = 0;
  const f = streamFixture({
    onChunk: (_, index) => { if (index === 0) controller.abort(); },
    onStreamReturn: () => { returned += 1; },
  });
  await assert.rejects(streamStep(f.ctx, {...f.request, signal: controller.signal}), {code: 'request_aborted'});
  assert.equal(f.sent.length, 1);
  assert.equal(returned, 1);

  const finishAborted = streamFixture({
    chunks: [{type: 'finish', reason: {kind: 'aborted', failure: {code: 'ABORTED', message: 'cancelled'}}}],
  });
  await assert.rejects(streamStep(finishAborted.ctx, finishAborted.request), {code: 'request_aborted'});

  const preAborted = new AbortController();
  preAborted.abort();
  const fPre = streamFixture();
  await assert.rejects(streamStep(fPre.ctx, {...fPre.request, signal: preAborted.signal}), {code: 'request_aborted'});
  assert.equal(fPre.prepareCalls.length, 0);

  let checks = 0;
  const fStale = streamFixture();
  await assert.rejects(
    streamStep(fStale.ctx, {
      ...fStale.request,
      assertCurrent: () => {
        checks += 1;
        if (checks >= 2) throw new MemoryError('scope_changed');
      },
    }),
    {code: 'scope_changed'},
  );
  assert.equal(fStale.sent.length, 0);

  let midChecks = 0;
  let midReturned = 0;
  const fStaleMid = streamFixture({onStreamReturn: () => { midReturned += 1; }});
  await assert.rejects(
    streamStep(fStaleMid.ctx, {
      ...fStaleMid.request,
      assertCurrent: () => {
        midChecks += 1;
        if (midChecks >= 4) throw new MemoryError('scope_changed');
      },
    }),
    {code: 'scope_changed'},
  );
  assert.equal(fStaleMid.sent.length, 1);
  assert.equal(midReturned, 1);
});

test('hung stream rejects immediately when signal aborts', async () => {
  const controller = new AbortController();
  const f = streamFixture({
    chunks: [() => new Promise(() => {})],
  });
  const pending = streamStep(f.ctx, {...f.request, signal: controller.signal});
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, {code: 'request_aborted'});
});
