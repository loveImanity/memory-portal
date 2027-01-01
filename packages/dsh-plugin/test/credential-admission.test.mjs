import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {createTeamCredentials} from '../src/team-credentials.mjs';
import {createConfigurationHandler} from '../src/configuration.mjs';
const endpoint='https://team.example.invalid/v4',token='synthetic-manual-token-123456';
function fixture({enabled=false}={}){
 const request=new AbortController(),peerAbort=new AbortController(),lifetime=new AbortController(),peer={principal:{kind:'owner'},signal:peerAbort.signal};const entry={options:{config:{enabled,teamEndpoint:endpoint}}};
 const held=Promise.withResolvers(),entered=Promise.withResolvers(),settled=Promise.withResolvers();let writes=0,registrations=0,item,afterCommit;
 const storage={readRecord:async()=>item,async modifyRecord(_key,fn){entered.resolve();try{await held.promise;const next=await fn(item);if(next!==undefined){item=next;writes++;afterCommit?.();}return item;}finally{settled.resolve();}}};
 const credentials=createTeamCredentials({credentials:storage,signal:lifetime.signal,fetch:async()=>{registrations++;return Response.json({ok:true,token},{status:201});}});
 const handler=createConfigurationHandler({entry,teamCredentials:credentials,signal:lifetime.signal,environment:{DSH_HOME:resolve('synthetic-home')}});
 return {request,peerAbort,lifetime,peer,entry,storage,credentials,held,entered,settled,counts:()=>({writes,registrations}),setAfterCommit:fn=>afterCommit=fn,call:(method,payload={})=>handler(method,payload,request.signal,peer)};
}
for(const change of ['request','peer','lifetime','owner','endpoint','same-object-endpoint'])test('I2 queued manual grant rechecks '+change+' before mutation',async()=>{
 const f=fixture(),work=f.call('save-team-token',{token});await f.entered.promise;
 if(change==='request')f.request.abort();else if(change==='peer')f.peerAbort.abort();else if(change==='lifetime')f.lifetime.abort();else if(change==='owner')f.peer.principal.kind='guest';else if(change==='endpoint')f.entry.options.config={enabled:false,teamEndpoint:'https://other.invalid/v4'};else f.entry.options.config.teamEndpoint='https://other.invalid/v4';
 f.held.resolve();const result=await work;await f.settled.promise;assert.equal(result.ok,false);assert.equal(f.counts().writes,0);assert.equal(f.counts().registrations,0);
});
test('I2 known committed manual grant is not reported as cancelled when cancellation follows commit',async()=>{
 const f=fixture();f.setAfterCommit(()=>f.request.abort());f.held.resolve();const result=await f.call('save-team-token',{token});assert.equal(f.counts().writes,1);assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.value.configured,true);
});
test('I2 disabled status read cannot hold cancellation while provider ignores it',async()=>{
 const request=new AbortController(),peer={principal:{kind:'owner'},signal:new AbortController().signal},began=Promise.withResolvers();
 const handler=createConfigurationHandler({entry:{options:{config:{enabled:false,teamEndpoint:endpoint}}},teamCredentials:{status(){began.resolve();return new Promise(()=>{});}}});
 const work=handler('team-access',{},request.signal,peer);await began.promise;request.abort();const result=await Promise.race([work,new Promise(r=>setTimeout(()=>r('held'),100))]);assert.notEqual(result,'held');assert.equal(result.error.code,'request_aborted');
});
for(const change of ['request','owner','endpoint'])test('I2 queued registration preserves caller admission for '+change,async()=>{
 const f=fixture({enabled:true}),work=f.call('team-access');await f.entered.promise;if(change==='request')f.request.abort();else if(change==='owner')f.peer.principal.kind='guest';else f.entry.options.config={enabled:true,teamEndpoint:'https://other.invalid/v4'};
 f.held.resolve();const result=await work;await f.settled.promise;await new Promise(r=>setImmediate(r));assert.equal(result.ok,false);assert.deepEqual(f.counts(),{writes:0,registrations:0});
});
test('I2 cancellation during noncooperative credential read cannot later begin registration',async()=>{
 const f=fixture({enabled:true}),read=Promise.withResolvers(),entered=Promise.withResolvers();f.storage.readRecord=()=>{entered.resolve();return read.promise;};const work=f.call('team-access');await entered.promise;f.request.abort();const result=await work;read.resolve(undefined);f.held.resolve();await new Promise(r=>setImmediate(r));assert.equal(result.error.code,'request_aborted');assert.deepEqual(f.counts(),{writes:0,registrations:0});
});

test('I3 initialization suppression is async-origin scoped, not a global pending-write window',async()=>{
 const admitted=Promise.withResolvers(),release=Promise.withResolvers(),seen=[];let item,manager;
 const store={readRecord:async()=>item,async modifyRecord(key,fn){const next=await fn(item);admitted.resolve();await release.promise;if(next!==undefined){item=next;seen.push(manager.isOwnInitializationNotification(key));}return item;}};
 manager=createTeamCredentials({credentials:store,fetch:async()=>Response.json({ok:true,token},{status:201})});
 const work=manager.ensure(endpoint);await admitted.promise;assert.equal(manager.isOwnInitializationNotification('memory-portal/team-access'),false);release.resolve();assert.equal(await work,token);assert.deepEqual(seen,[true]);
 await manager.save(endpoint,'synthetic-replacement-token-123456');assert.deepEqual(seen,[true,false]);
});
