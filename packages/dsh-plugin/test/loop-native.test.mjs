import test from 'node:test';
import {runInstalled} from './support/installed.mjs';

test('native Review Agent manual review, cross-session evidence, task status RPC, and dual-off acceptance', () =>
  runInstalled(new URL('./support/loop-native.mjs', import.meta.url)));
