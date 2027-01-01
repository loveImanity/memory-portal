import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {createTeamCredentials} from '../src/team-credentials.mjs';
import {createConfigurationHandler} from '../src/configuration.mjs';
const endpoint='https://team.invalid/v4',token='synthetic-round-two-token-123456';
for(const operation of ['team-access','test-team'])test('I2 '+operation+' distinguishes committed provisioning from cancelled connectivity',async()=>{
 const request=new AbortController(),peer={principal:{kind:'owner'},signal:new AbortController().signal};let record,writes=0,connections=0;
 const credentials=createTeamCredentials({credentials:{readRecord:async()=>record,async modifyRecord(_key,change){record=await change(record);writes++;request.abort();return record;}},fetch:async()=>Response.json({ok:true,token},{status:201})});
 const handler=createConfigurationHandler({entry:{options:{config:{enabled:true,teamEndpoint:endpoint}}},teamCredentials:credentials,workspaceRegistry:{list:()=>[{id:'storage',title:'Synthetic',path:resolve('synthetic-workspace')}]},teamClientFactory:()=>({facts:()=>{connections++;return {revision:'0'};}})});
 const result=await handler(operation,operation==='team-access'?{}:{workspaceId:'storage',projectId:'api'},request.signal,peer);assert.equal(writes,1);assert.equal(record.payload.token,token);assert.equal(connections,0);
 if(operation==='team-access')assert.deepEqual(result,{ok:true,value:{configured:true}});
 else{assert.equal(result.error.code,'request_aborted');assert.equal(result.error.details.credentialCommitted,true);}
});
for(const concurrent of [false,true])test('R1 live caller is not poisoned by cancelled pre-dispatch '+(concurrent?'shared attempt':'earlier caller'),async()=>{
 const gate=Promise.withResolvers(),entered=Promise.withResolvers(),settled=Promise.withResolvers();let writes=0,registrations=0,record,first=true;
 const credentials=createTeamCredentials({credentials:{readRecord:async()=>record,async modifyRecord(_key,change){if(first){first=false;entered.resolve();await gate.promise;try{const next=await change(record);if(next!==undefined){record=next;writes++;}}finally{settled.resolve();}}else{const next=await change(record);if(next!==undefined){record=next;writes++;}}return record;}},fetch:async()=>{registrations++;return Response.json({ok:true,token},{status:201});}});
 const a=new AbortController(),b=new AbortController(),workA=credentials.ensure(endpoint,{signal:a.signal});const rejected=assert.rejects(workA,/request_aborted/);await entered.promise;
 const workB=concurrent?credentials.ensure(endpoint,{signal:b.signal}):undefined;if(workB)workB.catch(()=>{});
 for(let i=0;i<15;i++)await Promise.resolve();a.abort();gate.resolve();await rejected;await settled.promise;
 assert.equal(await(workB??credentials.ensure(endpoint,{signal:b.signal})),token);assert.equal(b.signal.aborted,false);assert.deepEqual({writes,registrations},{writes:1,registrations:1});
});
