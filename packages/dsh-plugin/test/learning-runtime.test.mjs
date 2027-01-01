import test from 'node:test';
import {runInstalled} from './support/installed.mjs';
test('learning runtime wiring, feature slots, config bounds, RPC allowlist, and legacy retirement', () =>
  runInstalled(new URL('./support/learning-runtime-native.mjs', import.meta.url)));
