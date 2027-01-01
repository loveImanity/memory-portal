import test from 'node:test';
import {runInstalled} from './support/installed.mjs';
test('R2 real native credential provider distinguishes listener-queued external mutations',()=>runInstalled(new URL('./support/credential-native.mjs',import.meta.url)));
