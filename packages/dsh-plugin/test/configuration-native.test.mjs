import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createConfigurationHandler,createModelCatalog} from '../src/configuration.mjs';
import {createTaskModels} from '../src/dsh/task-models.mjs';
const peer={principal:{kind:'owner'},signal:new AbortController().signal};
function fixture(t,extra={}){const root=mkdtempSync(join(tmpdir(),'portal-config-'));t.after(()=>rmSync(root,{recursive:true,force:true}));const entry={options:{config:{}}};return {entry,root,call:createConfigurationHandler({entry,environment:{DSH_HOME:root},configEditor:{async edit(_e,fn){entry.options.config=fn(entry.options.config);}},...extra})};}
test('root safety defaults and all review bounds reject malformed values without saving',async t=>{
 const f=fixture(t),boot=(await f.call('bootstrap',{},undefined,peer)).value;
 assert.deepEqual(boot.reviewBounds,{maxIterations:[1,50],maxToolCalls:[1,150],timeoutSeconds:[1,3600],idleMs:[5000,86400000],minIntervalMs:[5000,86400000],fallbackMs:[5000,86400000],dialogTokens:[1,32768],lookbackTurns:[0,10],batchTurns:[1,20],maxContextChars:[1000,1000000],maxTokens:[128,32768]});
 assert.equal(boot.defaults.enabled,false);assert.equal(boot.defaults.writeEnabled,true);assert.equal(boot.defaults.confirmWrites,false);assert.deepEqual(boot.defaults.excludedWorkspaces,[]);
 assert.deepEqual(boot.defaults.activeLearning,{enabled:true});
  assert.deepEqual(boot.defaults.semanticRetrieval,{personal:true,team:true,threshold:0.74});
 assert.deepEqual(boot.defaults.review,{enabled:true,maxIterations:10,maxToolCalls:30,timeoutSeconds:600,idleMs:30000,minIntervalMs:60000,fallbackMs:180000,dialogTokens:32768,lookbackTurns:10,batchTurns:20,maxContextChars:24000,persistWatermark:false,agentTeams:'pause',maxTokens:16384,reasoningEffort:'inherit'});
 for(const review of [{maxIterations:0},{maxIterations:51},{maxToolCalls:0},{maxToolCalls:151},{timeoutSeconds:0},{timeoutSeconds:3601},{idleMs:4999},{idleMs:86400001},{minIntervalMs:4999},{maxPerSession:201},{maxPerSession:-1},{maxContextChars:999},{maxContextChars:1000001},{maxTokens:127},{maxTokens:32769},{maxTokens:1.5},{enabled:1},{persistWatermark:1},{agentTeams:'silent'},{reasoningEffort:'max'},{nativeReview:true}]){
  const r=await f.call('save',{revision:boot.revision,config:{review}},undefined,peer);assert.equal(r.error?.code,'invalid_configuration',JSON.stringify(review));
 }
 for(const config of [{writeEnabled:1},{confirmWrites:'true'},{excludedWorkspaces:['/old/path']},{nativeReview:true}])assert.equal((await f.call('save',{revision:boot.revision,config},undefined,peer)).error?.code,'invalid_configuration');
 assert.deepEqual(f.entry.options.config,{});
});
test('advanced extraction context exposes defaults and rejects out-of-range budgets',async t=>{
 const f=fixture(t),boot=(await f.call('bootstrap',{},undefined,peer)).value;
 assert.deepEqual(boot.defaults.extractionContext,{previousTurns:5,maxTokens:4096});
 assert.deepEqual(boot.extractionContextBounds,{previousTurns:[0,20],maxTokens:[0,32768]});
 for(const extractionContext of [{previousTurns:-1},{previousTurns:21},{previousTurns:1.5},{maxTokens:-1},{maxTokens:32769},{maxTokens:1.5},{unexpected:true}]){
  assert.equal((await f.call('save',{revision:boot.revision,config:{extractionContext}},undefined,peer)).error?.code,'invalid_configuration',JSON.stringify(extractionContext));
 }
 const saved=await f.call('save',{revision:boot.revision,config:{extractionContext:{previousTurns:2,maxTokens:2048}}},undefined,peer);
 assert.equal(saved.ok,true,JSON.stringify(saved));
 assert.deepEqual(saved.value.config.extractionContext,{previousTurns:2,maxTokens:2048});
 assert.deepEqual(f.entry.options.config.extractionContext,{previousTurns:2,maxTokens:2048});
});

test('directory switching requires the exact owner-confirmed destination; never creates storage',async t=>{
 const f=fixture(t),boot=(await f.call('bootstrap',{},undefined,peer)).value,next=join(f.root,'next');
 for(const confirmedDataDir of [undefined,true,join(f.root,'other')])assert.equal((await f.call('save',{revision:boot.revision,config:{dataDir:next},...(confirmedDataDir===undefined?{}:{confirmedDataDir})},undefined,peer)).error?.code,'data_dir_confirmation_required');
 assert.deepEqual(f.entry.options.config,{});assert.equal(existsSync(next),false);
 assert.equal((await f.call('save',{revision:boot.revision,config:{dataDir:next},confirmedDataDir:join(next,'.memory-portal-learning-04')},undefined,peer)).ok,true);assert.equal(existsSync(next),false);
});
test('model DTO adapts flat catalog per provider, preserves partial availability and exact session route',async()=>{
 const ctx={llm:{listProviders:()=>[{id:'up',name:'Up'},{id:'down',name:'Down'}]},agents:{get:id=>id==='s'?{session:{id:'s',header:{cwd:process.cwd()}},model:{current:()=>({provider:'up',model:'session'})}}:{}},agentDefaultModel:{currentSelection:()=>({provider:'up',model:'default'})}};
 const calls=[];const models={catalog:async({provider})=>{calls.push(provider);if(provider==='down')throw Error('secret');return [{provider:'up',model:'session',name:'Session'}];},resolveForCatalog:async request=>request.sessionId?{provider:'up',model:'session',source:'session'}:{provider:'up',model:'default',source:'dsh-default'}};
 const catalog=createModelCatalog({ctx,taskModels:models});const result=await catalog({sessionId:'s',signal:new AbortController().signal});
 assert.deepEqual(calls,['up','down']);assert.deepEqual(result.groups,[{id:'up',name:'Up',models:[{id:'session',name:'Session'}]}]);assert.deepEqual(result.failures,[{id:'down',name:'Down',message:'model_catalog_provider_unavailable'}]);assert.deepEqual(result.effective,{provider:'up',model:'session',source:'session'});assert.doesNotMatch(JSON.stringify(result),/secret/);
});
test('catalog provenance follows one actual native route decision, including cwd-less and unrelated agents',async()=>{
 let calls=0,cwd,config={},id='s';
 const ctx={llm:{listProviders:()=>[{id:'up'}],listModels:async()=>[],prepareCall(){}},
  agents:{get:()=>({session:{id,header:{cwd}},model:{current:()=>({provider:'up',model:`session-${++calls}`})}})},
  agentDefaultModel:{currentSelection:()=>({provider:'up',model:'default'})}};
 const getConfig=()=>config,taskModels=createTaskModels({ctx,getConfig});
 const read=()=>createModelCatalog({ctx,taskModels})({sessionId:'s'});
 assert.deepEqual((await read()).effective,{provider:'up',model:'session-1',source:'session'});assert.equal(calls,1);
 cwd=process.cwd();assert.deepEqual((await read()).effective,{provider:'up',model:'session-2',source:'session'});assert.equal(calls,2);
 config={extractionModel:{provider:'up',model:'fixed'}};assert.deepEqual((await read()).effective,{provider:'up',model:'fixed',source:'fixed'});assert.equal(calls,2);
 id='unrelated';config={};assert.deepEqual((await read()).effective,{provider:'up',model:'default',source:'dsh-default'});assert.equal(calls,2);
});

test('owner is rechecked across model and credential awaits; disabled team probe never registers or networks',async t=>{
 const owner={principal:{kind:'owner'},signal:new AbortController().signal};const f=fixture(t,{modelCatalog:async()=>{owner.principal.kind='guest';return {groups:[],failures:[]};}});
 assert.equal((await f.call('models',{},undefined,owner)).error?.code,'forbidden');
 const g=fixture(t,{teamCredentials:{ensure:()=>assert.fail('disabled registration'),status:async()=>({configured:false})}});g.entry.options.config={enabled:false,teamEndpoint:'https://team.invalid/v4'};
 assert.deepEqual(await g.call('team-access',{},undefined,peer),{ok:true,value:{configured:false}});
 assert.equal((await g.call('test-team',{workspaceId:'x',projectId:'api'},undefined,peer)).ok,false);
});
