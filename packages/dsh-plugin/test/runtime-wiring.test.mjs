import test from 'node:test';
import {runInstalled} from './support/installed.mjs';
test('native history and actual Cordis runtime integration without a paired Host',()=>runInstalled(new URL('./support/runtime-native.mjs',import.meta.url)));
