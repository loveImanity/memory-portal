import test from 'node:test';
import {runInstalled} from './support/installed.mjs';

const scenarios = [
  'front-two-review-empty',
  'committed-before-abort',
  'lost-return-completed',
  'blocked-mid-loop',
  'feedback-only',
  'counterexample',
  'interrupt-and-manual',
  'four-switches',
  'duplicate-write-negative',
];

const native = new URL('./support/learning-e2e-native.mjs', import.meta.url);
test('assistant learning: automatic completion, partial and complete writes, empty review', () =>
  runInstalled(new URL('./support/assistant-learning-native.mjs', import.meta.url), {
    environment: {...process.env, MP_ASSISTANT_CASES: 'review'},
  }));
for (const scenario of scenarios) {
  test(`learning e2e: ${scenario}`, () => {
    runInstalled(native, {environment: {...process.env, MP_LEARNING_E2E_SCENARIO: scenario}});
  });
}
