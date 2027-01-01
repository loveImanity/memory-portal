import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {existsSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {mountClient,all,text,button,control,deferred,clone} from './client-fixture.mjs';

const bundle=new URL('../client/bundle.js',import.meta.url);
const readBundle=()=>{assert.ok(existsSync(bundle),'native client bundle is missing');return readFileSync(bundle,'utf8');};

test('lazy native Client mounts and releases sidebar, main and row settings; all RPC uses Connection',async()=>{
 let descriptor;
 vm.runInNewContext(readBundle(),{window:{__ModuleLoader__:{load(value){assert.equal(descriptor,undefined);descriptor=value;}}},AbortController,AbortSignal});
 assert.equal(descriptor.id,'memory-portal');
 const requests=[],react={createElement:(type,props)=>({type,props})};
 const nativeGeneration={id:1,host:{home:'synthetic'}};
 const client=descriptor.factory(name=>{assert.equal(name,'react');return react;});
 assert.deepEqual(Array.from(client.inject).sort(),['connection','locale','slots']);
 const entries=new Map(),declarations=new Set(['main','sidebar.panellist']),waiting=new Map(),cleanup=[];let ns;
 const ctx={effect(fn){cleanup.push(fn());},slots:{
  inject(name,callback){waiting.set(name,callback);let release=declarations.has(name)?callback():null;return ()=>{(release??waiting.get(name)?.release)?.();waiting.delete(name);};},
  register(options,component){assert.ok(declarations.has(options.name));entries.set(options.name,{options,component});return ()=>entries.delete(options.name);},
 },locale:{register(name,dictionaries){assert.equal(ns,undefined);ns=dictionaries;return ()=>{ns=undefined;};},bind(){return key=>ns.en[key];}},connection:{generation:{getSnapshot:()=>nativeGeneration,subscribe:()=>()=>{}},rpc:{call(...args){requests.push(args);return Promise.resolve({ok:true,value:{synthetic:true}});}}}};
 assert.equal(entries.size,0);client.apply(ctx);
 assert.equal(entries.get('sidebar.panellist').options.id,'memory-portal');
 const icon=entries.get('sidebar.panellist');assert.equal(icon.options.label(),'Memory Portal');assert.equal(icon.component({size:18,active:true}).props.width,18);
 assert.equal(entries.get('main').options.key,'memory-portal');
 assert.equal(entries.has('plugins.row.config'),false,'late declaration must be supported');
 declarations.add('plugins.row.config');const open=waiting.get('plugins.row.config');open.release=open();
 const settings=entries.get('plugins.row.config');assert.equal(settings.options.key,'memory-portal#memory-portal');
 const main=entries.get('main').options.inject();const row=settings.options.inject();
 assert.equal(main.ConfigurationPage,settings.component);assert.equal(main.access,row.access);
 const epoch=main.access.getSnapshot();
 const signal=new AbortController().signal;
 await epoch.configurationRpc('bootstrap',{},signal);
 await epoch.memoryRpc('catalog',{},signal);
 await epoch.historyRpc('history-workspaces',{},signal);
 assert.deepEqual(requests.map(args=>args.slice(0,3)),[['/memory-portal-config','bootstrap',{}],['/memory-portal-memory','catalog',{}],['/memory-portal-history','history-workspaces',{}]]);
 assert.ok(requests.every(args=>args.length===4&&args[3] instanceof AbortSignal));
 for(const dispose of cleanup.reverse())dispose();
 assert.equal(entries.size,0);assert.equal(waiting.size,0);assert.equal(ns,undefined);
});

test('committed client build is deterministic and the check does not rewrite it',()=>{
 const before=readBundle();
 execFileSync(process.execPath,[fileURLToPath(new URL('../scripts/build-client.mjs',import.meta.url)),'--check']);
 assert.equal(readBundle(),before);
});

const channel={config:'/memory-portal-config',memory:'/memory-portal-memory',history:'/memory-portal-history'};
const ok=value=>({ok:true,value});
const failure=(code,details={})=>({ok:false,error:{code,message:'unsafe internal detail',details}});
const boot=(name='Former',activation='active')=>({config:{enabled:true,dataDir:`F:/synthetic/${name}`},revision:`${name}-revision`,effectiveDataDir:`F:/synthetic/${name}`,defaults:{dataDir:'F:/synthetic/default'},reviewBounds:{},workspaces:[],activation:{state:activation},canSave:true});
const card=title=>({id:'card-one',cardId:'card-one',revision:1,shareScope:'shareable',status:'published',kind:'fact',title,content:title,evidence:[],feedbacks:[],relations:[],visibility:{state:'visible',stateVersion:0,remoteSyncStatus:'committed'}});
function nativeView(handler,{start=true,view='both'}={}){
 let generation=start?{id:1,host:{home:'synthetic'}}:undefined;
 const observers=new Set(),events=new Set(),calls=[],dispose=[];
 const publish=next=>{generation=next;for(const notify of [...observers])notify();if(next)for(const notify of [...events])notify();};
 const mounted=mountClient(client=>{
  const entries=new Map();let dictionary;
  client.apply({effect(fn){dispose.push(fn());},on(event,fn){assert.equal(event,'connection/reset');events.add(fn);return ()=>events.delete(fn);},slots:{inject(_name,fn){return fn();},register(options,component){entries.set(options.name,{options,component});return ()=>entries.delete(options.name);}},locale:{register(_name,dict){dictionary=dict;return ()=>{};},bind(){return key=>dictionary.en[key];}},connection:{interactions:'answer',generation:{getSnapshot:()=>generation,subscribe(fn){observers.add(fn);return ()=>observers.delete(fn);}},rpc:{call(ch,ep,p,signal){const req={ch,ep,p:clone(p),signal,generation: generation?.id};calls.push(req);return handler(req);}}}});
  const main=entries.get('main'),row=entries.get('plugins.row.config');
  const t=key=>dictionary.en[key];
  return ()=>({type:'div',props:{},children:[
   ...(view==='settings'?[]:[{type:'div',props:{id:'main'},children:[{type:main.component,props:{...main.options.inject(),t}}]}]),
   ...(view==='main'?[]:[{type:'div',props:{id:'row'},children:[{type:row.component,props:{...row.options.inject(),t,view:'page'}}]}]),
  ]});
 },{});
 return {mounted,calls,publish,dispose(){mounted.unmount();for(const fn of dispose.reverse())fn();},main:()=>({tree:all(mounted.tree,n=>n.props.id==='main')[0]}),row:()=>({tree:all(mounted.tree,n=>n.props.id==='row')[0]}),observers};
}
const modelResult=(id='old-model')=>ok({groups:[],failures:[],effective:{provider:'synthetic',model:id,source:'dsh-default'}});
const clientWorkspace={storageId:'c'.repeat(64),nativeWorkspaceId:'native-client-fixture',title:'Synthetic workspace',path:'F:/synthetic/client-workspace'};
const catalog=()=>ok({activation:{state:'active'},workspaces:[clientWorkspace],domains:['personal','team'],writeEnabled:true,confirmWrites:false});
const defaultNative=req=>req.ch===channel.config?(req.ep==='models'?modelResult():ok(boot())):req.ep==='catalog'?catalog():ok({revision:'store',value:[card('Former private card')],truncated:false});
const tab=(view,label)=>all(view.tree,n=>n.props.role==='tab'&&text(n)===label)[0];
const activate=async(f,label)=>{tab(f.main(),label).props.onClick();await f.mounted.ready();};
const change=(f,node,target)=>{assert.ok(node);node.props.onChange({target});f.mounted.render();};

test('save denial retires private settings and drafts for both mounted native entrypoints',async()=>{
 let allowed=true;const f=nativeView(req=>req.ep==='save'?failure('forbidden',{accessLoss:'owner'}):!allowed&&req.ep==='bootstrap'?failure('forbidden',{accessLoss:'owner'}):defaultNative(req));
 await f.mounted.ready();await activate(f,'Configuration');
 change(f,control(f.main(),'Private data directory'),{value:'F:/synthetic/Draft'});
 assert.match(text(f.row().tree),/synthetic\/Former/);const handler=control(f.row(),'History distillation').props.onChange;const save=()=>handler({target:{checked:false}});allowed=false;await save();await f.mounted.ready();
 assert.doesNotMatch(text(f.mounted.tree),/synthetic\/Former|old-model|Former private card|unsafe internal detail/);
 assert.match(text(f.mounted.tree),/owner|access/i);assert.equal(control(f.main(),'Private data directory'),undefined);assert.equal(button(f.row(),'Save changes'),undefined);
 await save();assert.equal(f.calls.filter(x=>x.ep==='save').length,1,'retained old callback cannot dispatch');f.dispose();
});

test('detail denial fences private search rows and a pending model result from the other native slot',async()=>{
 const late=deferred();let pending=false;
 const f=nativeView(req=>req.p.operation==='detail'?failure('forbidden',{accessLoss:'owner'}):req.ep==='models'&&pending?late.promise:defaultNative(req));
 await f.mounted.ready();assert.match(text(f.main().tree),/Former private card/);pending=true;
 const models=button(f.row(),'Load model catalog').props.onClick();await button(f.main(),'View details').props.onClick();await f.mounted.ready();
 const signal=f.calls.filter(x=>x.ep==='models').at(-1).signal;
 assert.equal(signal.aborted,true);assert.doesNotMatch(text(f.mounted.tree),/Former private card|synthetic\/Former/);
 late.resolve(modelResult('late-private-model'));await models;await f.mounted.ready();assert.doesNotMatch(text(f.mounted.tree),/late-private-model|Former private card/);f.dispose();
});

test('failed review authentication withdraws the hidden configuration draft and pending route',async()=>{
 const f=nativeView(req=>req.ep==='review-status'?failure('forbidden',{accessLoss:'owner'}):defaultNative(req),{view:'main'});
 await f.mounted.ready();await activate(f,'Configuration');change(f,control(f.main(),'Private data directory'),{value:'F:/synthetic/PrivateDraft'});
 await activate(f,'Review status');assert.doesNotMatch(text(f.mounted.tree),/synthetic\/(?:Former|PrivateDraft)|Former private card/);
 assert.equal(control(f.main(),'Private data directory'),undefined);f.dispose();
});

test('history scope loss retires prior directory and private content with no inferred rollback',async()=>{
 const f=nativeView(req=>{
  if(req.ch!==channel.history)return defaultNative(req);
  if(req.ep==='history-workspaces')return ok({workspaces:[{key:'dir-a',path:'F:/synthetic/PrivateHistory',writable:true}]});
  return failure('history_workspace_unavailable',{accessLoss:'scope'});
 });
 await f.mounted.ready();await activate(f,'History distillation');
 change(f,control(f.main(),'History workspace','select'),{value:'dir-a'});await f.mounted.ready();
 assert.doesNotMatch(text(f.mounted.tree),/PrivateHistory|synthetic\/Former/);
 assert.match(text(f.mounted.tree),/access.*changed|scope.*changed/i);
 assert.equal(f.calls.filter(x=>x.ep==='history-write').length,0);f.dispose();
});

test('native connection loss cancels old operations; replacement repulls and ignores old success and denial',async()=>{
 const lateSave=deferred(),lateModel=deferred();let modelHeld=false;
 const f=nativeView(req=>{
  if(req.ep==='save')return lateSave.promise;
  if(req.ep==='models'&&req.generation===1&&modelHeld)return lateModel.promise;
  if(req.ep==='bootstrap')return ok(boot(req.generation===2?'Fresh':'Former'));
  return defaultNative(req);
 });
 await f.mounted.ready();await activate(f,'Configuration');
 modelHeld=true;const model=button(f.main(),'Load model catalog').props.onClick();
 const save=control(f.row(),'History distillation').props.onChange({target:{checked:false}});f.mounted.render();
 f.publish(undefined);f.mounted.render();assert.doesNotMatch(text(f.mounted.tree),/synthetic\/Former/);
 const saveSignal=f.calls.find(x=>x.ep==='save')?.signal,modelSignal=f.calls.filter(x=>x.ep==='models').at(-1)?.signal;
 assert.equal(saveSignal?.aborted,true);assert.equal(modelSignal?.aborted,true);
 f.publish({id:2,host:{home:'synthetic'}});await f.mounted.ready();
 assert.match(text(f.main().tree),/synthetic\/Fresh/);assert.match(text(f.row().tree),/synthetic\/Fresh/);
 lateSave.resolve(failure('forbidden',{accessLoss:'owner'}));lateModel.resolve(modelResult('old-private-late'));await Promise.all([save,model]);await f.mounted.ready();
 assert.match(text(f.mounted.tree),/synthetic\/Fresh/);assert.doesNotMatch(text(f.mounted.tree),/old-private-late|synthetic\/Former/);
 assert.equal(f.calls.filter(x=>x.ep==='save').length,1);f.dispose();assert.equal(f.observers.size,0);
});

test('a timeout is not an authority denial and CAS conflict still leaves same-epoch draft',async()=>{
 let failed=false;
 const f=nativeView(req=>req.ep==='save'?failure('config_conflict'):req.ep==='models'&&failed?failure('request_aborted'):defaultNative(req),{view:'settings'});
 await f.mounted.ready();change(f,control(f.row(),'History distillation'),{checked:false});failed=true;
 await button(f.row(),'Load model catalog').props.onClick();await f.mounted.ready();assert.equal(control(f.row(),'History distillation').props.checked,false);
 await f.mounted.ready();assert.match(text(f.row().tree),/changed elsewhere/);assert.equal(control(f.row(),'History distillation').props.checked,false);f.dispose();
});

test('an installed-shape HTTP 401 retires private state and retry only repulls fresh owner data',async()=>{
 let status,who='Former';
 const f=nativeView(req=>{
  if(req.ep==='models'&&status)throw Error(`transport failure for ${req.ch}/${req.ep}: HTTP ${status}`);
  if(req.ep==='bootstrap')return ok(boot(who));return defaultNative(req);
 },{view:'settings'});
 await f.mounted.ready();status=503;await button(f.row(),'Load model catalog').props.onClick();await f.mounted.ready();assert.match(text(f.row().tree),/synthetic\/Former/);
 status=401;await button(f.row(),'Load model catalog').props.onClick();await f.mounted.ready();assert.doesNotMatch(text(f.row().tree),/synthetic\/Former/);
 status=undefined;who='Fresh';await button(f.row(),'Recheck access').props.onClick();await f.mounted.ready();assert.match(text(f.row().tree),/synthetic\/Fresh/);
 assert.ok(f.calls.every(req=>['models','bootstrap'].includes(req.ep)));f.dispose();
});

test('losing existing team credentials clears authorized team rows, without treating initial unbound setup as owner refusal',async()=>{
 const workspace={storageId:'a'.repeat(64),nativeWorkspaceId:'a',title:'Synthetic',path:'F:/synthetic/team'};let bound=false,revoked=false;
 const f=nativeView(req=>{
  if(req.ep==='catalog')return ok({...catalog().value,workspaces:[workspace]});
  if(req.ep==='read'&&req.p.domain==='team')return revoked?failure('team_credentials_unavailable',{accessLoss:'team'}):!bound?failure('unbound_team'):ok({revision:'store',value:[card('Private team row')],truncated:false});
  return defaultNative(req);
 });
 await f.mounted.ready();change(f,control(f.row(),'Private data directory'),{value:'F:/synthetic/Pending'});await activate(f,'Team memory');change(f,control(f.main(),'Memory workspace','select'),{value:workspace.storageId});await f.mounted.ready();
 assert.match(text(f.main().tree),/workspace is not bound/iu);assert.ok(tab(f.main(),'Configuration'));
 bound=true;const form=()=>all(f.main().tree,n=>n.type==='form')[0];await form().props.onSubmit({preventDefault(){}});await f.mounted.ready();assert.match(text(f.main().tree),/Private team row/);
 revoked=true;await button(f.main(),'View details').props.onClick();await f.mounted.ready();assert.doesNotMatch(text(f.main().tree),/Private team row/);assert.match(text(f.main().tree),/team service refused access/i);assert.equal(control(f.row(),'Private data directory').props.value,'F:/synthetic/Pending');f.dispose();
});

for(const committed of [true,false])test(`actual team probe HTTP 403 preserves the native settings draft and reports credential commit=${committed}`,async t=>{
 const {createConfigurationHandler}=await import('../src/configuration.mjs'),{TeamClient}=await import('../src/team-client.mjs');
 const {mkdtempSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const dir=mkdtempSync(join(tmpdir(),'portal-denial-ui-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const storageId='a'.repeat(64),token='synthetic-team-credential-1234';
 const peer={principal:{kind:'owner'},signal:new AbortController().signal};
 const entry={options:{config:{enabled:true,teamEndpoint:'https://team.invalid/v4',workspaces:{[storageId]:{projectId:'project'}}}}};
 let provisions=0,probes=0,receipt;
 const configuration=createConfigurationHandler({entry,workspaceRegistry:{list:()=>[{id:storageId,title:'Synthetic project'}]},
  environment:{DSH_HOME:dir},configEditor:{edit(){assert.fail('must not save the draft');}},
  teamCredentials:{async provision(_endpoint,{authorize}){authorize();return {token,committed:++provisions>1&&committed};}},
  teamClientFactory:options=>new TeamClient({...options,fetch:async()=>{probes++;return new Response(JSON.stringify({error:{code:'forbidden'},details:{accessLoss:'owner'}}),{status:403});}}),
 });
 const f=nativeView(async req=>{
  if(req.ch!==channel.config)return defaultNative(req);
  const result=await configuration(req.ep,req.p,req.signal,peer);if(req.ep==='test-team')receipt=result;return result;
 },{view:'settings'});t.after(()=>f.dispose());
 await f.mounted.ready();change(f,control(f.row(),'Remote project ID · Synthetic project'),{value:'other'});
 await button(f.row(),'Test connection · Synthetic project').props.onClick();await f.mounted.ready();
 assert.deepEqual(receipt,{ok:false,error:{code:'forbidden',message:'forbidden',details:committed?{credentialCommitted:true}:{}}});
 assert.equal(control(f.row(),'Remote project ID · Synthetic project').props.value,'other');assert.equal(f.calls.filter(x=>x.ep==='save').length,0);
 assert.match(text(f.row().tree),committed?/Credential saved.*connection test failed/i:/team service could not be reached or rejected/i);
 assert.doesNotMatch(text(f.row().tree),/only the local owner|synthetic-team-credential/i);
 assert.equal(probes,1);assert.equal(provisions,2);assert.equal(f.calls.filter(x=>x.ep==='test-team').length,1);
});

const nativePeer=()=>({principal:{kind:'owner'},signal:new AbortController().signal});
function hostMemory(createMemoryHandler,service,rows=[],manageOwner){
 const context={atWorkspace(){return context;}},runtime={service,authority:{forOwner:()=>context},...(manageOwner?{manageOwner}:{})};
 return createMemoryHandler({getRuntime:()=>runtime,workspaceRegistry:{list:()=>rows},activation:()=>({state:'active'})});
}

for(const target of ['config','memory','history'])test(`real ${target} owner revocation retires prior content using only a Host-produced marker`,async t=>{
 const {createConfigurationHandler}=await import('../src/configuration.mjs'),{createMemoryHandler,createHistoryHandler}=await import('../src/dsh/rpc.mjs');
 const {mkdtempSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const dir=mkdtempSync(join(tmpdir(),'portal-owner-ui-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const workspace={nativeWorkspaceId:'native-owner-revocation',storageId:'native-owner-revocation',title:'Synthetic owner workspace',path:dir};
 const peer=nativePeer();let settle=false,deny;
 const configuration=createConfigurationHandler({entry:{options:{config:{enabled:true}}},environment:{DSH_HOME:dir},configEditor:{edit(){assert.fail('no mutation');}},
  modelCatalog:async()=>{if(settle&&target==='config')peer.principal={kind:'guest'};return {groups:[],failures:[]};}});
 const context={atWorkspace(){return context;}},runtime={authority:{forOwner:()=>context},service:{async read(_domain,op){if(settle&&target==='memory')peer.principal={kind:'guest'};return {revision:'rev',items:[card('Former owned row')],truncated:false};}},
  reviewHandle:{async history(endpoint){
   if(endpoint==='history-workspaces'){
    if(settle&&target==='history')peer.principal={kind:'guest'};
    return ok({workspaces:[{path:dir,key:'hist-key',writable:true}]});
   }
   return ok({revision:'rev',value:null});
  }}};
 const memory=createMemoryHandler({getRuntime:()=>runtime,workspaceRegistry:{list:()=>[{id:workspace.nativeWorkspaceId,path:dir,title:workspace.title}]},activation:()=>({state:'active'})});
 const history=createHistoryHandler({getRuntime:()=>runtime,getConfig:()=>({historyEnabled:true})});
 const f=nativeView(async req=>{if(req.ch===channel.memory&&req.ep==='catalog')return ok({...catalog().value,workspaces:[workspace]});const result=await ({[channel.config]:configuration,[channel.memory]:memory,[channel.history]:history})[req.ch](req.ep,req.p,req.signal,peer);if(result.error?.code==='forbidden')deny=result;return result;});t.after(()=>f.dispose());
 await f.mounted.ready();assert.match(text(f.main().tree),/Former owned row/);assert.ok(control(f.row(),'History distillation'));
 settle=true;
 if(target==='config')await button(f.row(),'Load model catalog').props.onClick();
 if(target==='memory')await button(f.main(),'View details').props.onClick();
 if(target==='history')await activate(f,'History distillation');
 await f.mounted.ready();assert.deepEqual(deny,{ok:false,error:{code:'forbidden',message:'forbidden',details:{accessLoss:'owner'}}});
 assert.doesNotMatch(text(f.mounted.tree),/Former owned row|Private history row/);assert.equal(control(f.row(),'History distillation'),undefined);
 assert.match(text(f.mounted.tree),/only the local owner/i);
});

test('real memory transport cannot claim local authority loss using remote error codes',async()=>{
 const {createMemoryHandler}=await import('../src/dsh/rpc.mjs'),{TeamClient}=await import('../src/team-client.mjs');
 const peer=nativePeer();let status=403,code='workspace_changed';
 const team=new TeamClient({endpoint:'https://team.invalid/v4',teamId:'default',projectId:'project',token:'synthetic-team-credential-1234',
  fetch:async()=>new Response(JSON.stringify({error:{code},details:{accessLoss:'owner'}}),{status})});
 const handler=hostMemory(createMemoryHandler,{read:()=>team.facts()},[],()=>team.facts());
 for(const [endpoint,payload] of [['read',{domain:'team',operation:'search',input:{query:'',limit:10}}],['manage',{domain:'team',command:{action:'feedback',target:'card-one',verdict:'support',comment:'check'},confirmed:true,expectedRevision:'rev'}]]){
  const refused=await handler(endpoint,payload,undefined,peer);assert.equal(refused.error.code,'workspace_changed');assert.deepEqual(refused.error.details,{accessLoss:'team'});
 }
 status=409;code='forbidden';assert.deepEqual((await handler('read',{domain:'team',operation:'search',input:{query:''}},undefined,peer)).error.details,{});
});

function heldTeamDetail(){
 const workspaces=['a','b'].map(id=>({storageId:id.repeat(64),nativeWorkspaceId:id,title:`Project ${id}`,path:`F:/synthetic/${id}`}));
 const detail=deferred();let mode='original';
 const result=name=>ok({revision:`${name==='Renewed'?'original':name}-rev`,value:[card(`${name} team card`)],truncated:false});
 const f=nativeView(req=>{
  if(req.ep==='catalog')return ok({...catalog().value,workspaces});
  if(req.p.domain!=='team')return defaultNative(req);
  if(req.p.operation==='detail')return detail.promise;
  if(req.ep==='manage')return ok({revision:'unexpected',value:{completion:'committed'}});
  if(req.p.workspaceId===workspaces[1].storageId)return result('Different');
  return typeof mode==='string'?result(req.generation===2?'Reconnected':mode):mode.promise;
 });
 const scope=(index=0)=>change(f,control(f.main(),'Memory workspace','select'),{value:workspaces[index].storageId});
 const search=()=>all(f.main().tree,n=>n.type==='form')[0].props.onSubmit({preventDefault(){}});
 async function open(){
  await f.mounted.ready();change(f,control(f.row(),'Private data directory'),{value:'F:/synthetic/Pending'});await activate(f,'Team memory');scope();await f.mounted.ready();
  const request=button(f.main(),'View details').props.onClick();f.mounted.render();assert.ok(button(f.main(),'Close details'));
  return {request,signal:f.calls.find(x=>x.p.operation==='detail').signal};
 }
 return {f,scope,search,open,detail,result,mode(value){mode=value;},deny(){detail.resolve(failure('team_credentials_unavailable',{accessLoss:'team'}));}};
}

for(const dismiss of ['Close details','Shared'])test(`current team grant denial clears rows and actions after ${dismiss}`,async t=>{
 const h=heldTeamDetail(),{f}=h;t.after(()=>f.dispose());
 const {request,signal}=await h.open();
 const comment=control(f.main(),'Feedback comment','textarea');
 change(f,comment,{value:'pending feedback note'});
 change(f,control(f.main(),'Confirm feedback submission'),{checked:true});
 const submit=button(f.main(),'Submit feedback');assert.equal(submit.props.disabled,false);
 if(dismiss==='Close details'){
  button(f.main(),'Close details').props.onClick();f.mounted.render();
  assert.equal(button(f.main(),'Close details'),undefined);assert.equal(signal.aborted,false);
 }else{
  button(f.main(),dismiss).props.onClick();f.mounted.render();
 }
 assert.match(text(f.main().tree),/original team card/);assert.match(text(f.main().tree),/rev original-rev/);
 h.deny();await request;await f.mounted.ready();
 assert.doesNotMatch(text(f.main().tree),/original team card|rev original-rev/);assert.match(text(f.main().tree),/team service refused access/i);
 assert.equal(button(f.main(),'Submit feedback'),undefined);
 await submit.props.onClick();assert.equal(f.calls.filter(x=>x.ep==='manage').length,0);
 assert.equal(control(f.row(),'Private data directory').props.value,'F:/synthetic/Pending');
});

test('a pending search does not renew a grant or repopulate rows after a current team detail denial',async t=>{
 const h=heldTeamDetail(),{f}=h;t.after(()=>f.dispose());
 const {request}=await h.open(),search=deferred();h.mode(search);const refresh=h.search();f.mounted.render();
 h.deny();await request;await f.mounted.ready();assert.match(text(f.main().tree),/team service refused access/i);
 search.resolve(h.result('Late'));await refresh;await f.mounted.ready();
 assert.doesNotMatch(text(f.main().tree),/late team card|rev late-rev/i);assert.equal(button(f.main(),'Submit feedback'),undefined);
});

for(const replace of ['workspace','grant','generation'])test(`obsolete team detail denial cannot clear a replacement ${replace}`,async t=>{
 const h=heldTeamDetail(),{f}=h;t.after(()=>f.dispose());const {request,signal}=await h.open();
 if(replace==='workspace')h.scope(1);
 if(replace==='grant'){h.mode('Renewed');await h.search();}
 if(replace==='generation'){f.publish({id:2,host:{home:'synthetic'}});await f.mounted.ready();h.scope();}
 await f.mounted.ready();const name=({workspace:'Different',grant:'Renewed',generation:'Reconnected'})[replace];
 assert.match(text(f.main().tree),new RegExp(`${name} team card`));assert.equal(signal.aborted,replace!=='grant');
 h.deny();await request;await f.mounted.ready();
 assert.match(text(f.main().tree),new RegExp(`${name} team card`));assert.match(text(f.main().tree),new RegExp(`rev ${replace==='grant'?'original':name}-rev`));
 assert.doesNotMatch(text(f.main().tree),/original team card|team service refused access/i);
});

const committedWrite={items:[{local:'committed',remote:'committed'}]};
const commentBox=f=>control(f.main(),'Feedback comment','textarea');
const feedbackConfirmation=f=>control(f.main(),'Confirm feedback submission');
function enterFeedback(f,textValue){
 change(f,commentBox(f),{value:textValue});
 change(f,feedbackConfirmation(f),{checked:true});
}
async function heldTeamWrite(t){
 const {createMemoryHandler}=await import('../src/dsh/rpc.mjs'),{TeamClient}=await import('../src/team-client.mjs');
 const {resolve}=await import('node:path'),{tmpdir}=await import('node:os');
 const path=resolve(tmpdir(),'portal-synthetic-team-workspace'),workspaceId='native-team';
 const detail=deferred(),manage=deferred();let reload,failDetail=true;
 const team=new TeamClient({endpoint:'https://team.invalid/v4',teamId:'default',projectId:'project',token:'synthetic-team-credential-1234',fetch:()=>failDetail?detail.promise:Promise.resolve(new Response(JSON.stringify({ok:true,revision:'same-store-rev',result:{items:[card('Renewed team row')],nextCursor:null,incomplete:false}}),{status:200,headers:{'content-type':'application/json'}}))});
 const handler=hostMemory(createMemoryHandler,{
  read(domain,operation,input){
   if(operation==='detail')return failDetail?team.facts():{revision:'same-store-rev',items:[card('Renewed team row')],truncated:false};
   if(domain==='team'&&!input.query&&reload)return reload.promise;
   return {revision:'same-store-rev',items:[card(input.query==='renewed'?'Renewed team row':'Original team row')],truncated:false};
  },
 },[{id:'native-team',path,title:'Synthetic project'}],()=>manage.promise);
 const peer=nativePeer();let detailReceipt;
 const f=nativeView(async req=>{
  if(req.ch!==channel.memory)return defaultNative(req);
  const result=await handler(req.ep,req.p,req.signal,peer);
  if(req.p.operation==='detail')detailReceipt=result;
  return result;
 });t.after(()=>f.dispose());
 await f.mounted.ready();change(f,control(f.row(),'Private data directory'),{value:'F:/synthetic/Pending'});await activate(f,'Team memory');
 change(f,control(f.main(),'Memory workspace','select'),{value:workspaceId});await f.mounted.ready();
 assert.match(text(f.main().tree),/Original team row/);assert.match(text(f.main().tree),/rev same-store-rev/);
 const submit=()=>button(f.main(),'Submit feedback');
 return {f,manage,submit,holdReload(){return reload=deferred();},async dropAccess(inspection){
  detail.resolve(new Response(JSON.stringify({error:{code:'forbidden'},details:{accessLoss:'owner'}}),{status:403}));
  await inspection;await f.mounted.ready();
  assert.deepEqual(detailReceipt,{ok:false,error:{code:'forbidden',message:'forbidden',details:{accessLoss:'team'}}});
  assert.match(text(f.main().tree),/team service refused access/i);
  assert.doesNotMatch(text(f.main().tree),/Original team row|same-store-rev/);
  assert.equal(button(f.main(),'Search / refresh').props.disabled,false);
 },async renew(){
  failDetail=false;
  change(f,control(f.main(),'Search memories'),{value:'renewed'});
  await all(f.main().tree,n=>n.type==='form')[0].props.onSubmit({preventDefault(){}});await f.mounted.ready();
  assert.match(text(f.main().tree),/Renewed team row/);assert.match(text(f.main().tree),/rev same-store-rev/);
 },dispatch(){
  enterFeedback(f,'First feedback note');assert.equal(submit().props.disabled,false);
  const request=submit().props.onClick();f.mounted.render();
  const sent=f.calls.filter(x=>x.ep==='manage').map(x=>x.p);
  assert.equal(sent.length,1);
  assert.equal(sent[0].domain,'team');assert.equal(sent[0].workspaceId,workspaceId);assert.equal(sent[0].confirmed,true);assert.equal(sent[0].expectedRevision,'same-store-rev');
  assert.equal(sent[0].command.action,'feedback');assert.equal(sent[0].command.comment,'First feedback note');
  return request;
 }};
}

for(const settle of ['committed receipt','transport failure','team refusal','interrupted success reload'])test(`superseded team write ${settle} cannot affect a renewed grant`,async t=>{
 const w=await heldTeamWrite(t),{f}=w;
 const inspection=button(f.main(),'View details').props.onClick();await f.mounted.ready();
 const write=w.dispatch();
 const reload=settle==='interrupted success reload'?w.holdReload():null;
 if(reload){
  w.manage.resolve(committedWrite);await f.mounted.ready();
  assert.equal(f.calls.filter(x=>x.p.domain==='team'&&x.p.operation==='browse').length,2,'success reload has started');
 }
 await w.dropAccess(inspection);await w.renew();
 button(f.main(),'View details').props.onClick();f.mounted.render();
 enterFeedback(f,'Replacement feedback');
 assert.equal(feedbackConfirmation(f).props.checked,true);
 const callCount=f.calls.length,disabledBeforeSettlement=w.submit().props.disabled;
 if(reload)reload.resolve({revision:'stale-rev',items:[card('Obsolete reload row')],truncated:false});
 else if(settle==='transport failure')w.manage.reject(Object.assign(Error('unknown old outcome'),{code:'transport_unknown'}));
 else if(settle==='team refusal'){
  const {TeamResponseError}=await import('../src/team-client.mjs');
  w.manage.reject(new TeamResponseError('forbidden',403));
 }else w.manage.resolve(committedWrite);
 await write;await f.mounted.ready();
 assert.equal(f.calls.length,callCount,'settlement neither reloads nor retries');
 assert.match(text(f.main().tree),/Renewed team row/);assert.match(text(f.main().tree),/rev same-store-rev/);
 assert.deepEqual({command:commentBox(f).props.value,confirmed:feedbackConfirmation(f).props.checked,saved:/Feedback saved/.test(text(f.main().tree))},
  {command:'Replacement feedback',confirmed:true,saved:false});
 assert.doesNotMatch(text(f.main().tree),/Obsolete reload row|team service refused access|Write outcome unknown/i);
 const status=all(f.main().tree,n=>n.type==='p'&&n.props.role==='status').map(text).join(' ');
 assert.match(status,/earlier team write.*before access changed.*check.*before retrying/i);
 assert.equal(disabledBeforeSettlement,!reload,'only the unsettled manage transport blocks another submit');
 assert.equal(button(f.main(),'Search / refresh').props.disabled,false);
 assert.equal(control(f.row(),'Private data directory').props.value,'F:/synthetic/Pending');
 assert.equal(w.submit().props.disabled,false);
});

test('a current team write reloads its scope and reports Feedback saved after the reload',async t=>{
 const w=await heldTeamWrite(t),{f}=w;
 button(f.main(),'View details').props.onClick();await f.mounted.ready();
 const write=w.dispatch(),reload=w.holdReload();
 w.manage.resolve(committedWrite);await f.mounted.ready();
 assert.doesNotMatch(text(f.main().tree),/Feedback saved/);
 reload.resolve({revision:'written-rev',items:[card('Current result after write')],truncated:false});await write;await f.mounted.ready();
 assert.match(text(f.main().tree),/Current result after write/);assert.match(text(f.main().tree),/rev written-rev/);assert.match(text(f.main().tree),/Feedback saved/);
 const searches=f.calls.filter(x=>x.p.domain==='team'&&x.p.operation==='browse');
 assert.equal(searches.length,2);assert.deepEqual(searches[1].p,searches[0].p);
});
