import test from 'node:test';
import assert from 'node:assert/strict';
import {createTeamCredentials} from '../src/team-credentials.mjs';
const endpoint='https://team.invalid/v4',token='synthetic-round-three-token-123456';
const ticks=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
for(const code of ['remote_contribution_disabled','unlisted_admission_refusal'])test('R1 independent waiting caller survives guard-origin refusal '+code,async()=>{
 const held=Promise.withResolvers(),entered=Promise.withResolvers();let first=true,record,posts=0,writes=0,deny=false,bGuards=0;
 const manager=createTeamCredentials({credentials:{readRecord:async()=>record,async modifyRecord(_key,change){if(first){first=false;entered.resolve();await held.promise;}const next=await change(record);if(next!==undefined){record=next;writes++;}return record;}},fetch:async()=>{posts++;return Response.json({ok:true,token},{status:201});}});
 const a=manager.ensure(endpoint,{authorize:()=>{if(deny)throw Object.assign(Error('synthetic refusal'),{code});}}).catch(error=>error.code);await entered.promise;
 const b=manager.ensure(endpoint,{authorize:()=>{bGuards++;}}).catch(error=>error.code);await ticks();deny=true;held.resolve();assert.equal(await a,code);assert.equal(await b,token);assert(bGuards>0);assert.deepEqual({posts,writes},{posts:1,writes:1});
});
for(const concurrent of [false,true])test('R1 abort after actual POST retains uncertainty for '+(concurrent?'waiting':'fresh')+' caller and immediate follower',async()=>{
 const posted=Promise.withResolvers(),reply=Promise.withResolvers();let record,posts=0,writes=0,tail=Promise.resolve();
 const storage={readRecord:async()=>record,modifyRecord(_key,change){const work=tail.then(async()=>{const next=await change(record);if(next!==undefined){record=next;writes++;}return record;});tail=work.catch(()=>{});return work;}};
 const manager=createTeamCredentials({credentials:storage,fetch:async()=>{posts++;if(posts===1){posted.resolve();await reply.promise;}return Response.json({ok:true,token},{status:201});}});
 const controller=new AbortController(),a=manager.ensure(endpoint,{signal:controller.signal}).catch(error=>error.code);await posted.promise;
 const waiting=concurrent?manager.ensure(endpoint).catch(error=>error.code):undefined;await ticks();controller.abort();assert.equal(await a,'request_aborted');
 const b=waiting??manager.ensure(endpoint).catch(error=>error.code);reply.resolve();const resultB=await b;await tail;const resultC=await manager.ensure(endpoint).catch(error=>error.code);await tail;
 assert.notEqual(resultB,token);assert.notEqual(resultC,token);assert.deepEqual({posts,writes},{posts:1,writes:0});
});
