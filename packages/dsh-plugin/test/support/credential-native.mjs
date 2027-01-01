import test from 'node:test';
import assert from 'node:assert/strict';
import {Context} from '@deepseek-ai/cordis';
import {LocalCredentialProvider} from '@deepseek-ai/dsh-credentials-local';
import {createTeamCredentials} from '../../src/team-credentials.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
const key='memory-portal/team-access',endpoint='https://team.invalid/v4',token='synthetic-native-round-two-token';
for(const action of ['delete','replace'])for(const consumeFirst of [true,false])test('R2 only one own initialization event is exempt before subscriber queued '+action+' (initial observer '+consumeFirst+')',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'portal-native-credentials-')),ctx=new Context();const provider=ctx.plugin(LocalCredentialProvider,{path:join(dir,'synthetic.yaml'),watch:false});await provider;
 t.after(async()=>{await ctx.fiber.dispose();rmSync(dir,{recursive:true,force:true});});
 const manager=createTeamCredentials({credentials:()=>ctx.get('credentials'),fetch:async()=>Response.json({ok:true,token},{status:201})}),seen=[],queued=Promise.withResolvers();let first=true,notifications=0;
 ctx.on('credentials/record-updated',changed=>{if(changed===key&&((++notifications>1)||consumeFirst))seen.push(manager.isOwnInitializationNotification(changed));});
 ctx.on('credentials/record-updated',changed=>{if(changed!==key||!first)return;first=false;queueMicrotask(()=>{const store=ctx.get('credentials');const work=action==='delete'?store.deleteRecord(key):store.modifyRecord(key,async()=>({kind:'grant',payload:{endpoint,token:'synthetic-external-replacement-token'}}));work.then(queued.resolve,queued.reject);});});
 await manager.ensure(endpoint);await queued.promise;assert.deepEqual(seen,consumeFirst?[true,false]:[false]);
 if(action==='delete')assert.equal(await ctx.get('credentials').readRecord(key),undefined);else assert.equal((await ctx.get('credentials').readRecord(key)).payload.token,'synthetic-external-replacement-token');
});
