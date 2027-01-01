import test from 'node:test';
import {runInstalled} from './support/installed.mjs';
test('I1 native PluginPackages resolves linked checkout public Host peers without test remapping',()=>runInstalled(new URL('./support/linked-native.mjs',import.meta.url),{loader:new URL('./support/synthetic-embedding-loader.mjs',import.meta.url).href}));
