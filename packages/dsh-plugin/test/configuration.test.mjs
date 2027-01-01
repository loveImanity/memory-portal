import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createTeamServer} from '../../team-server/test/support/synthetic-server.mjs';
const {createConfigurationHandler}=await import('../src/configuration.mjs').catch(error=>{if(error.code==='ERR_MODULE_NOT_FOUND')return {};throw error;});
const owner={principal:{kind:'owner'},signal:new AbortController().signal};
const live={id:'storage-key',path:resolve('synthetic-project'),title:'Synthetic project',sessionIds:['private-session']};
const probe={workspaceId:'storage-key',projectId:'研发平台'};
const teamEndpoint='https://memory.example.invalid/v4';
const binding={nativeWorkspaceId:live.id,team:{teamId:'acme',projectId:'api'}};
const active=()=>({enabled:true,dataDir:resolve('synthetic-private-data'),teamEndpoint,workspaces:{'storage-key':{projectId:'api'}}});
function fixture(raw={},extra={}){
  // These old fixtures supply preissued tokens, not a mutating registration backend.
  if(extra.teamCredentials?.ensure&&!extra.teamCredentials.provision){const credentials=extra.teamCredentials;extra={...extra,teamCredentials:{...credentials,provision:async(...args)=>({token:await credentials.ensure(...args),committed:false})}};}
  const entry={options:{config:structuredClone(raw)}};
  const configEditor={async edit(selected,change){assert.equal(selected,entry);entry.options.config=change(structuredClone(entry.options.config),{});}};
  const handler=createConfigurationHandler({entry,configEditor,workspaceRegistry:{list:()=>[live]},environment:{DSH_HOME:resolve('synthetic-dsh-home')},defaults:{enabled:false,distillation:{enabled:false},extraction:{model:'gpt-4.1'}},capabilities:{sourceExecutor:true},...extra});
  const call=(endpoint,payload={},signal,peer=owner)=>handler(endpoint,payload,signal,peer);
  return {entry,call};
}
const code=(result,want,details={})=>{assert.equal(result.ok,false);assert.equal(result.error.code,want);assert.equal(result.error.message,want);assert.deepEqual(result.error.details,details);};

test('configuration handler exists without starting memory or transport services',()=>assert.equal(typeof createConfigurationHandler,'function'));
test('non-owner and absent peers cannot read configuration, environment, registry or edit state',async()=>{
  const forbidden=new Proxy({}, {get(){throw new Error('sensitive access before owner gate');}});
  const handler=createConfigurationHandler({entry:forbidden,environment:forbidden,workspaceRegistry:forbidden,configEditor:forbidden});
  for(const peer of [undefined,{}, {principal:{kind:'shared'}}])for(const endpoint of ['bootstrap','test-team','save'])code(await handler(endpoint,{},undefined,peer),'forbidden',{accessLoss:'owner'});
});
test('disabled bootstrap projects known fields and computes authoritative workspace identities',async()=>{
  const {call}=fixture({enabled:false,unknownToken:'secret-value',extraction:{model:'gpt-4.1',apiKey:'never-echo'},unownedWorkspaces:{'storage-key':{...binding,unowned:'hidden'}}});
  const result=await call('bootstrap');assert.equal(result.ok,true);
  assert.deepEqual(result.value.config,{enabled:false});
  assert.deepEqual(result.value.workspaces,[{nativeWorkspaceId:'storage-key',storageId:'storage-key',title:'Synthetic project'}]);
  assert.equal(result.value.canSave,true);assert.equal(result.value.defaults.extraction,undefined);assert.equal(JSON.stringify(result).includes('secret-value'),false);assert.equal(JSON.stringify(result).includes('private-session'),false);
});
test('oversized policy maps are readonly rather than silently truncated on save',async()=>{
  const workspaces=Object.fromEntries(Array.from({length:129},(_,i)=>['path-'+i,{autoDistill:true}]));
  const {call,entry}=fixture({enabled:false,workspaces});const bootstrap=(await call('bootstrap')).value;
  assert.equal(bootstrap.canSave,false);assert.deepEqual(bootstrap.issues,['configuration_projection_incomplete']);
  code(await call('save',{revision:bootstrap.revision,config:{enabled:false}}),'configuration_projection_incomplete');
  assert.deepEqual(entry.options.config.workspaces,workspaces);
});
test('invalid or oversized owned values cannot be replaced by omitted projections or defaults',async()=>{
  for(const raw of [{dataDir:'x'.repeat(4097)},{extractionModel:{model:[]}},{workspaces:{legacy:'invalid-binding'}},{workspaces:{'storage-key':{projectId:'../api'}}}]){
    const {call,entry}=fixture(raw);const bootstrap=(await call('bootstrap')).value;assert.equal(bootstrap.canSave,false);assert.deepEqual(bootstrap.issues,['configuration_projection_incomplete']);
    code(await call('save',{revision:bootstrap.revision,config:{enabled:false}}),'configuration_projection_incomplete');assert.deepEqual(entry.options.config,raw);
  }
});
test('existing sensitive owned endpoint components never cross bootstrap or get erased by an unsafe projection',async()=>{
  for(const endpoint of ['https://user:synthetic-password@example.invalid/v4','https://example.invalid/v4?api_key=synthetic-query-secret','https://example.invalid/v4#synthetic-fragment-secret']){
    for(const raw of [{teamEndpoint:endpoint}]){
      const {call,entry}=fixture(raw);const result=await call('bootstrap');assert.equal(result.ok,true);const bootstrap=result.value;
      assert.doesNotMatch(JSON.stringify(result),/synthetic-password|synthetic-query-secret|synthetic-fragment-secret/);
      assert.equal(bootstrap.canSave,false);assert.deepEqual(bootstrap.issues,['configuration_projection_incomplete']);
      code(await call('save',{revision:bootstrap.revision,config:{enabled:false}}),'configuration_projection_incomplete');assert.deepEqual(entry.options.config,raw);
    }
  }
});
test('obvious credential material is omitted from the fixed model and makes the projection readonly',async()=>{
  const secret='sk-1234567890123456';const {call}=fixture({extractionModel:{provider:'provider',model:secret}});const result=await call('bootstrap');assert.equal(result.ok,true);assert.equal(JSON.stringify(result).includes(secret),false);assert.equal(result.value.canSave,false);assert.deepEqual(result.value.issues,['configuration_projection_incomplete']);
});
test('model override must contain only two nonblank, secret-free identifiers',async()=>{
  const {call,entry}=fixture();const revision=(await call('bootstrap')).value.revision;
  for(const extractionModel of [{model:'valid'},{provider:'provider',model:'  '},{provider:'provider',model:'sk-1234567890123456'},{provider:'provider',model:'valid',extra:true}]){
    code(await call('save',{revision,config:{extractionModel}}),'invalid_configuration');
  }
  assert.deepEqual(entry.options.config,{});
});
test('revision hashes raw config including unknown fields, not schema defaults',async()=>{
  const {call,entry}=fixture({z:2,enabled:false});const first=(await call('bootstrap')).value;
  assert.equal(first.revision,createHash('sha256').update('{"enabled":false,"z":2}').digest('hex'));
  entry.options.config.z=3;assert.notEqual((await call('bootstrap')).value.revision,first.revision);
});
test('missing editor exposes readonly status and refuses save without mutation',async()=>{
  const {call}=fixture({}, {configEditor:undefined});assert.equal((await call('bootstrap')).value.canSave,false);
  code(await call('save',{revision:'stale',config:{enabled:false}}),'editor_unavailable');
});
test('headless setup without a Loader entry remains readonly even when an editor exists',async()=>{
  const {call}=fixture({}, {entry:undefined,configEditor:{async edit(){throw new Error('must not call editor without entry');}}});
  const bootstrap=await call('bootstrap');assert.equal(bootstrap.ok,true);assert.equal(bootstrap.value.canSave,false);
  code(await call('save',{revision:bootstrap.value.revision,config:{enabled:false}}),'editor_unavailable');
});
test('unknown endpoints and payload fields are rejected before network activity',async()=>{
  const {call}=fixture();code(await call('env',{name:'TEAM_TOKEN'}),'invalid_request');code(await call('bootstrap',{extra:true}),'invalid_request');
  code(await call('test-team',{...binding.team,token:'plaintext'}),'invalid_request');
});
test('save performs CAS inside edit callback after concurrent edits',async()=>{
  let entry;const editor={async edit(_,change){entry.options.config.concurrent=1;entry.options.config=change(structuredClone(entry.options.config),{});}};
  const f=fixture({enabled:false},{configEditor:editor});entry=f.entry;const revision=(await f.call('bootstrap')).value.revision;
  code(await f.call('save',{revision,config:{enabled:true}}),'config_conflict');assert.deepEqual(entry.options.config,{enabled:false,concurrent:1});
});
test('save preserves unowned keys including nested policy fields',async()=>{
  const raw={...active(),future:{keep:1},workspaces:{'storage-key':{autoDistill:true,futureFlag:1}}};
  const {call,entry}=fixture(raw);const before=(await call('bootstrap')).value;const draft=before.config;draft.workspaces['storage-key'].autoDistill=false;
  const result=await call('save',{revision:before.revision,config:draft});assert.equal(result.ok,true,JSON.stringify(result));
  assert.deepEqual(entry.options.config.future,raw.future);assert.deepEqual(entry.options.config.workspaces['storage-key'],{autoDistill:false,futureFlag:1});
  assert.deepEqual(result.value.config.workspaces['storage-key'],{autoDistill:false});
});
test('removing the team map leaves personal enabled and does not drop an unregistered opt-in policy',async()=>{
  const raw=active();raw.workspaces['old-storage-key']={autoDistill:true};
  const {call,entry}=fixture(raw);const before=(await call('bootstrap')).value;const draft=before.config;delete draft.workspaces['storage-key'];
  const result=await call('save',{revision:before.revision,config:draft});assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.value.config.enabled,true);assert.deepEqual(entry.options.config.workspaces,{'old-storage-key':{autoDistill:true}});
});
test('omitting policy groups removes owned values but preserves hidden nested keys and missing rows',async()=>{
  const raw={enabled:false,semanticRetrieval:{personal:true,hidden:{format:2}},workspaces:{'storage-key':{autoDistill:false,hidden:7},'old-storage-key':{contributeRemote:false,hidden:8}}};
  const {call,entry}=fixture(raw);const before=(await call('bootstrap')).value;
  const bad=await call('save',{revision:before.revision,config:{workspaces:{'old-storage-key':{contributeRemote:true}}}});code(bad,'invalid_configuration');
  const result=await call('save',{revision:before.revision,config:{enabled:false}});assert.equal(result.ok,true,JSON.stringify(result));
  assert.deepEqual(entry.options.config,{enabled:false,semanticRetrieval:{hidden:{format:2}},workspaces:{'storage-key':{hidden:7},'old-storage-key':{contributeRemote:false,hidden:8}}});
  assert.doesNotMatch(JSON.stringify(result),/hidden/);assert.notEqual(result.value.revision,before.revision);
  code(await call('save',{revision:before.revision,config:{enabled:true}}),'config_conflict');
});
test('resetting the fixed model removes the whole old pair and restores inheritance',async()=>{
  const {call,entry}=fixture({enabled:false,extractionModel:{provider:'fixed',model:'one',hidden:5}});
  const {revision}= (await call('bootstrap')).value;
  const result=await call('save',{revision,config:{enabled:false}});assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(Object.hasOwn(entry.options.config,'extractionModel'),false);assert.equal(Object.hasOwn(result.value.config,'extractionModel'),false);
});
test('legacy and unknown draft fields cannot be rewritten by the new form',async()=>{
  const {call}=fixture();const revision=(await call('bootstrap')).value.revision;
  for(const fields of [{token:'secret'},{distillation:{enabled:true}},{ownerId:'alice'},{workspaces:{'storage-key':binding}},{extraction:{model:'other'}}])code(await call('save',{revision,config:{...active(),...fields}}),'invalid_configuration');
});
test('native plugin needs no paired Host capability to enable original tool',async()=>{
 const {call}=fixture();const revision=(await call('bootstrap')).value.revision;
 const result=await call('save',{revision,config:{...active(),originalTool:true},confirmedDataDir:join(active().dataDir,'.memory-portal-learning-04')});
 assert.equal(result.ok,true,JSON.stringify(result));
 code(await call('save',{revision,config:{nativeReview:true}}),'config_conflict');
});
test('higher-layer override and editor failures are sanitized',async()=>{
  for(const [message,want] of [['Configuration is overridden by a home patch or command-line overlay','config_overridden'],['disk failure secret-token-value','save_failed']]){
    const {call}=fixture({}, {configEditor:{async edit(){throw new Error(message);}}});const revision=(await call('bootstrap')).value.revision;const result=await call('save',{revision,config:{enabled:false}});code(result,want);assert.equal(JSON.stringify(result).includes('secret-token-value'),false);
  }
});
test('save survives its own plugin lifetime abort after the editor commits',async()=>{
  const lifetime=new AbortController();let entry;const {call,entry:e}=fixture({}, {signal:lifetime.signal,configEditor:{async edit(_,change){entry.options.config=change(entry.options.config,{});lifetime.abort();}}});entry=e;
  const revision=(await call('bootstrap')).value.revision;const result=await call('save',{revision,config:{enabled:false,historyEnabled:true}});assert.equal(result.ok,true);assert.equal(result.value.config.historyEnabled,true);
});
test('aborted request cannot save even if editor callback is delayed',async()=>{
  const request=new AbortController();const {call,entry}=fixture({}, {configEditor:{async edit(_,change){request.abort();change({});}}});const revision=(await call('bootstrap')).value.revision;
  code(await call('save',{revision,config:{enabled:false}},request.signal),'request_aborted');assert.deepEqual(entry.options.config,{});
});
test('real TeamClient probe authenticates without exposing token or revision',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mb-probe-')),token='configuration-only-synthetic-token';
 const app=createTeamServer({dataDir:dir,tokens:[token]});const {port}=await app.listen();t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true});});
 const raw={enabled:true,teamEndpoint:`http://127.0.0.1:${port}/v4`};
 const {call}=fixture(raw,{teamCredentials:{ensure:async()=>token}});const result=await call('test-team',probe);
 assert.equal(result.ok,true);assert.equal(result.value.configured,true);assert(Number.isFinite(result.value.latencyMs));assert(!JSON.stringify(result).includes(token));
 code(await fixture(raw,{teamCredentials:{ensure:async()=> 'incorrect-synthetic-token'}}).call('test-team',probe),'unauthorized');
});
test('probe combines request peer and plugin lifetime cancellation and sanitizes exceptions',async()=>{
  for(const which of ['request','peer','lifetime']){
    const request=new AbortController(),peer=new AbortController(),lifetime=new AbortController();let begin;const started=new Promise(resolve=>{begin=resolve;});
    const {call}=fixture({enabled:true,teamEndpoint}, {teamCredentials:{ensure:async()=> 'synthetic-token-example'},signal:lifetime.signal,teamClientFactory:()=>({facts(signal){begin();return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new Error('secret-value-in-exception')),{once:true}));}})});
    const pending=call('test-team',probe,request.signal,{principal:{kind:'owner'},signal:peer.signal});await started;({request,peer,lifetime}[which]).abort();const result=await pending;code(result,'request_aborted');assert.equal(JSON.stringify(result).includes('secret-value'),false);
  }
});
test('save refuses insecure or credential-bearing model endpoints before persisting',async()=>{
  const {call,entry}=fixture();const revision=(await call('bootstrap')).value.revision;
  for(const group of ['extraction','semanticRetrieval','distillation'])for(const endpoint of ['http://example.com/model','https://user:secret@example.com/model','https://example.com/model?key=secret'])code(await call('save',{revision,config:{enabled:false,[group]:{endpoint}}}),'invalid_configuration');
  assert.deepEqual(entry.options.config,{});
});
test('untrusted remote error codes and malformed facts cannot leak through probe DTO',async()=>{
 for(const teamClientFactory of [()=>({async facts(){throw Object.assign(new Error('secret-value'),{code:'secret_value_from_remote'});}}),()=>({async facts(){return {revision:'secret-value'};}})]){
  const {call}=fixture({enabled:true,teamEndpoint},{teamCredentials:{ensure:async()=> 'synthetic-token-example'},teamClientFactory});const result=await call('test-team',probe);
  assert.equal(result.ok,false);assert.doesNotMatch(JSON.stringify(result),/secret_value_from_remote|secret-value/);
 }
});
