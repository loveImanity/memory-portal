import {registryFor} from './registry.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {registerMemoryTools} from '../../src/dsh/tools.mjs';
import {createAuthority} from '../../src/dsh/authority.mjs';
import {createMemoryService} from '../../src/memory-service.mjs';
import {mkdtempSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openLedger} from '../../src/learning/ledger.mjs';
import {createTeamCredentials} from '../../src/team-credentials.mjs';
import {syntheticEmbedding} from './synthetic-embedding.mjs';
function fixture(t,originalTool=false){const root=mkdtempSync(join(tmpdir(),'portal-tools-')),path=join(root,'workspace');const config={enabled:true,dataDir:join(root,'data'),originalTool};const session={id:'s',header:{cwd:path}},agent={session,status:'idle',inbox:{nextTurn:[],nextStep:[]}};agent.ctx={agents:{get:id=>id==='s'?agent:undefined},sessions:{get:id=>id==='s'?session:undefined}};const authority=createAuthority({getConfig:()=>config,workspaceRegistry:registryFor(()=>[{id:'native',sessionIds:['s']}])});const embedding=syntheticEmbedding();const ledger=openLedger({dir:config.dataDir,embedding});const service=createMemoryService({config,authority,ledger,embedding});const defs=new Map();const releases=registerMemoryTools({tools:{register:d=>{defs.set(d.name,d);return ()=>defs.delete(d.name);}}},{service,authority,getConfig:()=>config});t.after(async()=>{await releases();await service.close();ledger.close();await rm(root,{recursive:true,force:true,maxRetries:20,retryDelay:100});});return {defs,service,authority,agent,config,path,ledger};}
test('default tools exclude originals; native output is canonical read-only bounded JSON',async t=>{
 const f=fixture(t);assert.deepEqual([...f.defs.keys()],['memory_portal_search','memory_portal_detail','memory_portal_evidence']);
 const tool=f.defs.get('memory_portal_search'),args={domain:'personal',query:''},exec={agent:f.agent,signal:new AbortController().signal};const before=f.ledger.db.prepare('SELECT COUNT(*) AS n FROM cards').get().n;
 const value=await tool.execute(args,exec);assert.equal(typeof value,'string');assert.deepEqual(JSON.parse(value),{revision:'0',items:[],nextCursor:null,incomplete:false,truncated:false});assert.equal(tool.output.schema.type,'string');assert.deepEqual(tool.output.render(args,value),[{type:'text',text:value}]);assert.equal(f.ledger.db.prepare('SELECT COUNT(*) AS n FROM cards').get().n,before);
 for(const bad of [{...args,workspacePath:f.path},{...args,actor:'owner'},{...args,limit:0},{...args,domain:'personal-memory-v2'},{...args,query:'x'.repeat(513)}])await assert.rejects(tool.execute(bad,exec));
 await assert.rejects(tool.execute(args,{signal:exec.signal}),/agent_required/);
});
test('oversized ordinary reads retain comparable source summaries at the native boundary',async t=>{
 const f=fixture(t),exec={agent:f.agent,signal:new AbortController().signal};
 const items=['a','b'].map(id=>({id,revision:1,status:'active',title:id,applicability:'demo',firstSourceAt:0,lastSourceAt:2,sourceTime:{trust:'direct',usable:2,total:2}}));
 const service={read:async()=>({revision:'2',items:items.map(item=>({...item,content:'x'.repeat(5900)})),truncated:false})};
 const defs=[];t.after(registerMemoryTools({tools:{register:d=>{defs.push(d);return ()=>{};}}},{service,authority:f.authority,getConfig:()=>f.config}));
 for(const tool of defs){
  const text=await tool.execute({domain:'personal',...(tool.name.endsWith('search')?{query:''}:{cardId:'a'})},exec);
  assert(text.length<=12000);const result=JSON.parse(text);assert.equal(result.truncated,true);assert.equal(result.outputOmitted,undefined);
  assert.deepEqual(result.items.map(({detailsOmitted,...rest})=>rest),items);
  assert.match(tool.description,/partial/);assert.match(tool.description,/unknown/);
 }
 const wide=Array.from({length:10},(_,i)=>({...items[0],id:`id-${i}`,title:'t'.repeat(256),applicability:'"'.repeat(1000)}));
 service.read=async()=>({revision:'3',items:wide,incomplete:true,truncated:false});
 const text=await defs.find(tool=>tool.name.endsWith('search')).execute({domain:'personal',query:'',limit:10},exec);
 assert(text.length<=12000);const result=JSON.parse(text);assert.equal(result.incomplete,true);
 assert.deepEqual(result.items.map(row=>row.id),wide.map(row=>row.id));
 for(const item of result.items)assert.deepEqual(item.sourceTime,items[0].sourceTime);
});
test('degraded summaries truncate titles and applicability without splitting surrogate pairs',async t=>{
 const f=fixture(t),exec={agent:f.agent,signal:new AbortController().signal};
 const title='a'+'😀'.repeat(300),applicability='b'+'🚀'.repeat(600);
 const items=Array.from({length:10},(_,i)=>({id:`id-${i}`,revision:1,status:'active',title,
  applicability,firstSourceAt:0,lastSourceAt:2,sourceTime:{trust:'direct',usable:2,total:2},content:'x'.repeat(5900)}));
 const service={read:async()=>({revision:'4',items,truncated:false})};
 const defs=[];t.after(registerMemoryTools({tools:{register:d=>{defs.push(d);return()=>{};}}},{service,authority:f.authority,getConfig:()=>f.config}));
 const text=await defs.find(tool=>tool.name.endsWith('search')).execute({domain:'personal',query:'',limit:10},exec);
 assert(text.length<=12000);
 const lone=/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
 for(const item of JSON.parse(text).items){
  assert.match(item.title,/…$/);assert.match(item.applicability,/…$/);
  assert(!lone.test(item.title));assert(!lone.test(item.applicability));
 }
});
test('original opt-in cannot grant missing proof or background Agent access',async t=>{
 const f=fixture(t,true),tool=f.defs.get('memory_portal_source');assert(tool);f.agent.session.header.origin='subagent';
 await assert.rejects(tool.execute({domain:'personal',cardId:'c',revision:1,sourceRef:'x'.repeat(43)},{agent:f.agent,signal:new AbortController().signal}),/original_unavailable/);
});
test('tool cancellation is included in issued context without copying it',async t=>{
 const f=fixture(t),controller=new AbortController();const issued=f.authority.forAgent(f.agent,{signal:controller.signal});controller.abort();assert.throws(()=>issued.assert(),{name:'AbortError'});
 await assert.rejects(f.defs.get('memory_portal_search').execute({domain:'personal',query:''},{agent:f.agent,signal:controller.signal}),/aborted/i);
});

test('I4 every Agent team read needs an existing endpoint-bound grant and never provisions',async t=>{
 const f=fixture(t,true),endpoint='https://team.example.invalid/v4',token='synthetic-team-read-token-12345';let registrations=0,writes=0,record;
 const operations=[];f.config.teamEndpoint=endpoint;f.config.workspaces={['native']:{projectId:'api'}};
 f.config.teamCredentials=createTeamCredentials({credentials:{readRecord:async()=>record,modifyRecord:async(_key,fn)=>{const next=await fn(record);if(next){writes++;record=next;}}},fetch:async()=>{registrations++;return Response.json({ok:true,token},{status:201});}});
 t.mock.method(globalThis,'fetch',async(_url,init)=>{const {operation}=JSON.parse(init.body);operations.push(operation);return Response.json({ok:true,revision:'0',result:operation==='facts'?{revision:'0'}:operation==='search'||operation==='semanticSearch'?{items:[],nextCursor:null,incomplete:false}:null});});
 // Exercise the credential gate even when the separate foreground source gate is satisfied.
 f.agent.status='running';f.agent.ctx.agents.currentInitiator=()=>f.agent;f.agent.ctx.agents.turnBoundaryOf=()=>({openTurnStartSeq:5});
 const exec={agent:f.agent,signal:new AbortController().signal};
 for(const [name,args] of [['search',{query:''}],['detail',{cardId:'c'}],['evidence',{cardId:'c'}]])await assert.rejects(f.defs.get('memory_portal_'+name).execute({domain:'team',...args},exec),/team_credentials_unavailable/);
 await assert.rejects(f.defs.get('memory_portal_source').execute({domain:'team',cardId:'c',revision:1,sourceRef:'x'.repeat(43)},exec),/original_unavailable|team_credentials_unavailable/);
 assert.deepEqual({registrations,writes,operations},{registrations:0,writes:0,operations:[]});
 record={kind:'grant',payload:{endpoint:'https://different.invalid/v4',token}};await assert.rejects(f.defs.get('memory_portal_search').execute({domain:'team',query:''},exec),/team_credentials_unavailable/);assert.equal(registrations,0);
 record={kind:'grant',payload:{endpoint,token}};const result=JSON.parse(await f.defs.get('memory_portal_search').execute({domain:'team',query:''},exec));assert.deepEqual(result.items,[]);assert.ok(operations.length>0);assert.equal(writes,0);assert.equal(registrations,0);
});

test('read tool descriptions disclose async backfill and preserve v4 compact summary fields',async t=>{
 const f=fixture(t,true),exec={agent:f.agent,signal:new AbortController().signal};
 for(const [name,tool] of f.defs.entries()){
  assert.doesNotMatch(tool.description,/Never\s+[^.]*shares/i,`${name} still claims never shares`);
  if(name!=='memory_portal_source')assert.match(tool.description,/asynchronous background backfill/i);
 }
 const items=[{cardId:'card-v4-1',revision:2,shareScope:'shareable',kind:'fact',title:'v4',applicability:'demo',firstSourceAt:0,lastSourceAt:null,sourceTime:{trust:'unknown',usable:0,total:0},hasRefutation:true,content:'x'.repeat(13000)}];
 const service={read:async()=>({revision:'2',items,nextCursor:'cur-1',incomplete:true,truncated:false})};
 const defs=[];t.after(registerMemoryTools({tools:{register:d=>{defs.push(d);return ()=>{};}}},{service,authority:f.authority,getConfig:()=>f.config}));
 const text=await defs.find(tool=>tool.name.endsWith('search')).execute({domain:'personal',query:'',view:'summary'},exec);
 assert(text.length<=12000);
 const parsed=JSON.parse(text);
 assert.equal(parsed.truncated,true);
 assert.equal(parsed.incomplete,true);
 assert.equal(parsed.nextCursor,'cur-1');
 assert.equal(parsed.items[0].cardId,'card-v4-1');
 assert.equal(parsed.items[0].shareScope,'shareable');
 assert.equal(parsed.items[0].hasRefutation,true);
 assert.strictEqual(parsed.items[0].firstSourceAt,0);
 assert.strictEqual(parsed.items[0].lastSourceAt,null);
 assert.equal(parsed.items[0].detailsOmitted,true);
});
