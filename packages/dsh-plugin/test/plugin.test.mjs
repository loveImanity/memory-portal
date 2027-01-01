import test from 'node:test';
import {runInstalled} from './support/installed.mjs';
test('native plugin configuration activation cancellation and packaging contracts',()=>runInstalled(new URL('./support/plugin-native.mjs',import.meta.url)));
