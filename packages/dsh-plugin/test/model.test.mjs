import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as model from '../src/model.mjs';

test('model.mjs retains only boundedJson and retires legacy createExtractor', () => {
  assert.equal(typeof model.boundedJson, 'function');
  assert.equal(Object.hasOwn(model, 'createExtractor'), false);
});

test('boundedJson parses valid bounded JSON payloads', async () => {
  const res = new Response(JSON.stringify({ok: true, value: 42}));
  assert.deepEqual(await model.boundedJson(res), {ok: true, value: 42});
});

test('boundedJson rejects oversized, empty, and malformed responses and cancels overflowing stream', async () => {
  let cancelled = false;
  const big = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(() => model.boundedJson({body: big}, 512), /response_too_large/);
  assert.equal(cancelled, true);

  await assert.rejects(() => model.boundedJson({body: null}), /empty_response/);
  await assert.rejects(() => model.boundedJson(new Response('{bad')), /invalid_json/);
});
