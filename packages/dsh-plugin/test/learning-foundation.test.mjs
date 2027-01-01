import test from 'node:test';
import {runInstalled} from './support/installed.mjs';

test('learning foundation UI split, base-is-loadable-not-release, and withNative contract', () =>
  runInstalled(new URL('./support/learning-foundation-native.mjs', import.meta.url)));
