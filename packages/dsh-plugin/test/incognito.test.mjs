import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

test('bundle contributes a separate incognito coding preset',()=>{
 const patch=readFileSync(new URL('../cordis.patch.yml',import.meta.url),'utf8');
 assert.match(patch,/\n        id: memory-portal-incognito\r?\n/);
 assert.match(patch,/name: 无痕模式/);
 assert.match(patch,/dsh-tool-pwsh/);
});
test('persisted incognito root protects descendants and unresolved ancestry',async()=>{
 const {isIncognito}=await import('../src/incognito.mjs');
 const root={id:'r',agentPreset:'memory-portal-incognito'};
 const read=id=>id==='r'?root:undefined;
 assert.equal(await isIncognito(root,read),true);
 assert.equal(await isIncognito({parentSession:'r'},read),true);
 assert.equal(await isIncognito({agentPreset:'standard'},read),false);
 assert.equal(await isIncognito({parentSession:'missing'},read),true);
 assert.equal(await isIncognito({parentSession:'loop'},()=>({parentSession:'loop'})),true);
});
