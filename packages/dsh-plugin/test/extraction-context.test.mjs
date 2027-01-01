import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXTRACTION_CONTEXT_BOUNDS,
  EXTRACTION_CONTEXT_DEFAULTS,
  estimateContextTokens,
  normalizeExtractionContext,
  selectExtractionContext,
} from '../src/extraction-context.mjs';

const turn = (number, user, assistant) => ({
  turn: number,
  messages: [
    ...(user === undefined ? [] : [{role: 'user', text: user}]),
    ...(assistant === undefined ? [] : [{role: 'assistant', text: assistant}]),
  ],
});

test('extraction context defaults to five prior turns and a 4,096-token budget', () => {
  assert.deepEqual(EXTRACTION_CONTEXT_DEFAULTS, {previousTurns: 5, maxTokens: 4096});
  assert.deepEqual(EXTRACTION_CONTEXT_BOUNDS, {previousTurns: [0, 20], maxTokens: [0, 32768]});
  assert.deepEqual(normalizeExtractionContext(), EXTRACTION_CONTEXT_DEFAULTS);
  assert.deepEqual(normalizeExtractionContext({previousTurns: 2}), {previousTurns: 2, maxTokens: 4096});
  assert.deepEqual(normalizeExtractionContext({maxTokens: 512}), {previousTurns: 5, maxTokens: 512});
});

test('invalid extraction context limits are rejected instead of silently clamped', () => {
  for (const value of [
    {previousTurns: -1},
    {previousTurns: 21},
    {previousTurns: 1.5},
    {maxTokens: -1},
    {maxTokens: 32769},
    {maxTokens: 1.5},
    {previousTurns: '5'},
    {unexpected: true},
  ]) {
    assert.throws(() => normalizeExtractionContext(value), /invalid_extraction_context/u);
  }
});

test('selection keeps complete recent turns in chronological order and respects the turn count', () => {
  const turns = [turn(1, 'one', 'first'), turn(2, 'two', 'second'), turn(3, 'three', 'third')];
  assert.deepEqual(selectExtractionContext(turns, {previousTurns: 2, maxTokens: 32768}), turns.slice(1));
  assert.deepEqual(selectExtractionContext(turns, {previousTurns: 0, maxTokens: 32768}), []);
});

test('selection drops older whole turns when the context token budget would be exceeded', () => {
  const turns = [turn(1, 'old', 'answer'), turn(2, 'x'.repeat(300), 'still recent')];
  const selected = selectExtractionContext(turns, {previousTurns: 2, maxTokens: 100});
  assert.deepEqual(selected, []);
  const textTokens = selected.flatMap(item => item.messages).reduce((sum, message) => sum + estimateContextTokens(message.text), 0);
  assert.ok(textTokens <= 100);
});

test('an estimated context never exceeds the configured budget', () => {
  const turns = [turn(1, '短消息', '答复'), turn(2, '另一个短消息', '另一个答复')];
  const budget = estimateContextTokens('另一个短消息') + estimateContextTokens('另一个答复') + 16;
  const selected = selectExtractionContext(turns, {previousTurns: 2, maxTokens: budget});
  assert.deepEqual(selected.map(item => item.turn), [2]);
  assert.ok(estimateContextTokens('另一个短消息') + estimateContextTokens('另一个答复') <= budget);
});
