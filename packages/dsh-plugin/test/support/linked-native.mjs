import test from 'node:test';
import assert from 'node:assert/strict';
import {anchor,boot,require} from './installed-runtime.mjs';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL,fileURLToPath} from 'node:url';
// Only bootstrap the installed resolver itself. No test resolve hook is installed.
const {Context}=await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href);
const {PluginPackages,evaluatePluginCompatibility}=boot;
test('native DSH preflight admits RC.2 and stable 0.4 but rejects older and next-minor hosts',()=>{
 const manifest=JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8'));
 // DSH ignores peers when engines.dsh exists. Exercise both admission paths.
 const {engines,...peerOnly}=manifest;
 assert(engines.dsh);
 for(const candidate of [manifest,peerOnly]){
  for(const version of ['0.4.0-rc.2','0.4.0','0.4.1'])assert.equal(evaluatePluginCompatibility(candidate,{},version),undefined,version);
  for(const version of ['0.2.2-rc.5','0.3.0','0.4.0-rc.1','0.5.0-alpha.1','0.5.0'])assert.equal(evaluatePluginCompatibility(candidate,{},version)?.exempted,false,version);
 }
});
test('linked root loads Memory Portal with supplied optional peers through installed resolver',async t=>{
 const temporary=mkdtempSync(join(tmpdir(),'portal-linked-resolution-')),ctx=new Context(),root=fileURLToPath(new URL('../../',import.meta.url)),parent=new URL('../../src/plugin.mjs',import.meta.url).href;
 const names=['@deepseek-ai/schemastery','@deepseek-ai/dsh-tools'];
 const entries=names.map(name=>{const manifestPath=require.resolve(name+'/package.json'),manifest=JSON.parse(readFileSync(manifestPath,'utf8'));return {name,packageDir:dirname(manifestPath),version:manifest.version,declarer:anchor,scope:'installation'};});
 const packages=new PluginPackages(ctx,{resolution:{profilesDir:join(temporary,'profiles'),profileDir:join(temporary,'profiles','synthetic'),localPackageNames:[],entries,linkedRoots:[{name:'memory-portal',realPath:root}]}});
 t.after(async()=>{await ctx.fiber.dispose();rmSync(temporary,{recursive:true,force:true});});
 for(const name of names)assert.equal(packages.packageOf(name,parent)?.name,name);
 const entry=await import(parent);assert.equal(entry.name,'memory-portal');assert.equal(entry.Config({}).enabled,false);
 const manifest=JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8'));for(const name of names){assert(manifest.peerDependencies[name]);assert.equal(manifest.peerDependenciesMeta[name].optional,true);}
});
