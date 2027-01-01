import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// Check the tested package (including unpacked archives) before loading its code.
export const anchor=join(process.env.DSH_INSTALL_DIR,'package.json');
export const require=createRequire(anchor);
export const boot=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href);
const version=boot.getDshRuntimeVersion();
assert.equal(require('./package.json').version,version,'DSH installation and app-boot must match');
const manifestPath=process.env.PORTAL_PACKED_PLUGIN_DIR
 ?join(process.env.PORTAL_PACKED_PLUGIN_DIR,'package.json'):new URL('../../package.json',import.meta.url);
const manifest=JSON.parse(readFileSync(manifestPath,'utf8'));
assert.equal(boot.evaluatePluginCompatibility(manifest),undefined,`DSH ${version} does not satisfy ${manifest.engines.dsh}`);
