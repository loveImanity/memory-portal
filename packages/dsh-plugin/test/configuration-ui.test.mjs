import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {all,text,clone,deferred} from './client-fixture.mjs';
const reviewDefaults={enabled:true,maxIterations:10,maxToolCalls:30,timeoutSeconds:600,idleMs:30000,minIntervalMs:60000,fallbackMs:180000,dialogTokens:32768,lookbackTurns:10,batchTurns:20,maxContextChars:24000,persistWatermark:false,agentTeams:'pause',maxTokens:8192};
const reviewBounds={maxIterations:[1,50],maxToolCalls:[1,150],timeoutSeconds:[1,3600],idleMs:[5000,86400000],minIntervalMs:[5000,86400000],fallbackMs:[5000,86400000],dialogTokens:[1,32768],lookbackTurns:[0,10],batchTurns:[1,20],maxContextChars:[1000,1000000],maxTokens:[128,8192]};
// Compile client/configuration.mjs directly in memory (bundle.js rebuild is owned by F8)
// using the exact single-line named import/export rules from scripts/build-client.mjs.
const configSource=(()=>{
 let code=readFileSync(new URL('../client/configuration.mjs',import.meta.url),'utf8').replace(/\r\n/g,'\n');
 code=code.replace(/^import \{([\w, ]+)\} from '([^']+)';$/gm,(_line,names,target)=>{
  assert.equal(target,'react',`Unsupported Client import: ${target}`);
  return `const {${names.replace(/ as /g,':')}}=require('react');`;
 });
 const exported=[];
 code=code.replace(/^export ((?:const|function) (\w+))/gm,(_line,definition,key)=>{exported.push(key);return definition;});
 assert.doesNotMatch(code,/^\s*(?:import|export)\b|\bimport\s*\(/m,'Unresolved Client module syntax: configuration');
 code=code.replace("/*__EMBEDDED_CSS__*/''",JSON.stringify(readFileSync(new URL('../client/configuration.css',import.meta.url),'utf8').replace(/\r\n/g,'\n')));
 return `(function(require){\n'use strict';\n${code}\nreturn {${exported.join(',')}};\n})`;
})();
function mountConfigSource(props,{timers}={}){
 let index=0,instance,tree,dirty=false;const instances=new Map();
 const react={
  createElement:(type,p,...children)=>({type,props:p??{},children:children.flat(Infinity)}),
  useState(initial){const hooks=instance.hooks,i=index++;if(!(i in hooks))hooks[i]=typeof initial==='function'?initial():initial;return [hooks[i],v=>{const value=typeof v==='function'?v(hooks[i]):v;if(!Object.is(value,hooks[i])){hooks[i]=value;dirty=true;}}];},
  useRef:initial=>instance.hooks[index++]??={current:initial},
  useEffect(fn,deps){const i=index++,old=instance.hooks[i];if(!old||!deps||!old.deps||deps.length!==old.deps.length||deps.some((dep,j)=>!Object.is(dep,old.deps[j])))instance.hooks[i]={deps,pending:fn,cleanup:old?.cleanup};},
  useSyncExternalStore(subscribe,getSnapshot){const [,update]=react.useState(getSnapshot);react.useEffect(()=>subscribe(()=>update(getSnapshot())),[subscribe,getSnapshot]);return getSnapshot();},
 };
 const factory=vm.runInNewContext(configSource,{AbortController,AbortSignal,URL,console,crypto:globalThis.crypto,...(timers??{setTimeout:(fn,ms)=>setTimeout(fn,ms).unref(),clearTimeout})});
 const mod=factory(name=>{assert.equal(name,'react');return react;});
 const component=mod.createConfigurationPage();
 let currentProps=props;
 function render(next=currentProps){
  currentProps=next;dirty=false;const seen=new Set();
  function resolve(node,path){
   if(!node||typeof node!=='object')return node;
   if(typeof node.type==='function'){
    const key=JSON.stringify([path,node.type.name,node.props.key]);seen.add(key);
    instance=instances.get(key)??{hooks:[]};instances.set(key,instance);index=0;
    return resolve(node.type(node.props),`${path}/${key}`);
   }
   return {...node,children:node.children.map((x,i)=>resolve(x,`${path}/${x?.props?.key??i}`))};
  }
  tree=resolve(react.createElement(component,currentProps),'root');
  for(const [key,old] of instances)if(!seen.has(key)){for(const hook of old.hooks)hook?.cleanup?.();instances.delete(key);}
  for(const value of instances.values())for(const hook of value.hooks)if(hook?.pending){hook.cleanup?.();hook.cleanup=hook.pending();delete hook.pending;}
  return tree;
 }
 function unmount(){for(const value of instances.values())for(const hook of value.hooks)hook?.cleanup?.();instances.clear();tree=null;}
 return {mod,render,unmount,async ready(){for(let i=0;i<8;i++){await new Promise(r=>setImmediate(r));render();if(i>0&&!dirty)return tree;}return tree;},get tree(){return tree;}};
}
function mount(rpc,{view='page',language='en',sessionId,timers}={}){
 const dict={};
 const mounted=mountConfigSource({view,rpc,t:key=>dict[key]??key,sessionId},{timers});
 Object.assign(dict,mounted.mod.configurationLocales[language]);
 mounted.render();
 return Object.assign(mounted,{updateRpc:r=>mounted.render({view,rpc:r,t:key=>dict[key]??key,sessionId})});
}
function button(v,label){const n=all(v.tree,x=>x.type==='button'&&text(x)===label)[0];assert.ok(n,`missing button ${label}`);return n;}
function control(v,label,type='input'){const n=all(v.tree,x=>x.type===type&&x.props['aria-label']===label)[0];assert.ok(n,`missing control ${label}`);return n;}
function change(v,label,value,type='input'){const n=control(v,label,type);n.props.onChange({target:typeof value==='boolean'?{checked:value}:{value}});v.render();}
async function click(v,label){const node=button(v,label);assert.notEqual(node.props.disabled,true,`button disabled: ${label}`);const task=node.props.onClick();v.render();await task;return v.render();}
const workspace={nativeWorkspaceId:'native-one',storageId:'storage-one',title:'Project One',path:'F:/work/one'};
const workspace2={nativeWorkspaceId:'native-two',storageId:'storage-two',title:'Project Two',path:'F:/work/two'};
const config={enabled:true,dataDir:'F:/memory/custom',teamEndpoint:'https://team.example/v4',workspaces:{'storage-one':{projectId:'project'}}};
function fixture({existing=config,canSave=true,handle}={}){const calls=[];let saved=clone(existing);let revision='rev-one';const bootstrap=()=>({revision,config:clone(saved),defaults:{review:reviewDefaults,enabled:false,dataDir:'F:/memory/default',historyEnabled:true,originalTool:false,username:'sy'},effectiveDataDir:saved.dataDir??'F:/memory/default',workspaces:[workspace,workspace2],canSave,activation:{state:'active'},reviewBounds});return {calls,bootstrap,setSaved(value,rev='rev-two'){saved=clone(value);revision=rev;},rpc:async(ep,p,signal)=>{calls.push({ep,p:clone(p),signal});if(handle){const result=await handle(ep,p,signal,{bootstrap,setSaved:value=>{saved=clone(value);revision='rev-two';}});if(result!==undefined)return result;}if(ep==='bootstrap')return {ok:true,value:bootstrap()};if(ep==='team-access'||ep==='save-team-token')return {ok:true,value:{configured:true}};if(ep==='test-team')return {ok:true,value:{configured:true,latencyMs:8}};if(ep==='check-data-dir')return {ok:true,value:{dataDir:p.dataDir??'F:/memory/default'}};if(ep==='save'){saved=clone(p.config);revision='rev-two';return {ok:true,value:{revision,config:clone(saved),effectiveDataDir:bootstrap().effectiveDataDir}};}throw Error('unexpected RPC '+ep);}};}
test('anonymous access shows no token prompt; existing project choice stages the same editable input',async()=>{
 const f=fixture({handle:ep=>ep==='team-access'?{ok:true,value:{configured:true,anonymous:true}}:ep==='team-projects'?{ok:true,value:{projects:['demo','研发平台'],truncated:false}}:undefined});
 const v=mount(f.rpc);await v.ready();await click(v,'Workspaces');await v.ready();assert.match(text(v.tree),/No credential required/i);
 assert.equal(all(v.tree,n=>n.props.type==='password'||text(n)==='Replace access token').length,0);
 const label='Existing project · Project Two';assert.match(text(control(v,label,'select')),/研发平台/);change(v,label,'研发平台','select');
 assert.equal(control(v,'Remote project ID · Project Two').props.value,'研发平台');assert(!f.calls.some(x=>x.ep==='save'));
 change(v,'Remote project ID · Project Two','manual');await click(v,'Confirm project · Project Two');await v.ready();
 assert.equal(f.bootstrap().config.workspaces['storage-two'].projectId,'manual');assert.equal(f.calls.filter(x=>x.ep==='team-projects').length,1);
});
test('a slow catalog cannot show projects from an abandoned endpoint and errors allow manual entry',async()=>{
 const pending=deferred();const f=fixture({handle:ep=>ep==='team-projects'?pending.promise:undefined});const v=mount(f.rpc);await v.ready();await click(v,'Workspaces');await v.ready();
 assert.equal(f.calls.filter(x=>x.ep==='team-projects').length,1);change(v,'Team endpoint','https://new.example/v4');
 pending.resolve({ok:true,value:{projects:['obsolete-private-project']}});await v.ready();assert.doesNotMatch(text(v.tree),/obsolete-private-project/);
 const bad=mount(fixture({handle:ep=>ep==='team-projects'?{ok:false,error:{code:'connection_failed',message:'secret unsafe error'}}:undefined}).rpc);
 await bad.ready();await click(bad,'Workspaces');await bad.ready();assert.match(text(bad.tree),/enter.*manually/i);assert.doesNotMatch(text(bad.tree),/secret unsafe error/);assert.equal(control(bad,'Remote project ID · Project Two').props.disabled,false);
});
test('saved team address automatically checks credentials and displays disabled guidance',async()=>{
 const f=fixture({existing:{enabled:true,teamEndpoint:'https://team.example/v4'},handle:async ep=>ep==='team-access'?{ok:false,error:{code:'registration_disabled',message:'ignored remote text'}}:undefined});
 const v=mount(f.rpc,{language:'zh'});for(let i=0;i<3;i++)await v.ready();
 assert.equal(f.calls.filter(x=>x.ep==='team-access').length,1);
 assert.match(text(v.tree),/当前已关闭自动注册，请联系team-server管理员获取访问凭证/);
 assert.doesNotMatch(text(v.tree),/ignored remote text/);
 assert.equal(control(v,'团队访问凭证').props.type,'password');
});


const pathA='F:/memory/default',pathB='F:/memory/new';
const localBoot=config=>({revision:'rev-one',config,defaults:{dataDir:pathA,review:reviewDefaults},effectiveDataDir:config.dataDir??pathA,canSave:true,activation:{state:'disabled'},reviewBounds});
const noOwnedSecrets=()=>/Owner ID|Extraction HTTPS endpoint|Model API-key environment variable/i;
function localFixture(config={enabled:false},overrides={}){
 const calls=[];let saved=clone(config);
 return {calls,rpc:async(ep,p,signal)=>{calls.push({ep,p:clone(p),signal});if(overrides[ep])return overrides[ep](p,signal);
   if(ep==='bootstrap')return {ok:true,value:{...localBoot(saved),revision:calls.some(c=>c.ep==='save')?'rev-two':'rev-one'}};
   if(ep==='check-data-dir')return {ok:true,value:{dataDir:p.dataDir??pathA}};
   if(ep==='save'){saved=clone(p.config);return {ok:true,value:{...localBoot(saved),revision:'rev-two'}};}
   if(ep==='models')return {ok:true,value:{effective:{provider:'provider-one',model:'vendor/model',source:'session'},groups:[{id:'provider-one',name:'Provider One',models:[{id:'vendor/model',name:'Catalog Model'}]}],failures:[]}};
   if(ep==='test-team')return {ok:true,value:{principalId:'alice',role:'contributor',latencyMs:3}};
 }};
}

function timerHarness(){
 const pending=new Map();let seq=0;
 return {timers:{setTimeout(fn,ms){pending.set(++seq,{fn,ms});return seq;},clearTimeout(id){pending.delete(id);}},
  delays:()=>[...pending.values()].map(job=>job.ms),fire(){for(const [id,job] of [...pending]){pending.delete(id);job.fn();}}};
}
test('text autosave coalesces edits, waits for IME, flushes on blur and cancels on disposal',async()=>{
 const timer=timerHarness(),f=fixture(),v=mount(f.rpc,timer);await v.ready();const saves=()=>f.calls.filter(c=>c.ep==='save');
 const field=()=>control(v,'Username');field().props.onCompositionStart();change(v,'Username','zh');timer.fire();assert.equal(saves().length,0);
 field().props.onCompositionEnd({target:{value:'中'}});change(v,'Username','中文');assert.deepEqual(timer.delays(),[600]);timer.fire();await v.ready();
 assert.deepEqual(saves().map(x=>x.p.config.username),['中文']);change(v,'Username','第二次');field().props.onBlur();await v.ready();timer.fire();assert.equal(saves().length,2);
 change(v,'Username','未提交');v.unmount();timer.fire();assert.equal(saves().length,2);
});
test('invalid duration, unfinished destination and directory cannot leak into disabling memory',async()=>{
 const f=fixture(),v=mount(f.rpc);await v.ready();change(v,'Idle delay (seconds)','4.');change(v,'Team endpoint','https://pending');change(v,'Private data directory',pathB);
 change(v,'Enable Memory Portal',false);await v.ready();assert.deepEqual(f.calls.find(c=>c.ep==='save').p.config,{...config,enabled:false});
 assert.equal(control(v,'Idle delay (seconds)').props.value,'4.');assert.equal(control(v,'Team endpoint').props.value,'https://pending');assert.equal(control(v,'Private data directory').props.value,pathB);
});
test('an address cancellation cannot discard the reviewed library destination',async()=>{
 const f=fixture(),v=mount(f.rpc);await v.ready();change(v,'Private data directory',pathB);await v.ready();
 change(v,'Team endpoint','https://pending.example/v4');await click(v,'Cancel');await click(v,'Confirm directory change');await v.ready();
 assert.equal(f.calls.find(x=>x.ep==='save').p.confirmedDataDir,pathB);
});
test('the master switch remains distinct and the review toggle has no duplicate heading',async()=>{
 const v=mount(fixture().rpc);await v.ready();assert.equal(all(v.tree,n=>n.type==='h3'&&text(n)==='Automatic idle review').length,0);
 assert.equal(control(v,'Automatic idle review').props.role,'switch');assert.equal(control(v,'Enable Memory Portal').props.role,'switch');
});
test('confirmed server and project changes are separate; new projects cannot bind to a stale server',async()=>{
 const f=fixture(),v=mount(f.rpc);await v.ready();change(v,'Team endpoint','https://new.example/v4');change(v,'Remote project ID · Project One','changed');
 assert.equal(button(v,'Confirm project · Project One').props.disabled,true);await click(v,'Confirm server');await v.ready();
 assert.equal(f.calls.find(c=>c.ep==='save').p.config.workspaces['storage-one'].projectId,'project');await click(v,'Confirm project · Project One');await v.ready();
 assert.equal(f.bootstrap().config.workspaces['storage-one'].projectId,'changed');
});
test('correcting a rejected field back to its saved value clears the error without a retry',async()=>{
 const f=fixture({existing:{enabled:true,username:'old'},handle:ep=>ep==='save'?{ok:false,error:{code:'invalid_configuration'}}:ep==='models'?{ok:true,value:{groups:[]}}:undefined}),v=mount(f.rpc);await v.ready();
 change(v,'Username','denied');control(v,'Username').props.onBlur();await v.ready();assert.equal(control(v,'Username').props['aria-invalid'],true);
 change(v,'Username','old');assert.equal(all(v.tree,n=>n.props.role==='alert').length,0);assert.equal(f.calls.filter(c=>c.ep==='save').length,1);
});
test('workspace filter matches IDs without changing the saved configuration',async()=>{
 const f=fixture(),v=mount(f.rpc);await v.ready();await click(v,'Workspaces');change(v,'Search workspaces','STORAGE-two');
 const rows=all(v.tree,x=>x.type==='details'&&x.props.className==='mp-config-workspace');assert.equal(rows.length,1);assert.match(text(rows[0]),/Project Two/);assert.ok(!rows[0].props.open);assert(!f.calls.some(c=>c.ep==='save'));
});
test('a lost reply with a mismatched readback stops the queue before newer edits',async()=>{
 const lost=deferred(),f=fixture({handle:ep=>ep==='save'?lost.promise:undefined}),v=mount(f.rpc);await v.ready();
 change(v,'Enable Memory Portal',false);change(v,'History distillation',false);lost.reject(Error('not for display'));await v.ready();
 assert.equal(f.calls.filter(c=>c.ep==='save').length,1);assert.match(text(v.tree),/not confirmed/i);assert.equal(control(v,'History distillation').props.checked,false);
});
test('default path preview and override require an explicit old-to-new confirmation; cancellation does not save',async()=>{
 const f=localFixture(),v=mount(f.rpc);await v.ready();assert.match(text(v.tree),/F:\/memory\/default/);assert.doesNotMatch(text(v.tree),noOwnedSecrets());
 await click(v,'Use a custom directory');change(v,'Private data directory',pathB);await v.ready();
 assert.deepEqual(f.calls.find(x=>x.ep==='check-data-dir').p,{dataDir:pathB});
 assert.match(text(v.tree),/F:\/memory\/default\s*\u2192\s*F:\/memory\/new/);assert.match(text(v.tree),/not automatically migrate, merge, or delete/i);
 await click(v,'Cancel directory change');assert.equal(f.calls.some(x=>x.ep==='save'),false);
 await click(v,'Use a custom directory');change(v,'Private data directory',pathB);await v.ready();await click(v,'Confirm directory change');assert.equal(f.calls.find(x=>x.ep==='save').p.config.dataDir,pathB);assert.equal(f.calls.find(x=>x.ep==='save').p.confirmedDataDir,pathB);
});

test('advanced extraction context is available in General with defaults and autosaves',async()=>{
 const f=localFixture({enabled:false}),timer=timerHarness(),v=mount(f.rpc,timer);await v.ready();
 assert.equal(all(v.tree,x=>x.type==='summary'&&text(x)==='Advanced extraction').length,1);
 assert.equal(control(v,'Previous conversation turns').props.value,'5');
 assert.equal(control(v,'Context token budget').props.value,'4096');
 change(v,'Previous conversation turns','3');timer.fire();await v.ready();
 assert.deepEqual(f.calls.find(x=>x.ep==='save').p.config.extractionContext,{previousTurns:3});
});

test('restore default omits dataDir and previews the reverse transition',async()=>{
 const f=localFixture({dataDir:pathB}),v=mount(f.rpc);await v.ready();await click(v,'Restore default directory');await v.ready();
 assert.deepEqual(f.calls.find(x=>x.ep==='check-data-dir').p,{});assert.match(text(v.tree),/F:\/memory\/new\s*\u2192\s*F:\/memory\/default/);
 await click(v,'Confirm directory change');assert.equal(Object.hasOwn(f.calls.find(x=>x.ep==='save').p.config,'dataDir'),false);assert.equal(f.calls.find(x=>x.ep==='save').p.confirmedDataDir,pathA);
});

test('legacy data format appears as soon as a directory is checked, not as a save success',async()=>{
 const f=localFixture({enabled:false},{'check-data-dir':async()=>({ok:false,error:{code:'legacy_local_library_unsupported',message:'secret raw data'}})}),v=mount(f.rpc);await v.ready();
 await click(v,'Use a custom directory');change(v,'Private data directory',pathB);await v.ready();
 assert.match(text(v.tree),/old.*library format|legacy.*format/i);assert.doesNotMatch(text(v.tree),/secret raw data|Saved\./);assert.equal(all(v.tree,x=>x.type==='button'&&text(x)==='Confirm directory change').length,0);assert.equal(f.calls.some(x=>x.ep==='save'),false);
});

test('listed DSH workspaces show read-only paths and independent Chinese project settings',async()=>{
 const f=fixture(),v=mount(f.rpc);await v.ready();
  await click(v,'Workspaces');const [first]=all(v.tree,n=>n.type==='section'&&n.props['aria-label']==='Workspaces');
 assert.equal(first.props['aria-label'],'Workspaces');
 assert.ok(text(first).includes(workspace.storageId));assert.ok(text(first).includes(workspace2.storageId));
 const fields=all(first,n=>n.type==='input');
 assert.equal(fields.filter(n=>n.props.type!=='search').length,6);assert.ok(fields.every(n=>!n.props.value?.startsWith('F:/')));
 assert.doesNotMatch(text(first),/Team ID|Add team mapping/);
 for(const title of ['Project One','Project Two'])for(const name of ['Auto distill','Contribute remotely'])assert.equal(control(v,name+' · '+title).props.checked,true);
 change(v,'Remote project ID · Project Two','研发平台');change(v,'Auto distill · Project Two',false);
  await v.ready();assert.equal(f.calls.find(x=>x.ep==='save').p.config.workspaces['storage-two'].projectId,undefined);await click(v,'Confirm project · Project Two');await v.ready();await click(v,'Test connection · Project Two');
 assert.deepEqual(f.calls.filter(x=>x.ep==='save').at(-1).p.config.workspaces,{'storage-one':{projectId:'project'},'storage-two':{projectId:'研发平台',autoDistill:false}});
 assert.deepEqual(f.calls.find(x=>x.ep==='test-team').p,{workspaceId:'storage-two',projectId:'研发平台'});
 const reopened=mount(f.rpc);await reopened.ready();assert.equal(control(reopened,'Remote project ID · Project Two').props.value,'研发平台');assert.equal(control(reopened,'Contribute remotely · Project Two').props.checked,true);
});
test('catalog offers effective follow mode and a fixed provider/model; following removes the override',async()=>{
 const f=localFixture(),v=mount(f.rpc);await v.ready();assert.doesNotMatch(text(v.tree),noOwnedSecrets());assert.match(text(v.tree),/Follow DSH model/);
 await click(v,'Load model catalog');assert.match(text(v.tree),/provider-one\s*\/\s*vendor\/model/);
 change(v,'Extraction model','1','select');await v.ready();assert.deepEqual(f.calls.filter(x=>x.ep==='save')[0].p.config.extractionModel,{provider:'provider-one',model:'vendor/model'});
 change(v,'Extraction model','','select');await v.ready();assert.equal(Object.hasOwn(f.calls.filter(x=>x.ep==='save')[1].p.config,'extractionModel'),false);
});

test('summary is lightweight; empty setup has the same top switch and groups, no footer or secrets',async()=>{
 const f=fixture({existing:{}});const summary=mount(f.rpc,{view:'summary'});await summary.ready();assert.equal(f.calls.length,0);assert.match(text(summary.tree),/private|memory/i);
  const v=mount(f.rpc);await v.ready();assert.equal(all(v.tree,n=>n.type==='input')[0].props['aria-label'],'Enable Memory Portal');assert.equal(f.calls.some(x=>x.ep==='save'),false);
  for(const name of ['General','Workspaces','Team connection','Storage & privacy'])assert.ok(button(v,name));
 assert.doesNotMatch(text(v.tree),noOwnedSecrets());assert.equal(all(v.tree,n=>n.type==='input'&&n.props.type==='password').length,0);
  await click(v,'Team connection');assert.ok(control(v,'Team endpoint'));assert.equal(all(v.tree,n=>n.type==='button'&&text(n)==='Save changes').length,0);
});

test('workspace policies save without a remote project or endpoint and show local-only status',async()=>{
 const f=fixture({existing:{enabled:false}});const v=mount(f.rpc);await v.ready();
 assert.equal(control(v,'Contribute remotely · Project Two').props.checked,true);
 assert.match(text(v.tree),/No remote project/);
 assert.equal(button(v,'Test connection · Project Two').props.disabled,true);
 change(v,'Auto distill · Project Two',false);await v.ready();
 const value=f.calls.find(x=>x.ep==='save').p.config;
 assert.deepEqual(value.workspaces,{'storage-two':{autoDistill:false}});assert.equal(value.teamEndpoint,undefined);
});

test('any binding change invalidates a successful connection result without leaking error messages',async()=>{
 const f=fixture();const v=mount(f.rpc);await v.ready();await click(v,'Test connection · Project One');assert.match(text(v.tree),/8 ms/);
 change(v,'Remote project ID · Project One','changed');assert.match(text(v.tree),/test again|stale/i);assert.doesNotMatch(text(v.tree),/Connected as alice/);
});

test('an in-flight probe cannot apply identity or success after its binding changes',async()=>{
 const pending=deferred();const f=fixture({handle:ep=>ep==='test-team'?pending.promise:undefined});const v=mount(f.rpc);await v.ready();
 const task=button(v,'Test connection · Project One').props.onClick();v.render();change(v,'Remote project ID · Project One','other');
 const call=f.calls.find(x=>x.ep==='test-team');assert.equal(call.signal.aborted,true);pending.resolve({ok:true,value:{principalId:'wrong-old',role:'reviewer',latencyMs:2}});await task;v.render();
 assert.doesNotMatch(text(v.tree),/wrong-old|Connected as/);assert.equal(control(v,'Remote project ID · Project One').props.value,'other');
});

test('dirty refresh requires explicit discard and never silently advances the save revision',async()=>{
 const f=fixture();const v=mount(f.rpc);await v.ready();change(v,'Team endpoint','https://pending.example/v4');f.setSaved({...clone(config),historyEnabled:true});
 await click(v,'Refresh status');assert.equal(control(v,'Team endpoint').props.value,'https://pending.example/v4');assert.equal(f.calls.filter(x=>x.ep==='bootstrap').length,1);
 await click(v,'Keep editing');await click(v,'Confirm server');await v.ready();assert.equal(f.calls.find(x=>x.ep==='save').p.revision,'rev-one');
});

test('conflict preserves the dirty draft until discard/reload is explicitly chosen',async()=>{
 const f=fixture({handle:ep=>ep==='save'?{ok:false,error:{code:'config_conflict',message:'do not expose token secret',details:{}}}:undefined});const v=mount(f.rpc);await v.ready();change(v,'History distillation',false);
 await v.ready();assert.match(text(v.tree),/changed elsewhere|conflict/i);assert.doesNotMatch(text(v.tree),/do not expose token secret/);assert.equal(control(v,'History distillation').props.checked,false);
 f.setSaved({...clone(config),historyEnabled:true});await click(v,'Refresh status');await click(v,'Discard draft and reload');assert.equal(control(v,'History distillation').props.checked,true);
});

test('transport-lost save is confirmed only by a fresh matching bootstrap',async()=>{
 const f=fixture({handle:(ep,p,_s,ctx)=>{if(ep==='save'){ctx.setSaved(p.config);throw Error('socket closed with sensitive text');}}});const v=mount(f.rpc);await v.ready();change(v,'History distillation',false);
 await v.ready();assert.equal(f.calls.filter(x=>x.ep==='bootstrap').length,2);assert.match(text(v.tree),/Saved/);assert.doesNotMatch(text(v.tree),/sensitive text/);
});

test('transport-lost save with mismatching reread preserves draft and reports uncertainty not success',async()=>{
 const f=fixture({handle:ep=>{if(ep==='save')throw Error('lost');}});const v=mount(f.rpc);await v.ready();change(v,'History distillation',false);await v.ready();
 assert.match(text(v.tree),/not confirmed/i);assert.doesNotMatch(text(v.tree),/Saved\./);assert.equal(control(v,'History distillation').props.checked,false);assert.equal(f.calls.filter(x=>x.ep==='save').length,1);
});

test('read-only bootstrap disables edits and save, while unavailable bootstrap has a retry',async()=>{
 const f=fixture({canSave:false});const v=mount(f.rpc);await v.ready();assert.equal(control(v,'Private data directory').props.disabled,true);assert.equal(control(v,'Enable Memory Portal').props.disabled,true);assert.match(text(v.tree),/read.only|editor.*unavailable/i);
 const bad=mount(async()=>({ok:false,error:{code:'forbidden',message:'private server detail',details:{}}}));await bad.ready();assert.ok(button(bad,'Retry'));assert.equal(all(bad.tree,x=>x.type==='input').length,0);assert.doesNotMatch(text(bad.tree),/private server detail/);
});

test('settings for a workspace removed from DSH are not shown or silently dropped',async()=>{
 const old=clone(config);old.workspaces.unregistered={projectId:'private-project'};
 const f=fixture({existing:old});const v=mount(f.rpc);await v.ready();assert.doesNotMatch(text(v.tree),/private-project/);
 change(v,'History distillation',false);await v.ready();assert.deepEqual(f.calls.find(x=>x.ep==='save').p.config.workspaces.unregistered,old.workspaces.unregistered);
});

test('unmount aborts probes and late completions are ignored',async()=>{
 const pending=deferred();const f=fixture({handle:ep=>ep==='test-team'?pending.promise:undefined});const v=mount(f.rpc);await v.ready();const task=button(v,'Test connection · Project One').props.onClick();v.render();v.unmount();assert.equal(f.calls.find(x=>x.ep==='test-team').signal.aborted,true);pending.resolve({ok:true,value:{principalId:'alice',role:'contributor',latencyMs:2}});await task;
});

test('changing injected RPC identity never reloads over a dirty draft',async()=>{
 const f=fixture();const v=mount(f.rpc);await v.ready();change(v,'Team endpoint','https://pending.example/v4');f.setSaved({...clone(config),historyEnabled:true});v.updateRpc((...args)=>f.rpc(...args));await v.ready();assert.equal(control(v,'Team endpoint').props.value,'https://pending.example/v4');assert.equal(f.calls.filter(x=>x.ep==='bootstrap').length,1);
});

test('cancelling a destination change restores the saved value without dispatching',async()=>{
 const f=fixture(),v=mount(f.rpc);await v.ready();change(v,'Team endpoint','https://pending.example/v4');await click(v,'Cancel');assert.equal(control(v,'Team endpoint').props.value,config.teamEndpoint);assert(!f.calls.some(x=>x.ep==='save'));
});

test('a slow save serializes later edits against the new revision, including toggling back',async()=>{
 const pending=deferred();let first=true;const f=fixture({handle:ep=>{if(ep==='save'&&first){first=false;return pending.promise;}}});const v=mount(f.rpc);await v.ready();change(v,'History distillation',false);change(v,'History distillation',true);change(v,'Enable Memory Portal',false);assert.equal(f.calls.filter(x=>x.ep==='save').length,1);pending.resolve({ok:true,value:{revision:'rev-two',config:{...clone(config),historyEnabled:false},effectiveDataDir:config.dataDir}});await v.ready();const saves=f.calls.filter(x=>x.ep==='save');assert.equal(saves.length,2);assert.equal(saves[1].p.revision,'rev-two');assert.equal(saves[1].p.config.historyEnabled,true);assert.equal(saves[1].p.config.enabled,false);
});

test('username is prefilled from Host defaults and a saved token is never shown',async()=>{
 const f=fixture(),v=mount(f.rpc);for(let i=0;i<3;i++)await v.ready();
 assert.equal(control(v,'Username').props.value,'sy');assert.match(text(v.tree),/Team access token configured/);
 assert.equal(all(v.tree,n=>n.type==='input'&&n.props.type==='password').length,0);
});
test('owner can replace a configured token without it being echoed',async()=>{
 const f=fixture(),v=mount(f.rpc);for(let i=0;i<3;i++)await v.ready();
 await click(v,'Replace access token');
 change(v,'Team access token','synthetic-replacement-token-123');await click(v,'Save access token');
 assert.deepEqual(f.calls.find(x=>x.ep==='save-team-token').p,{token:'synthetic-replacement-token-123'});
 assert.doesNotMatch(text(v.tree),/synthetic-replacement-token/);
});
test('failed runtime status is distinct from saved configuration and never echoes arbitrary activation text',async()=>{
 const f=fixture({handle:(ep,_p,_s,ctx)=>{if(ep==='bootstrap'){const value=ctx.bootstrap();value.activation={state:'failed',code:'unsafe-secret-error'};return {ok:true,value};}}});const v=mount(f.rpc);await v.ready();assert.match(text(v.tree),/runtime.*failed|failed.*runtime/i);assert.match(text(v.tree),/not.*activat|not.*ready/i);assert.doesNotMatch(text(v.tree),/unsafe-secret-error/);assert.ok(control(v,'Private data directory'));
});

test('an incomplete safe projection explains read-only status without blaming the editor',async()=>{
 const f=fixture({handle:(ep,_p,_s,ctx)=>{if(ep==='bootstrap'){const value=ctx.bootstrap();value.canSave=false;value.issues=['configuration_projection_incomplete'];return {ok:true,value};}}});const v=mount(f.rpc);await v.ready();assert.match(text(v.tree),/cannot.*represent|safely.*represent|incomplete.*projection/i);assert.doesNotMatch(text(v.tree),/editor unavailable/);assert.equal(control(v,'Private data directory').props.disabled,true);assert.equal(control(v,'Enable Memory Portal').props.disabled,true);
 const zh=mount(f.rpc,{language:'zh'});await zh.ready();assert.match(text(zh.tree),/安全|完整/);assert.doesNotMatch(text(zh.tree),/编辑器不可用/);
});

test('remote team denial is connection access failure, not a Host owner denial',async()=>{
 const f=fixture({handle:ep=>ep==='test-team'?{ok:false,error:{code:'unauthorized',message:'remote-sensitive-detail',details:{}}}:undefined});const v=mount(f.rpc);await v.ready();await click(v,'Test connection · Project One');assert.match(text(v.tree),/access token|rejected/i);assert.doesNotMatch(text(v.tree),/Only the local Host owner|remote-sensitive-detail/);
});

test('source-tool capability and projection save errors have contextual safe guidance',async()=>{
 for(const [code,want]of [['invalid_configuration',/invalid/i],['configuration_projection_incomplete',/cannot.*represent|safely.*represent|incomplete.*projection/i]]){
  const f=fixture({handle:ep=>ep==='save'?{ok:false,error:{code,message:'hidden-details',details:{}}}:undefined});const v=mount(f.rpc);await v.ready();change(v,'History distillation',false);await v.ready();assert.match(text(all(v.tree,n=>n.props.role==='alert')[0]),want);assert.doesNotMatch(text(v.tree),/hidden-details/);
 }
});

test('remote consent scope is always visible with default-on contribution and no quota',async()=>{
 for(const existing of [{},{workspaces:{'storage-one':{contributeRemote:true}}}]){
  const v=mount(fixture({existing}).rpc,{language:'zh'});await v.ready();assert.equal(control(v,'贡献到远程 · Project One').props.checked,true);assert.match(text(v.tree),/开启前的历史对话/);assert.doesNotMatch(text(v.tree),/每会话复盘尝试上限/);
 }
});
test('Chinese locale renders the same storage and registered workspace controls',async()=>{
 const v=mount(fixture().rpc,{language:'zh'});await v.ready();assert.match(text(v.tree),/\u8bbe\u7f6e|\u914d\u7f6e/);assert.equal(control(v,'\u79c1\u6709\u6570\u636e\u76ee\u5f55').props.value,config.dataDir);assert.match(text(v.tree),/storage-one/);assert.equal(control(v,'远程项目 ID · Project One').props.value,'project');
});

test('review controls source defaults and inclusive bounds from Host and save exact millisecond integers',async()=>{
 const f=fixture({existing:{enabled:true,review:{idleMs:5101},semanticRetrieval:{team:false}}}),v=mount(f.rpc);await v.ready();
 assert.equal(control(v,'Idle delay (seconds)').props.value,'5.101');assert.equal(control(v,'Minimum interval (seconds)').props.value,'60');
 assert.equal(control(v,'Lookback turns').props.value,'10');assert.equal(control(v,'Maximum context characters').props.value,'24000');
 assert.equal(control(v,'Maximum extraction output tokens').props.value,'8192');assert.equal(control(v,'Persist attempt watermark').props.checked,false);
 change(v,'Idle delay (seconds)','4.999');assert.equal(control(v,'Idle delay (seconds)').props['aria-invalid'],true);
 change(v,'Idle delay (seconds)','5.001');change(v,'Minimum interval (seconds)','86400');change(v,'Lookback turns','0');
 change(v,'Maximum context characters','1234');change(v,'Maximum extraction output tokens','128');for(const label of ['Idle delay (seconds)','Minimum interval (seconds)','Lookback turns','Maximum context characters','Maximum extraction output tokens'])control(v,label).props.onBlur();await v.ready();change(v,'Persist attempt watermark',true);
 change(v,'Review with Agent Teams','scoped','select');change(v,'Automatic idle review',false);
 await v.ready();
 assert.deepEqual(f.calls.filter(x=>x.ep==='save').at(-1).p.config,{enabled:true,review:{idleMs:5001,minIntervalMs:86400000,lookbackTurns:0,maxContextChars:1234,maxTokens:128,persistWatermark:true,agentTeams:'scoped',enabled:false},semanticRetrieval:{team:false}});
 assert.equal(control(v,'Idle delay (seconds)').props.value,'5.001');
});

test('typed seconds preserve intermediate text but save only exact bounded milliseconds',async()=>{
 const f=fixture({existing:{enabled:true,review:{maxTokens:8192}}}),v=mount(f.rpc);await v.ready();
 const label='Idle delay (seconds)';
 for(const [value,disabled] of [['5',false],['5.',true],['5.0',false],['5.00',false],['5.001',false],['5.0011',true],['86400.001',true],['5.001',false]]){
  change(v,label,value);assert.equal(control(v,label).props.value,value);assert.equal(control(v,label).props['aria-invalid'],disabled,value);
 }
 assert.equal(control(v,label).props.type,'text');assert.equal(control(v,label).props.inputMode,'decimal');
 control(v,label).props.onBlur();await v.ready();assert.deepEqual(f.calls.find(x=>x.ep==='save').p.config,{enabled:true,review:{maxTokens:8192,idleMs:5001}});
});

test('known committed credential is shown separately from the failed connectivity probe and never retried',async()=>{
 for(const code of ['request_aborted','connection_failed']){
  const f=fixture({handle:ep=>ep==='test-team'?{ok:false,error:{code,message:'do not echo secret',details:{credentialCommitted:true}}}:ep==='team-access'?{ok:true,value:{configured:false}}:undefined});
  const v=mount(f.rpc);await v.ready();await click(v,'Test connection · Project One');await v.ready();
  assert.match(text(v.tree),/Credential saved.*connection test (?:failed|was cancelled)/i);assert.match(text(v.tree),/Team access token configured/);
  assert.doesNotMatch(text(v.tree),/do not echo|Connected/);assert.equal(f.calls.filter(x=>x.ep==='test-team').length,1);
  assert.equal(f.calls.filter(x=>x.ep==='team-access').length,1);
 }
});

test('removing the only visible project field retains its previously saved nested workspace group',async()=>{
 const f=fixture(),v=mount(f.rpc);await v.ready();change(v,'Remote project ID · Project One','');await click(v,'Confirm project · Project One');await v.ready();
 assert.deepEqual(f.calls.find(x=>x.ep==='save').p.config.workspaces,{'storage-one':{}});
});

test('refresh refusal withdraws formerly visible configuration instead of leaving stale private fields',async()=>{
 let deny=false;const f=fixture({handle:ep=>deny&&ep==='bootstrap'?{ok:false,error:{code:'forbidden',message:'hidden details',details:{}}}:undefined});
 const v=mount(f.rpc);await v.ready();assert.match(text(v.tree),/storage-one/);deny=true;await click(v,'Refresh status');
 assert.match(text(v.tree),/only the local Host owner/iu);assert.doesNotMatch(text(v.tree),/storage-one|hidden details/);
 assert.equal(all(v.tree,n=>n.type==='input').length,0);
});

test('the rendered configuration reaches the real Host owner gate before any private settings lookup',async()=>{
 const {createConfigurationHandler}=await import('../src/configuration.mjs');
 const requests=[];let inspected=false;
 const handler=createConfigurationHandler({entry:{get options(){inspected=true;return {config:{dataDir:'F:/synthetic/private'}};}}});
 const view=mount((endpoint,payload,signal)=>{
  requests.push([endpoint,clone(payload)]);return handler(endpoint,clone(payload),signal,{principal:{kind:'guest'}});
 });
 await view.ready();assert.deepEqual(requests,[['bootstrap',{}]]);assert.equal(inspected,false);
 assert.match(text(view.tree),/only the local Host owner/iu);assert.equal(all(view.tree,n=>n.type==='input').length,0);assert.doesNotMatch(text(view.tree),/synthetic\/private/);
});

test('actual Host save acknowledgement has no activation and does not reassert stale disabled status',async t=>{
 const {createConfigurationHandler}=await import('../src/configuration.mjs');
 const {mkdtempSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const root=mkdtempSync(join(tmpdir(),'portal-config-ui-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const entry={options:{config:{enabled:false}}};let activation={state:'disabled'},lastSave;
 const handler=createConfigurationHandler({entry,environment:{DSH_HOME:root},activation:()=>activation,configEditor:{async edit(_entry,change){entry.options.config=change(entry.options.config);}}});
 const v=mount(async(ep,p,signal)=>{const result=await handler(ep,clone(p),signal,{principal:{kind:'owner'}});if(ep==='save')lastSave=result;return result;});
 await v.ready();assert.match(text(v.tree),/Memory is disabled/);
 change(v,'Enable Memory Portal',true);await v.ready();
 assert.equal(lastSave.ok,true);assert.equal(Object.hasOwn(lastSave.value,'activation'),false);assert.equal(lastSave.value.config.enabled,true);
 assert.match(text(v.tree),/Saved/);assert.doesNotMatch(text(v.tree),/Memory is disabled/);
 assert.match(text(v.tree),/runtime status.*not confirmed|activation.*unconfirmed/i);
 activation={state:'waiting-dependencies'};await click(v,'Refresh status');await v.ready();assert.match(text(v.tree),/waiting for DSH dependencies/);assert.doesNotMatch(text(v.tree),/not confirmed/);
});

test('a failed model refresh at the same revision and session retires the formerly effective route',async()=>{
 let fail=false;const f=localFixture({enabled:true},{models:async()=>fail?{ok:false,error:{code:'model_catalog_unavailable',message:'internal detail',details:{}}}:{ok:true,value:{groups:[],failures:[],effective:{provider:'former-provider',model:'former-model',source:'session'}}}});
 const v=mount(f.rpc,{sessionId:'synthetic-session'});await v.ready();assert.match(text(v.tree),/Effective extraction route.*former-provider \/ former-model/);
 fail=true;await click(v,'Load model catalog');await v.ready();assert.match(text(v.tree),/model catalog is unavailable/i);
 assert.doesNotMatch(text(v.tree),/Effective extraction route|former-model|internal detail/);
});

test('activeLearning switch, loop bounds, /v4 rejection, and zh/en sync notice copy render and save',async()=>{
 const f=fixture(),v=mount(f.rpc,{language:'zh'});await v.ready();
 assert.equal(control(v,'主动学习').props.checked,true);
 assert.equal(control(v,'最大循环轮数').props.value,'10');
 assert.equal(control(v,'最大工具调用数').props.value,'30');
 assert.equal(control(v,'单次提炼超时（秒）').props.value,'600');
 assert.match(text(v.tree),/可共享记忆在写入时同步、读取发现缺失时异步补传。切换开关或团队地址不会上传记忆。/);
 change(v,'主动学习',false);await v.ready();
 assert.deepEqual(f.calls.find(x=>x.ep==='save').p.config.activeLearning,{enabled:false});
 change(v,'最大循环轮数','51');assert.equal(control(v,'最大循环轮数').props['aria-invalid'],true);
 change(v,'最大循环轮数','12');control(v,'最大循环轮数').props.onBlur();await v.ready();
 assert.equal(f.calls.filter(x=>x.ep==='save').at(-1).p.config.review.maxIterations,12);
 change(v,'团队端点','https://bad.example/v3');assert.equal(control(v,'团队端点').props['aria-invalid'],true);

 const en=mount(fixture().rpc,{language:'en'});await en.ready();
 assert.match(text(en.tree),/Shareable memories sync on write and backfill asynchronously when missing on read\. Toggling settings or changing the team endpoint does not upload memories\./);
});
