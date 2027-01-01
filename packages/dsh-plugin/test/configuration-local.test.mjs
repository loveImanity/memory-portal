import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createConfigurationHandler} from '../src/configuration.mjs';

const owner={principal:{kind:'owner'},signal:new AbortController().signal};
const row={path:resolve('unregistered-team-project'),teamId:'acme',projectId:'api'};
function fixture(t,raw={},extra={}){
  const root=mkdtempSync(join(tmpdir(),'membridge-config-local-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const environment={DSH_HOME:join(root,'dsh-home'),TEAM_TOKEN:'never-return-the-synthetic-token'};
  const entry={options:{config:structuredClone(raw)}};
  let writes=0;
  const configEditor={async edit(_entry,change){const next=change(structuredClone(entry.options.config));writes++;entry.options.config=next;}};
  const handler=createConfigurationHandler({entry,configEditor,environment,capabilities:{sourceExecutor:true,originalTool:true},...extra});
  const call=(endpoint,payload={},requestSignal,peer=owner)=>handler(endpoint,payload,requestSignal,peer);
  return {root,environment,entry,call,boot:async()=>{const result=await call('bootstrap');assert.equal(result.ok,true,JSON.stringify(result));return result.value;},get writes(){return writes;}};
}

const code=(result,want,details={})=>assert.deepEqual(result,{ok:false,error:{code:want,message:want,details}});

test('omitting dataDir previews the B default and enabling personal needs no path registration or team',async t=>{
  const f=fixture(t,{},{defaults:{dataDir:resolve('stale-plugin-default'),ownerId:'hidden-owner',extraction:{model:'hidden-model'}}});
  const boot=await f.boot();const expected=join(f.environment.DSH_HOME,'.memory-portal-learning-04');
  assert.equal(boot.defaults.dataDir,expected);assert.equal(boot.effectiveDataDir,expected);
  assert.deepEqual(boot.config,{});assert.equal(boot.defaults.extraction,undefined);assert.equal(boot.defaults.ownerId,undefined);
  const saved=await f.call('save',{revision:boot.revision,config:{enabled:true}});
  assert.equal(saved.ok,true,JSON.stringify(saved));assert.deepEqual(saved.value.config,{enabled:true});assert.equal(saved.value.effectiveDataDir,expected);
  assert.equal(existsSync(f.environment.DSH_HOME),false);
});

test('checking an override, saving it, and reverting to default are read-only on the library paths',async t=>{
  const f=fixture(t);const old=join(f.environment.DSH_HOME,'.memory-portal-learning-04'),next=join(f.root,'new-empty-library');
  mkdirSync(old,{recursive:true});const marker=join(old,'portal-format.json');writeFileSync(marker,'{"kind":"personal","version":4}\n');const original=join(old,'keep');writeFileSync(original,'original bytes');
  const boot=await f.boot();
  assert.deepEqual(await f.call('check-data-dir',{dataDir:next}),{ok:true,value:{dataDir:join(next,'.memory-portal-learning-04')}});assert.equal(f.writes,0);
  const switched=await f.call('save',{revision:boot.revision,config:{dataDir:next},confirmedDataDir:join(next,'.memory-portal-learning-04')});
  assert.equal(switched.ok,true,JSON.stringify(switched));assert.equal(switched.value.effectiveDataDir,join(next,'.memory-portal-learning-04'));
  const reverted=await f.call('save',{revision:switched.value.revision,config:{},confirmedDataDir:old});
  assert.equal(reverted.ok,true,JSON.stringify(reverted));assert.equal(reverted.value.effectiveDataDir,old);assert.deepEqual(f.entry.options.config,{});
  assert.equal(existsSync(next),false);assert.equal(readFileSync(original,'utf8'),'original bytes');assert.deepEqual(readdirSync(old).sort(),['keep','portal-format.json']);
});

test('checks and saves refuse old library bytes, including an override back to an old default',async t=>{
  const f=fixture(t,{enabled:false});const old=join(f.environment.DSH_HOME,'.memory-portal-learning-04'),valid=join(f.root,'untouched');
  mkdirSync(old,{recursive:true});const legacy=join(old,'personal.sqlite');writeFileSync(legacy,'legacy bytes');
  const boot=await f.boot();assert.equal(boot.storageIssue,'incompatible_library');assert.equal(boot.canSave,true);
  for(const payload of [{},{dataDir:f.environment.DSH_HOME}]){
    code(await f.call('check-data-dir',payload),'incompatible_library');
    code(await f.call('save',{revision:boot.revision,config:payload}),'incompatible_library');
  }
  code(await f.call('check-data-dir',{dataDir:'relative'}),'invalid_configuration');
  assert.equal(f.writes,0);
  const saved=await f.call('save',{revision:boot.revision,config:{dataDir:valid},confirmedDataDir:join(valid,'.memory-portal-learning-04')});assert.equal(saved.ok,true);
  assert.equal(readFileSync(legacy,'utf8'),'legacy bytes');assert.deepEqual(readdirSync(old),['personal.sqlite']);assert.equal(existsSync(valid),false);
});

for(const suffix of [[],['missing','nested']]){
  test(`directory check and save reject ${suffix.length?'a file ancestor of the target':'a file as the target'} without changing bytes`,async t=>{
    const f=fixture(t),file=join(f.root,'ordinary-file'),dataDir=join(file,...suffix);
    writeFileSync(file,'keep this file');
    const {revision}=await f.boot();
    code(await f.call('check-data-dir',{dataDir}),'data_dir_unavailable');
    code(await f.call('save',{revision,config:{dataDir}}),'data_dir_unavailable');
    assert.equal(f.writes,0);assert.deepEqual(f.entry.options.config,{});
    assert.equal(readFileSync(file,'utf8'),'keep this file');assert.deepEqual(readdirSync(f.root),['ordinary-file']);
  });
}

test('a queued stale save returns conflict after the winning save reloads the plugin',async t=>{
  const lifetime=new AbortController();let tail=Promise.resolve(),release,writes=0,admissions=0;
  const held=new Promise(resolve=>{release=resolve;});
  const configEditor={edit(entry,change){
    admissions++;
    const transaction=tail.then(async()=>{
      await held;
      entry.options.config=change(structuredClone(entry.options.config));
      writes++;
      lifetime.abort();
    });
    tail=transaction.catch(()=>{});
    return transaction;
  }};
  const f=fixture(t,{enabled:false},{configEditor,signal:lifetime.signal});
  const {revision}=await f.boot();
  const first=f.call('save',{revision,config:{enabled:false,historyEnabled:false}});
  const second=f.call('save',{revision,config:{enabled:false,originalTool:true}});
  release();assert.equal(admissions,2);
  const [winner,loser]=await Promise.all([first,second]);
  assert.equal(winner.ok,true,JSON.stringify(winner));
  code(loser,'config_conflict');
  assert.equal(writes,1);assert.deepEqual(f.entry.options.config,{enabled:false,historyEnabled:false});
});

test('workspace settings do not accept paths, team IDs or inline credentials',async t=>{
 const f=fixture(t,{}, {workspaceRegistry:{list:()=>[{...row,id:'native',title:'Workspace'}]}});
 const {revision,workspaces:[{storageId}]}=await f.boot();
 for(const extra of [{path:row.path},{teamId:'other'},{token:'literal'},{principalId:''},{endpoint:'https://example.invalid/v4'}]){
   code(await f.call('save',{revision,config:{workspaces:{[storageId]:{projectId:'api',...extra}}}}),'invalid_configuration');
 }
 assert.equal(f.writes,0);
});

test('manual credential entry rejects surrounding whitespace without storage or echo',async t=>{
 const token='opaque-synthetic-credential-5184';
 const f=fixture(t,{enabled:true,teamEndpoint:'https://team.example/v4'},{teamCredentials:{save:()=>assert.fail('must not store invalid token')}});
 for(const value of [' '+token,token+' ']){const result=await f.call('save-team-token',{token:value});code(result,'invalid_request');assert(!JSON.stringify(result).includes(token));}
});
test('fixed or omitted model and ordinary learning policies round trip without touching independent settings',async t=>{
  const independent={ownerId:'hidden-owner',extraction:{endpoint:'https://secret.invalid/model',apiKeyEnv:'HIDDEN_KEY'},distillation:{enabled:false,interval:100},other:{keep:true},semanticRetrieval:{model:'embedding',customFlag:true}};
  const f=fixture(t,independent,{workspaceRegistry:{list:()=>[{...row,id:'native',title:'Workspace'}]}});const boot=await f.boot();
  assert.deepEqual(boot.config,{semanticRetrieval:{}});assert.equal(JSON.stringify(boot).includes('HIDDEN_KEY'),false);
  const workspaces={['native']:{autoDistill:true}};
  const extractionModel={provider:'provider-one',model:'vendor/model-v2'};
  const config={...boot.config,extractionModel,workspaces};
  const saved=await f.call('save',{revision:boot.revision,config});assert.equal(saved.ok,true,JSON.stringify(saved));
  assert.deepEqual((await f.boot()).config,config);
  const {extractionModel:_override,workspaces:_policies,...follow}=config;
  assert.equal((await f.call('save',{revision:saved.value.revision,config:follow})).ok,true);
  assert.deepEqual((await f.boot()).config,follow);assert.deepEqual(f.entry.options.config,independent);
});

test('models is owner-only and returns an allowlisted catalog including the live effective route',async t=>{
  const seen=[];const groups=[{id:'provider-one',name:'Provider One',models:[{id:'vendor/model',name:'Model'}]}];
  const effective={provider:'provider-one',model:'vendor/model',source:'session'};
  const f=fixture(t,{}, {async modelCatalog(request){seen.push(request);return {groups:groups.map(group=>({...group,endpoint:'hidden-url'})),effective,failures:[{id:'down',name:'Down',message:'raw-secret-server-detail'}],unknown:'hidden-token'};}});
  code(await f.call('models',{},undefined,{principal:{kind:'guest'}}),'forbidden',{accessLoss:'owner'});
  code(await f.call('models',{sessionId:3}),'invalid_request');assert.equal(seen.length,0);
  const result=await f.call('models',{sessionId:'session-one'});assert.equal(result.ok,true,JSON.stringify(result));
  assert.deepEqual(result.value.groups,groups);assert.deepEqual(result.value.effective,effective);assert.equal(result.value.failures[0].id,'down');
  assert.doesNotMatch(JSON.stringify(result),/hidden-|raw-secret/);assert.equal(seen[0].sessionId,'session-one');assert.ok(seen[0].signal instanceof AbortSignal);
  assert.equal(f.writes,0);
});

test('models combines cancellation and sanitizes unsupported and throwing catalogs',async t=>{
  const req=new AbortController(),peer=new AbortController();let begin;
  const started=new Promise(r=>{begin=r;});
  const f=fixture(t,{}, {modelCatalog:({signal})=>new Promise((_,reject)=>{begin(signal);signal.addEventListener('abort',()=>reject(Error('secret details')),{once:true});})});
  const pending=f.call('models',{},req.signal,{...owner,signal:peer.signal});
  const modelSignal=await Promise.race([started,pending]);assert.ok(modelSignal instanceof AbortSignal,'models must dispatch with a combined signal');peer.abort();assert.equal(modelSignal.aborted,true);code(await pending,'request_aborted');
  code(await fixture(t).call('models'),'model_catalog_unavailable');
  code(await fixture(t,{}, {async modelCatalog(){throw Error('secret details');}}).call('models'),'model_catalog_unavailable');
});

test('custom parent never opens legacy library',async t=>{
 const f=fixture(t);writeFileSync(join(f.root,'personal.sqlite'),'old');
 assert.deepEqual(await f.call('check-data-dir',{dataDir:f.root}),{ok:true,value:{dataDir:join(f.root,'.memory-portal-learning-04')}});
});
