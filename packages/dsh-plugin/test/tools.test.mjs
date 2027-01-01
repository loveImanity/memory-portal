import test from 'node:test';
import {runInstalled} from './support/installed.mjs';
test('read-only tools execute against installed native defineTool contract without Mnemon',()=>runInstalled(new URL('./support/tools-native.mjs',import.meta.url)));
