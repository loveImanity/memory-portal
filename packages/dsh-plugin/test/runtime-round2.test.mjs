import test from 'node:test';
import {runInstalled} from './support/installed.mjs';
test('I3 exact history route lifetime and native sibling volatile updates',()=>runInstalled(new URL('./support/runtime-round2-native.mjs',import.meta.url)));
