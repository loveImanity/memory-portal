import test from 'node:test';
import {runInstalled} from './support/installed.mjs';
test('assistant learning: independent switches and incognito sessions', () =>
  runInstalled(new URL('./support/assistant-learning-native.mjs', import.meta.url), {
    environment: {...process.env, MP_ASSISTANT_CASES: 'switches'},
  }));
test('learning switch matrix, review handle forwarding, and strict shutdown ordering', () =>
  runInstalled(new URL('./support/learning-switches-native.mjs', import.meta.url)));
