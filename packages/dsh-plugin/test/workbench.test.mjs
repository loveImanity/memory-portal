import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mountClient,all,text,button,control,deferred,clone} from './client-fixture.mjs';
import {id,validateCard as validatePersonalCard} from '../src/domain.mjs';
import {validateCard as validateTeamCard} from '../../team-server/src/domain.mjs';
import {projectTeamLine} from '../src/ordinary-learning.mjs';
function mount(props){
 const memoryRpc=async(endpoint,payload)=>{
  if(endpoint==='catalog')return {ok:true,value:{activation:{state:'active'},workspaces:[fixtureWorkspace],writeEnabled:true,confirmWrites:false,domains:['personal','team']}};
  if(endpoint==='read')return {ok:true,value:await props.management?.read(payload.operation,payload.input)};
  throw Error('unexpected RPC: '+endpoint);
 };
 return props.domain==='team'?mountClient(c=>c.portalComponents.MemoryView,props):mountClient(c=>c.portalComponents.Workbench,{memoryRpc,...props});
}
const fixtureWorkspace={nativeWorkspaceId:'native-fixture',storageId:'f'.repeat(64),title:'Fixture workspace',path:'F:/synthetic/fixture'};
const card={id:'card-a',cardId:'card-a',shareScope:'shareable',title:'数据库迁移检查',content:'发布前执行迁移检查。',kind:'fact',status:'published',revision:1,contentRevision:1,verificationCount:0,hasRefutation:false,feedbacks:[],relations:[],visibility:{state:'visible',stateVersion:0,remoteSyncStatus:'committed'},evidence:[{id:'proof',evidenceId:'proof',kind:'user-assertion',sourceKind:'user-assertion',excerpt:'发布前执行迁移检查。',locator:'session:example:23'}]};
const props={locale:'zh-CN',domain:'team',workspaceId:'w1',writable:true,management:{read:async()=>({revision:'1',value:[card]}),mutate:async()=>{}}};
test('workbench has result filters, shareScope/visibility badges and v4 owner feedback/visibility controls without body editor',async()=>{
 const view=mount(props);await view.ready();assert.ok(all(view.tree,x=>x.props.className==='mp-workbench').length);assert.match(text(view.tree),/总卡片数.*当前页卡片数.*当前页码/);
 assert.ok(all(view.tree,x=>x.type==='button'&&x.props['aria-pressed']===false).length);
 assert.equal(all(view.tree,x=>x.props.className?.includes?.('mp-advanced')).length,0);
 assert.equal(all(view.tree,x=>x.props['aria-label']==='Memory management command').length,0);
 assert.match(text(view.tree),/已共享/);assert.match(text(view.tree),/已同步/);
 assert.match(text(view.tree),/未验证/);assert.match(text(view.tree),/本页已验证 0 张/);
 button(view,'查看详情').props.onClick();view.render();
 const actions=[...new Set(all(view.tree,x=>typeof x.props?.['data-management-action']==='string').map(x=>x.props['data-management-action']))].sort();
 assert.deepEqual(actions,['feedback','visibility']);
});
test('team cards display shareScope, relations, feedbacks and visibility without publication or body editing controls',async()=>{
 const rich={...card,hasRefutation:true,relations:[{relationId:'r1',fromId:'card-a',toId:'card-b',description:'supersedes prior note'}],feedbacks:[{feedbackId:'f1',verdict:'refuted',basis:'user',comment:'outdated on v4',recordedAt:1700000000000}]};
 const view=mount({...props,locale:'en',management:{...props.management,read:async()=>({revision:'1',value:[rich]})}});await view.ready();button(view,'View details').props.onClick();view.render();
 const rendered=text(view.tree);
 assert.match(rendered,/Shared/);assert.match(rendered,/does not verify truth/i);assert.match(rendered,/Has refutation/);
 assert.match(rendered,/card-a → card-b/);assert.match(rendered,/outdated on v4/);
 assert.doesNotMatch(rendered,/candidate|pending|approv|reject|Publish candidate|deliberate review|ordinary review|Advanced commands/i);
 assert.equal(all(view.tree,x=>x.props.className==='mp-review').length,0);
 assert.equal(all(view.tree,x=>x.props.className?.includes?.('mp-advanced')).length,0);
});
test('team details omit evidence and source usernames, including technical details',async()=>{
 const tagged={...card,evidence:[{id:'proof',kind:'user-assertion',excerpt:'Example',username:'synthetic-uploader'}]};
 const view=mount({...props,locale:'en',management:{...props.management,read:async()=>({revision:'1',value:[tagged]})}});
 await view.ready();button(view,'View details').props.onClick();view.render();
 assert.doesNotMatch(text(view.tree),/synthetic-uploader|Sources & evidence/);
});
test('owner feedback requires confirmation and dispatches action=feedback with CAS revision and honest sync feedback',async()=>{
 const calls=[];const view=mount({...props,locale:'en',management:{...props.management,mutate:async(...args)=>{calls.push(JSON.parse(JSON.stringify(args)));return {value:{items:[{local:'committed',remote:'pending'}]}};}}});await view.ready();
 button(view,'View details').props.onClick();view.render();
 change(view,control(view,'Feedback verdict','select'),{value:'verified'});
 change(view,control(view,'Feedback basis','select'),{value:'analysis'});
 change(view,control(view,'Feedback comment','textarea'),{value:'Checked against CI output.'});
 assert.equal(button(view,'Submit feedback').props.disabled,true);
 change(view,control(view,'Confirm feedback submission'),{checked:true});
 await button(view,'Submit feedback').props.onClick();await view.ready();
 assert.equal(calls.length,1);
 assert.equal(calls[0][0],'execute');
 assert.equal(calls[0][1].action,'feedback');
 assert.equal(calls[0][1].target,'card-a');
 assert.equal(calls[0][1].verdict,'verified');
 assert.equal(calls[0][1].basis,'analysis');
 assert.equal(calls[0][1].comment,'Checked against CI output.');
 assert.deepEqual(calls[0][2],{expectedRevision:'1',confirmed:true});
 assert.match(text(view.tree),/Feedback saved \(local: committed, remote: Pending sync\)/);
});
test('owner visibility disable and restore pass exact expectedStateVersion CAS after confirmation',async()=>{
 const calls=[];const view=mount({...props,locale:'en',management:{...props.management,mutate:async(...args)=>{calls.push(JSON.parse(JSON.stringify(args)));return {value:{visibility:{state:'blocked',stateVersion:1}}};}}});await view.ready();
 button(view,'View details').props.onClick();view.render();
 change(view,control(view,'Visibility reason'),{value:'superseded locally'});
 assert.equal(button(view,'Disable memory').props.disabled,true);
 change(view,control(view,'Confirm visibility change'),{checked:true});
 await button(view,'Disable memory').props.onClick();await view.ready();
 assert.deepEqual(calls,[['execute',{action:'visibility',cardId:'card-a',state:'blocked',expectedStateVersion:0,reason:'superseded locally'},{expectedRevision:'1',confirmed:true}]]);
 assert.match(text(view.tree),/Visibility updated to Disabled \(state v1\)/);
});
test('readonly view hides evidence and write forms',async()=>{
 const view=mount({...props,writable:false});await view.ready();button(view,'查看详情').props.onClick();view.render();
 assert.match(text(view.tree),/只读/);assert.doesNotMatch(text(view.tree),/来源与证据|session:example:23/);assert.equal(all(view.tree,x=>x.type==='textarea'||(x.type==='input'&&x.props.type==='checkbox')).length,0);
 assert.equal(all(view.tree,x=>x.props.className==='mp-actions'||x.props.className==='mp-review').length,0);
});
test('failed reload clears stale cards rather than displaying old private results',async()=>{
 let fail=false;const view=mount({...props,management:{...props.management,read:async()=>{if(fail)throw Error('scope unavailable');return {revision:'1',value:[card]};}}});await view.ready();fail=true;
 await all(view.tree,x=>x.type==='form')[0].props.onSubmit({preventDefault(){}});view.render();assert.doesNotMatch(text(view.tree),/数据库迁移检查/);assert.ok(all(view.tree,x=>x.props.role==='alert').length);
});

function change(view,node,value){node.props.onChange({target:value});view.render();}
const conflict={...card,conflictsWith:{cardId:'published-a',revision:7}};
test('workbench localizes server trust without interpreting card text, publication or counts',async()=>{
 const other={...card,title:'已独立验证',status:'published',verificationCount:3,trust:{relation:'other',verification:'unverified',evidence:[{id:'proof',relation:'other'}]}};
 const self={...card,id:'card-b',title:'其他人的未验证陈述',trust:{relation:'self',verification:'verified',evidence:[{id:'proof',relation:'self'}]}};
 const management={...props.management,read:async()=>({value:[other,self],revision:'2'})};
 const view=mount({...props,management});await view.ready();
 const [otherRow,selfRow]=all(view.tree,x=>x.type==='li'&&x.props.className==='mp-card');
 assert.match(text(otherRow),/他人.*未验证.*不可靠/);
 assert.match(text(selfRow),/本人.*已验证/);assert.doesNotMatch(text(selfRow),/不可靠/);
 all(otherRow,x=>x.type==='button')[0].props.onClick();view.render();
 assert.match(text(all(view.tree,x=>x.props['aria-label']==='记忆详情')[0]),/他人.*未验证/);
 const english=mount({...props,locale:'en',management});await english.ready();assert.match(text(english.tree),/Others.*Unverified.*not reliable/i);
 const missing=mount({...props,locale:'en',management:{read:async()=>({value:[{...card,verificationCount:9}],revision:'2'})}});await missing.ready();
 assert.match(text(missing.tree),/Unknown.*Unverified/i);
});

test('shared conflict labels retain the exact prior version without a publication gate',async()=>{
 const view=mount({...props,locale:'en',management:{read:async()=>({revision:'store-7',value:[conflict]})}});await view.ready();
 assert.match(text(view.tree),/Related prior version: published-a.*r7/);
 button(view,'View details').props.onClick();view.render();
 assert.match(text(all(view.tree,x=>x.props['aria-label']==='Memory details')[0]),/Related prior version: published-a.*r7/);
 assert.doesNotMatch(text(view.tree),/Proposed replacement|If publishing|Publish candidate|Confirm publish/);
});
test('an unknown feedback result never claims a confirmed save',async()=>{
 const view=mount({...props,locale:'en',management:{...props.management,mutate:async()=>({value:{items:[{local:'unknown'}]}})}});await view.ready();
 button(view,'View details').props.onClick();view.render();
 change(view,control(view,'Feedback comment','textarea'),{value:'Check result'});
 change(view,control(view,'Confirm feedback submission'),{checked:true});
 await button(view,'Submit feedback').props.onClick();await view.ready();
 assert.match(text(view.tree),/not confirmed/i);assert.doesNotMatch(text(view.tree),/Feedback saved/);
});

test('mixed and unknown provenance stay distinct and only exact verified trust is verified',async()=>{
 const records=[{...card,id:'mixed',trust:{relation:'mixed',verification:true}},{...card,id:'unknown',trust:{relation:'unknown',verification:'true'}},{...card,id:'invalid',trust:{relation:'untrusted-input',verification:'unverified'}}];
 const view=mount({...props,locale:'en',management:{read:async()=>({value:records,revision:'3'})}});await view.ready();
 const rows=all(view.tree,x=>x.type==='li'&&x.props.className==='mp-card');
 assert.match(text(rows[0]),/Self and others.*Unverified.*not reliable/);
 assert.match(text(rows[1]),/Unknown source.*Unverified/);assert.doesNotMatch(text(rows[1]),/not reliable/);
 assert.match(text(rows[2]),/Unknown source.*Unverified/);
});

test('verified respects explicit trust.verification and rejects refuted v4 cards',async()=>{
 const records=[
  {...card,id:'explicit-unverified',cardId:'explicit-unverified',trust:{relation:'other',verification:'unverified'},feedbacks:[{feedbackId:'f1',verdict:'verified'}]},
  {...card,id:'explicit-true-malformed',cardId:'explicit-true-malformed',trust:{relation:'other',verification:true},feedbacks:[{feedbackId:'f2',verdict:'verified'}]},
  {...card,id:'v4-verified',cardId:'v4-verified',feedbacks:[{feedbackId:'f3',verdict:'verified'}]},
  {...card,id:'v4-refuted-flag',cardId:'v4-refuted-flag',hasRefutation:true,feedbacks:[{feedbackId:'f4',verdict:'verified'}]},
  {...card,id:'v4-refuted-row',cardId:'v4-refuted-row',feedbacks:[{feedbackId:'f5',verdict:'verified'},{feedbackId:'f6',verdict:'refuted'}]},
 ];
 const view=mount({...props,locale:'en',management:{read:async()=>({value:records,revision:'4'})}});await view.ready();
 const rows=all(view.tree,x=>x.type==='li'&&x.props.className==='mp-card');
 assert.match(text(rows[0]),/Others.*Unverified.*not reliable/);
 assert.match(text(rows[1]),/Others.*Unverified.*not reliable/);
 assert.match(text(rows[2]),/Unknown source.*Verified/);
 assert.match(text(rows[3]),/Unknown source.*Unverified/);
 assert.match(text(rows[4]),/Unknown source.*Unverified/);
 assert.match(text(view.tree),/Verified memories\s+1/);
});

test('published filter hides blocked cards and legacy withdrawn cards without visibility',async()=>{
 const records=[
  {...card,id:'vis-ok',cardId:'vis-ok',title:'Visible card',visibility:{state:'visible',stateVersion:0}},
  {...card,id:'vis-blocked',cardId:'vis-blocked',title:'Blocked card',status:'published',visibility:{state:'blocked',stateVersion:1}},
  {...card,id:'legacy-pub',cardId:'legacy-pub',title:'Legacy published',status:'published',visibility:undefined},
  {...card,id:'legacy-wd',cardId:'legacy-wd',title:'Legacy withdrawn',status:'withdrawn',visibility:undefined},
 ];
 const view=mount({...props,locale:'en',management:{read:async()=>({value:records,revision:'5'})}});await view.ready();
 button(view,'Shared').props.onClick();view.render();
 const rendered=text(view.tree);
 assert.match(rendered,/Visible card/);
 assert.match(rendered,/Legacy published/);
 assert.doesNotMatch(rendered,/Blocked card/);
 assert.doesNotMatch(rendered,/Legacy withdrawn/);
});

test('syncLabel maps verified and not_applicable without leaking raw enum strings in zh or en',async()=>{
 for(const [locale,remote,expectedBadge,expectedNotice] of [
  ['zh-CN','verified',/已核验/,/远端：已核验/],
  ['en','verified',/Verified/,/remote: Verified/],
  ['zh-CN','not_applicable',/仅本地/,/远端：仅本地/],
  ['en','not_applicable',/Local only/,/remote: Local only/],
 ]){
  const tagged={...card,visibility:{state:'visible',stateVersion:0,remoteSyncStatus:remote}};
  const view=mount({...props,locale,management:{read:async()=>({revision:'6',value:[tagged]}),mutate:async()=>({items:[{local:'committed',remote}]})}});
  await view.ready();
  assert.match(text(view.tree),expectedBadge);
  assert.doesNotMatch(text(view.tree),/not_applicable/);
  button(view,locale==='zh-CN'?'查看详情':'View details').props.onClick();view.render();
  change(view,control(view,locale==='zh-CN'?'评价说明':'Feedback comment','textarea'),{value:'checked'});
  change(view,control(view,locale==='zh-CN'?'确认提交评价':'Confirm feedback submission'),{checked:true});
  await button(view,locale==='zh-CN'?'提交评价':'Submit feedback').props.onClick();await view.ready();
  assert.match(text(view.tree),expectedNotice);
  assert.doesNotMatch(text(view.tree),/not_applicable/);
 }
});

const historyProps={...props,domain:'personal',locale:'en',sessionId:'active-session'};
const tab=(view,label)=>all(view.tree,x=>x.props.role==='tab'&&text(x).trim()===label)[0];
async function showTab(view,label){
 const node=tab(view,label);assert.ok(node,`Missing tab: ${label}`);node.props.onClick();await view.ready();
}
const directory=(key,path,writable=true)=>({key,path,writable});
const projectA=directory('dir-a','C:/synthetic/registered');
const ok=value=>({ok:true,value});
const directorySelect=view=>control(view,'History workspace','select');

test('missing owner history RPC, feature_unavailable, and visitor denial never fall back to source management',async()=>{
 for(const historyRpc of [
  undefined,
  async()=>({ok:false,error:{code:'forbidden',message:'private error details'}}),
  async()=>({ok:false,error:{code:'feature_unavailable',message:'feature_unavailable'}}),
 ]){
  const reads=[];
  const management={read:async(op)=>{reads.push(op);return {revision:'r1',value:[card]};}};
  const view=mount({...historyProps,management,historyRpc});await view.ready();await showTab(view,'History distillation');await view.ready();
  assert.deepEqual(reads,['browse']);
  assert.equal(directorySelect(view),undefined);
  assert.doesNotMatch(text(view.tree),/private error details/);
 }
});

test('the history workspace picker uses titles and IDs, with a no-read empty state',async()=>{
 const calls=[];const historyRpc=async ep=>{calls.push(ep);return ok({workspaces:[{...projectA,title:'Empty workspace',empty:true,writable:false}]});};
 const view=mount({...historyProps,historyRpc});await showTab(view,'History distillation');await view.ready();
 const picker=control(view,'History workspace','select');assert.match(text(picker),/Empty workspace · dir-a/);
 change(view,picker,{value:projectA.key});await view.ready();assert.match(text(view.tree),/No eligible sessions/);assert.deepEqual(calls,['history-workspaces']);
});

test('directory catalog shows safe loading and empty states without opening a scope',async()=>{
 let resolve;const calls=[];
 const historyRpc=(endpoint,payload)=>{calls.push([endpoint,JSON.parse(JSON.stringify(payload))]);return new Promise(r=>{resolve=r;});};
 const view=mount({...historyProps,historyRpc});await showTab(view,'History distillation');
 assert.match(text(view.tree),/Loading history workspaces/);assert.equal(directorySelect(view),undefined);
 resolve(ok({workspaces:[]}));await view.ready();assert.match(text(view.tree),/No registered workspaces/);
 assert.deepEqual(calls,[['history-workspaces',{}]]);
});

test('Workbench passes selected workspaceId and sessionId through to ReviewStatus tab',async()=>{
 const reviewCalls=[];
 const useSessions=selector=>selector({byId:{a:{id:'sess-review-1',workspaceId:scopeA.nativeWorkspaceId,retainedBy:{mainView:1}}}});
 const view=mountClient(c=>c.portalComponents.Workbench,{
  locale:'en',
  useSessions,
  memoryRpc:async(ep,p)=>{
   if(ep==='catalog')return ok(activeCatalog());
   if(ep==='review-status'){reviewCalls.push(clone(p));return ok({items:[],nextCursor:null});}
   return ok({revision:'store',value:[],truncated:false});
  },
 });
 await view.ready();
 await showTab(view,'Review status');await view.ready();
 assert.ok(reviewCalls.length>=1);
 assert.equal(reviewCalls.at(-1).workspaceId,scopeA.storageId);
 assert.equal(reviewCalls.at(-1).sessionId,'sess-review-1');
 view.unmount();
});

const nativeWorkspace=(id,title)=>({nativeWorkspaceId:`native-${id}`,storageId:id.repeat(64),title,path:`F:/synthetic/${id}`});
const [scopeA,scopeB]=[nativeWorkspace('a','Alpha'),nativeWorkspace('b','Beta')];
const activeCatalog=()=>({activation:{state:'active'},workspaces:[scopeA,scopeB],domains:['personal','team'],writeEnabled:true,confirmWrites:false});

test('a guest catalog refusal displays access denied, not an empty personal library',async()=>{
 const calls=[];const view=mountClient(c=>c.portalComponents.Workbench,{locale:'en',memoryRpc:async(ep,p)=>{calls.push([ep,p]);return {ok:false,error:{code:'forbidden',message:'synthetic private detail',details:{}}};}});
 await view.ready();assert.deepEqual(clone(calls),[['catalog',{}]]);assert.match(text(view.tree),/only the local owner/i);
 assert.doesNotMatch(text(view.tree),/No matching|synthetic private detail/);assert.ok(tab(view,'Configuration'));
});

test('switching the registered workspace aborts the old search and hides its late records',async()=>{
 const calls=[],old=deferred();const memoryRpc=async(ep,p,signal)=>{
  calls.push([ep,clone(p),signal]);if(ep==='catalog')return ok(activeCatalog());
  if(p.workspaceId===scopeA.storageId)return old.promise;
  return ok({value:p.workspaceId?[{...card,title:'Only Beta'}]:[],revision:'store',truncated:true});
 };
 const view=mountClient(c=>c.portalComponents.Workbench,{locale:'en',memoryRpc});await view.ready();await view.ready();
 change(view,control(view,'Memory workspace','select'),{value:scopeA.storageId});await view.ready();
 change(view,control(view,'Memory workspace','select'),{value:scopeB.storageId});await view.ready();await view.ready();
 const first=calls.find(([ep,p])=>ep==='read'&&p.workspaceId===scopeA.storageId);
 assert.equal(first[2].aborted,true);old.resolve(ok({value:[{...card,title:'Private Alpha'}],revision:'old',truncated:false}));await view.ready();
 const latest=calls.filter(([ep])=>ep==='read').at(-1)[1];
 assert.deepEqual(latest,{domain:'personal',workspaceId:scopeB.storageId,operation:'browse',input:{query:'',page:1,limit:10,filter:'all'}});
 assert.match(text(view.tree),/Only Beta/);assert.match(text(view.tree),/10 per page/i);assert.doesNotMatch(text(view.tree),/Private Alpha/);
 view.unmount();
});

test('detail opens the exact card revision and a late detail cannot cross workspace scope',async()=>{
 const requests=[],late=deferred();const memoryRpc=async(ep,p,signal)=>{
  requests.push([ep,clone(p),signal]);if(ep==='catalog')return ok(activeCatalog());
  if(p.operation==='detail')return late.promise;
  return ok({revision:'store',value:p.workspaceId===scopeA.storageId?[{...card,title:'Alpha summary'}]:[],truncated:false});
 };
 const view=mountClient(c=>c.portalComponents.Workbench,{locale:'en',memoryRpc});await view.ready();
 change(view,control(view,'Memory workspace','select'),{value:scopeA.storageId});await view.ready();
 button(view,'View details').props.onClick();await view.ready();
 const detail=requests.find(([ep,p])=>ep==='read'&&p.operation==='detail');
 assert.deepEqual(detail?.[1],{domain:'personal',workspaceId:scopeA.storageId,operation:'detail',input:{cardId:'card-a',revision:1}});
 change(view,control(view,'Memory workspace','select'),{value:scopeB.storageId});await view.ready();assert.equal(detail[2].aborted,true);
 late.resolve(ok({revision:'new',value:{...card,title:'Late Alpha detail'},truncated:false}));await view.ready();assert.doesNotMatch(text(view.tree),/Late Alpha detail/);
});

test('configuration stays mounted when hidden while keyboard tab navigation selects the associated panel',async()=>{
 let saved={enabled:true},writes=0;
 const cfg=async(ep,payload)=>{
  if(ep==='models')return ok({groups:[],failures:[]});
  if(ep==='save'){saved=clone(payload.config);writes++;return ok({revision:`saved-${writes}`,config:saved,effectiveDataDir:'F:/synthetic/default'});}
  return ok({revision:`saved-${writes}`,config:saved,defaults:{dataDir:'F:/synthetic/default'},reviewBounds:{},effectiveDataDir:'F:/synthetic/default',workspaces:[],canSave:true,activation:{state:'active'}});
 };
 const view=mountClient(c=>{
  return props=>c.portalComponents.Workbench({...props,ConfigurationPage:c.ConfigurationPage});
 },{locale:'en',memoryRpc:async ep=>ep==='catalog'?ok(activeCatalog()):ep==='review-status'?ok({items:[],nextCursor:null}):ok({revision:'store',value:[],truncated:false}),configurationRpc:cfg});
 await view.ready();await showTab(view,'Configuration');change(view,control(view,'History distillation'),{checked:false});
 change(view,control(view,'Team endpoint'),{value:'https://pending.invalid/v4'});await showTab(view,'Personal memory');
 const config=tab(view,'Configuration'),panelId=config.props['aria-controls'];
 assert.equal(all(view.tree,n=>n.props.id===panelId)[0].props.hidden,true);
 let focused=false;tab(view,'Personal memory').props.onKeyDown({key:'End',preventDefault(){},currentTarget:{parentElement:{querySelectorAll:()=>[null,null,null,null,{focus(){focused=true;}}]}}});
 view.render();assert.equal(focused,true);assert.equal(tab(view,'Review status').props['aria-selected'],true);
 await showTab(view,'Configuration');assert.equal(control(view,'History distillation').props.checked,false);
 assert.equal(control(view,'Team endpoint').props.value,'https://pending.invalid/v4');assert.equal(writes,1);assert.deepEqual(saved,{enabled:true,historyEnabled:false});
});

test('native selected Session maps a native workspace ID to catalog scope and passes only its ID to models',async()=>{
 const memory=[],models=[];let selected='a';
 const useSessions=selector=>selector({byId:{a:{id:'s-a',workspaceId:scopeA.nativeWorkspaceId,retainedBy:{mainView:selected==='a'?1:0}},b:{id:'s-b',workspaceId:scopeB.nativeWorkspaceId,retainedBy:{mainView:selected==='b'?1:0}}}});
 const props={locale:'en',useSessions,memoryRpc:async(ep,p)=>{memory.push(clone(p));return ep==='catalog'?ok(activeCatalog()):ok({revision:'store',value:[],truncated:false});},configurationRpc:async(ep,p)=>{
  if(ep==='models'){models.push(clone(p));return ok({groups:[],failures:[],effective:{provider:'synthetic',model:'mock-default',source:'dsh-default'}});}
  return ok({revision:'config',config:{enabled:true},defaults:{},reviewBounds:{},effectiveDataDir:'F:/synthetic/default',workspaces:[],canSave:true,activation:{state:'active'}});
 }};
 const view=mountClient(c=>props=>c.portalComponents.Workbench({...props,ConfigurationPage:c.ConfigurationPage}),props);
 await view.ready();assert.equal(memory.at(-1).workspaceId,scopeA.storageId);
 selected='b';view.render();await view.ready();assert.equal(memory.at(-1).workspaceId,scopeB.storageId);
 await showTab(view,'Configuration');await view.ready();assert.deepEqual(models,[{sessionId:'s-b'}]);
 assert.match(text(view.tree),/synthetic \/ mock-default.*DSH default/);
});

for(const domain of ['personal','team'])test(`${domain} MemoryView exposes zero body editors or human card creation controls`,async()=>{
 const view=mountClient(c=>c.portalComponents.MemoryView,{...props,domain,locale:'en',management:{...props.management,mutate:async()=>assert.fail('rendering must not dispatch')}});
 await view.ready();
 button(view,'View details').props.onClick();view.render();
 assert.equal(control(view,'Memory management command','textarea'),undefined);
 assert.equal(button(view,'Submit confirmed command'),undefined);
 assert.equal(all(view.tree,node=>node.type==='button'&&/(create|new|add)\s+(memory|card)/i.test(text(node))).length,0);
 assert.equal(all(view.tree,node=>typeof node.props?.['data-management-action']==='string').map(n=>n.props['data-management-action']).sort().join(','),'feedback,visibility');
 assert.equal(button(view,'Submit feedback').props.disabled,true);
 assert.equal(button(view,'Disable memory').props.disabled,true);
});

test('blank feedback comment keeps submit disabled and dispatches nothing',async()=>{
 const calls=[];const view=mount({...props,locale:'en',management:{...props.management,mutate:async(...args)=>calls.push(args)}});await view.ready();
 button(view,'View details').props.onClick();view.render();
 change(view,control(view,'Feedback comment','textarea'),{value:'   '});
 change(view,control(view,'Confirm feedback submission'),{checked:true});
 assert.equal(button(view,'Submit feedback').props.disabled,true);
 await button(view,'Submit feedback').props.onClick();
 assert.deepEqual(calls,[]);
});

const scopeC=nativeWorkspace('c','Gamma');
const workbenchPicker=(view,locale)=>control(view,locale.startsWith('zh')?'记忆工作空间':'Memory workspace','select');
const option=(picker,value)=>all(picker,node=>node.type==='option'&&node.props.value===value)[0];
const readPayloads=calls=>calls.filter(([endpoint])=>endpoint==='read').map(([,payload])=>payload);

test('personal uses the sole registered workspace without an unscoped request in English and Chinese',async()=>{
 for(const locale of ['en','zh-CN']){
  const calls=[];
  const view=mountClient(c=>c.portalComponents.Workbench,{locale,memoryRpc:async(endpoint,payload)=>{
   calls.push([endpoint,clone(payload)]);
   if(endpoint==='catalog')return ok({...activeCatalog(),workspaces:[scopeA]});
   if(endpoint==='read')return ok({revision:'store',value:[{...card,title:'Sole workspace card'}],truncated:false});
   throw Error('unexpected RPC: '+endpoint);
  }});
  await view.ready();
  const reads=readPayloads(calls);
  assert.equal(reads.length,1,'the sole valid workspace is selected before any read');
  assert.deepEqual(reads[0],{domain:'personal',workspaceId:scopeA.storageId,operation:'browse',input:{query:'',page:1,limit:10,filter:'all'}});
  assert.match(text(view.tree),/Sole workspace card/);
  const picker=workbenchPicker(view,locale);
  assert.equal(picker.props.value,scopeA.storageId);
  assert.match(text(option(picker,'')),locale.startsWith('zh')?/请选择工作空间/:/Choose a workspace/);
  assert.doesNotMatch(text(picker),/No workspace scope|不限定工作空间/);
  view.unmount();
 }
});

test('an absent or empty native workspace ID never matches a missing catalog nativeWorkspaceId',async()=>{
 for(const nativeValue of [undefined,'']){
  const calls=[];
  const missing={storageId:'d'.repeat(64),title:'Missing native ID',path:'F:/synthetic/missing'};
  const row=nativeValue===undefined?missing:{...scopeA,nativeWorkspaceId:''};
  const useSessions=selector=>selector({byId:{active:{id:'s-active',...(nativeValue===undefined?{}:{workspaceId:nativeValue}),retainedBy:{mainView:1}}}});
  const view=mountClient(c=>c.portalComponents.Workbench,{locale:'en',useSessions,memoryRpc:async(endpoint,payload)=>{
   calls.push([endpoint,clone(payload)]);
   if(endpoint==='catalog')return ok({...activeCatalog(),workspaces:[row,scopeB]});
   if(endpoint==='read')return ok({revision:'store',value:[{...card,title:'Must not load'}],truncated:false});
   throw Error('unexpected RPC: '+endpoint);
  }});
  await view.ready();
  assert.deepEqual(readPayloads(calls),[]);
  assert.equal(workbenchPicker(view,'en').props.value,'');
  assert.match(text(view.tree),/Choose a workspace to view personal memories/);
  assert.doesNotMatch(text(view.tree),/Must not load/);
  view.unmount();
 }
});

test('multiple workspaces without a native selection prompt in Chinese and never read an empty scope',async()=>{
 const calls=[];
 const view=mountClient(c=>c.portalComponents.Workbench,{locale:'zh-CN',memoryRpc:async(endpoint,payload)=>{
  calls.push([endpoint,clone(payload)]);
  if(endpoint==='catalog')return ok(activeCatalog());
  if(endpoint==='read')return ok({revision:'store',value:[{...card,title:'Manual workspace card'}],truncated:false});
  throw Error('unexpected RPC: '+endpoint);
 }});
 await view.ready();
 assert.deepEqual(readPayloads(calls),[]);
 const picker=workbenchPicker(view,'zh-CN');
 assert.equal(picker.props.value,'');
 assert.match(text(option(picker,'')),/请选择工作空间/);
 assert.match(text(view.tree),/请选择一个工作空间以查看个人记忆/);
 assert.doesNotMatch(text(view.tree),/不限定工作空间|个人库/);
 change(view,picker,{value:scopeB.storageId});await view.ready();
 const reads=readPayloads(calls);
 assert.equal(reads.length,1);
 assert.deepEqual(reads[0],{domain:'personal',workspaceId:scopeB.storageId,operation:'browse',input:{query:'',page:1,limit:10,filter:'all'}});
 assert.match(text(view.tree),/Manual workspace card/);
 view.unmount();
});

test('zero registered workspaces never read an unscoped personal library',async()=>{
 const calls=[];
 const view=mountClient(c=>c.portalComponents.Workbench,{locale:'en',memoryRpc:async(endpoint,payload)=>{
  calls.push([endpoint,clone(payload)]);
  if(endpoint==='catalog')return ok({...activeCatalog(),workspaces:[]});
  if(endpoint==='read')return ok({revision:'store',value:[{...card,title:'Must not load'}],truncated:false});
  throw Error('unexpected RPC: '+endpoint);
 }});
 await view.ready();
 assert.deepEqual(readPayloads(calls),[]);
 assert.equal(workbenchPicker(view,'en').props.value,'');
 assert.match(text(view.tree),/No registered workspaces|Register and configure a workspace/i);
 assert.doesNotMatch(text(view.tree),/Must not load|No workspace scope/);
 view.unmount();
});

test('clearing the workspace stays unselected through native session changes until an explicit choice',async()=>{
 let activeNative=scopeA.nativeWorkspaceId;
 const calls=[];
 const useSessions=selector=>selector({byId:{active:{id:'s-active',workspaceId:activeNative,retainedBy:{mainView:1}}}});
 const view=mountClient(c=>c.portalComponents.Workbench,{locale:'en',useSessions,memoryRpc:async(endpoint,payload)=>{
  calls.push([endpoint,clone(payload)]);
  if(endpoint==='catalog')return ok(activeCatalog());
  if(endpoint==='read')return ok({revision:'store',value:[{...card,title:'Workspace card'}],truncated:false});
  throw Error('unexpected RPC: '+endpoint);
 }});
 await view.ready();
 assert.equal(readPayloads(calls).at(-1).workspaceId,scopeA.storageId);
 const beforeClear=readPayloads(calls).length;
 change(view,workbenchPicker(view,'en'),{value:''});await view.ready();
 assert.equal(workbenchPicker(view,'en').props.value,'');
 assert.equal(readPayloads(calls).length,beforeClear,'clearing must not issue an unscoped or automatic read, including before the assertion');
 assert.match(text(view.tree),/Choose a workspace to view personal memories/);
 activeNative=scopeB.nativeWorkspaceId;view.render();await view.ready();
 assert.equal(readPayloads(calls).length,beforeClear,'a native session change must not replace an explicit clear');
 assert.equal(workbenchPicker(view,'en').props.value,'');
 change(view,workbenchPicker(view,'en'),{value:scopeB.storageId});await view.ready();
 const reads=readPayloads(calls);
 assert.equal(reads.length,beforeClear+1);
 assert.equal(reads.at(-1).workspaceId,scopeB.storageId);
 assert.match(text(view.tree),/Workspace card/);
 view.unmount();
});

test('a manual workspace choice survives catalog refreshes, refreshKey changes, and native session changes',async()=>{
 let activeNative=scopeA.nativeWorkspaceId,catalogues=0;
 const calls=[],pages=[];
 const views=[activeCatalog(),{...activeCatalog(),workspaces:[scopeB,scopeA,scopeC]},{...activeCatalog(),workspaces:[scopeB,scopeC,scopeA]}];
 const settings={
  locale:'en',ConfigurationPage:componentProps=>{pages.push(componentProps);return null;},
  useSessions:selector=>selector({byId:{active:{id:'s-active',workspaceId:activeNative,retainedBy:{mainView:1}}}}),
  memoryRpc:async(endpoint,payload)=>{
   calls.push([endpoint,clone(payload)]);
   if(endpoint==='catalog')return ok(views[Math.min(catalogues++,views.length-1)]);
   if(endpoint==='read')return ok({revision:'store',value:picked(payload.workspaceId),truncated:false});
   throw Error('unexpected RPC: '+endpoint);
  },
 };
 const view=mountClient(c=>c.portalComponents.Workbench,settings);
 const picked=workspaceId=>workspaceId===scopeA.storageId?[{...card,title:'Alpha card'}]:workspaceId===scopeB.storageId?[{...card,title:'Beta card'}]:[{...card,title:'Gamma card'}];
 await view.ready();
 assert.equal(readPayloads(calls).at(-1).workspaceId,scopeA.storageId);
 change(view,workbenchPicker(view,'en'),{value:scopeB.storageId});await view.ready();
 const manualAt=readPayloads(calls).length;
 assert.equal(readPayloads(calls).at(-1).workspaceId,scopeB.storageId);
 assert.match(text(view.tree),/Beta card/);
 activeNative='native-not-registered';view.render();await view.ready();
 assert.equal(readPayloads(calls).at(-1).workspaceId,scopeB.storageId);
 assert.equal(workbenchPicker(view,'en').props.value,scopeB.storageId);
 await showTab(view,'Configuration');assert.ok(pages.length);
 pages.at(-1).onSaved();await view.ready();await view.ready();
 await showTab(view,'Personal memory');await view.ready();
 assert.equal(workbenchPicker(view,'en').props.value,scopeB.storageId);
 assert.equal(readPayloads(calls).at(-1).workspaceId,scopeB.storageId);
 assert.match(text(view.tree),/Beta card/);
 view.render({...settings,refreshKey:'refresh-key-2'});await view.ready();
 assert.equal(workbenchPicker(view,'en').props.value,scopeB.storageId);
 assert.match(text(view.tree),/Beta card/);
 for(const read of readPayloads(calls).slice(manualAt))assert.equal(read.workspaceId,scopeB.storageId,'automatic scope changes must not override the manual choice');
 view.unmount();
});

test('losing a manually selected workspace stays unselected across catalog changes until the user chooses again',async()=>{
 let activeNative=scopeA.nativeWorkspaceId,catalogues=0;
 const calls=[],pages=[];
 const views=[
  activeCatalog(),
  {...activeCatalog(),workspaces:[scopeA,scopeC]},
  {...activeCatalog(),workspaces:[scopeA,scopeB,scopeC]},
 ];
 const settings={
  locale:'en',ConfigurationPage:componentProps=>{pages.push(componentProps);return null;},
  useSessions:selector=>selector({byId:{active:{id:'s-active',workspaceId:activeNative,retainedBy:{mainView:1}}}}),
  memoryRpc:async(endpoint,payload)=>{
   calls.push([endpoint,clone(payload)]);
   if(endpoint==='catalog')return ok(views[Math.min(catalogues++,views.length-1)]);
   if(endpoint==='read')return ok({revision:'store',value:[],truncated:false});
   throw Error('unexpected RPC: '+endpoint);
  },
 };
 const view=mountClient(c=>c.portalComponents.Workbench,settings);
 await view.ready();
 change(view,workbenchPicker(view,'en'),{value:scopeB.storageId});await view.ready();
 const before=readPayloads(calls).length;
 await showTab(view,'Configuration');pages.at(-1).onSaved();await view.ready();await view.ready();
 await showTab(view,'Personal memory');await view.ready();
 assert.equal(readPayloads(calls).length,before,'a stale selection must not read the old scope or fall back to another workspace');
 assert.equal(workbenchPicker(view,'en').props.value,'');
 assert.match(text(view.tree),/The selected workspace is no longer available\. Choose a workspace again\./);
 await showTab(view,'Configuration');pages.at(-1).onSaved();await view.ready();await view.ready();
 await showTab(view,'Personal memory');await view.ready();
 assert.equal(readPayloads(calls).length,before,'a reappearing stale row needs an explicit user choice');
 assert.equal(workbenchPicker(view,'en').props.value,'');
 change(view,workbenchPicker(view,'en'),{value:scopeB.storageId});await view.ready();
 const reads=readPayloads(calls);
 assert.equal(reads.length,before+1);
 assert.equal(reads.at(-1).workspaceId,scopeB.storageId);
 view.unmount();
});

test('changing memoryRpc identity drops the previous manual selection and does not revive it when the old identity returns',async()=>{
 let activeNative=scopeA.nativeWorkspaceId;
 const callsA=[],callsB=[];
 const makeRpc=calls=>async(endpoint,payload)=>{
  calls.push([endpoint,clone(payload)]);
  if(endpoint==='catalog')return ok(activeCatalog());
  if(endpoint==='read')return ok({revision:'store',value:[],truncated:false});
  throw Error('unexpected RPC: '+endpoint);
 };
 const rpcA=makeRpc(callsA),rpcB=makeRpc(callsB);
 const settings=memoryRpc=>({
  locale:'en',memoryRpc,
  useSessions:selector=>selector({byId:{active:{id:'s-active',workspaceId:activeNative,retainedBy:{mainView:1}}}}),
 });
 const view=mountClient(c=>c.portalComponents.Workbench,settings(rpcA));
 await view.ready();
 change(view,workbenchPicker(view,'en'),{value:scopeB.storageId});await view.ready();
 assert.equal(readPayloads(callsA).at(-1).workspaceId,scopeB.storageId);
 view.render(settings(rpcB));await view.ready();await view.ready();
 assert.equal(readPayloads(callsB).length,1);
 assert.equal(readPayloads(callsB)[0].workspaceId,scopeA.storageId,'the new memoryRpc identity starts from its own current native selection, not the old manual scope');
 assert.equal(workbenchPicker(view,'en').props.value,scopeA.storageId);
 view.render(settings(rpcA));await view.ready();await view.ready();
 assert.equal(readPayloads(callsA).at(-1).workspaceId,scopeA.storageId,'returning to the old identity must not restore the old manual choice');
 assert.equal(workbenchPicker(view,'en').props.value,scopeA.storageId);
 view.unmount();
});

test('the sole-workspace personal default is never passed automatically to team or review status',async()=>{
 const reads=[],reviews=[];
 const memoryRpc=async(endpoint,payload)=>{
  if(endpoint==='catalog')return ok({...activeCatalog(),workspaces:[scopeA]});
  if(endpoint==='read'){reads.push(clone(payload));return ok({revision:'store',value:[{...card,title:'Personal sole card'}],truncated:false});}
  if(endpoint==='review-status'){reviews.push(clone(payload));return ok({items:[],nextCursor:null});}
  throw Error('unexpected RPC: '+endpoint);
 };
 const view=mountClient(c=>c.portalComponents.Workbench,{locale:'en',memoryRpc});
 await view.ready();
 assert.deepEqual(reads.map(read=>[read.domain,read.workspaceId]),[['personal',scopeA.storageId]]);
 await showTab(view,'Team memory');await view.ready();
 assert.equal(reads.filter(read=>read.domain==='team').length,0,'team must not automatically inherit the personal sole-workspace default');
 assert.equal(workbenchPicker(view,'en').props.value,'');
 assert.match(text(view.tree),/Choose a registered workspace/);
 await showTab(view,'Review status');await view.ready();
 assert.ok(reviews.length>=1);
 assert.ok(reviews.every(review=>review.workspaceId===undefined),'review status must not receive the personal sole-workspace default');
 await showTab(view,'Team memory');await view.ready();
 change(view,workbenchPicker(view,'en'),{value:scopeA.storageId});await view.ready();
 const teamReads=reads.filter(read=>read.domain==='team');
 assert.equal(teamReads.length,1);
 assert.equal(teamReads[0].workspaceId,scopeA.storageId);
 view.unmount();
});

test('the first sole-workspace binding survives catalog growth but a valid native selection takes over and reads B',async()=>{
 let activeNative,catalogues=0;
 const calls=[],pages=[];
 const views=[{...activeCatalog(),workspaces:[scopeA]},{...activeCatalog(),workspaces:[scopeA,scopeB]},{...activeCatalog(),workspaces:[scopeA,scopeB,scopeC]}];
 const settings={
  locale:'en',ConfigurationPage:componentProps=>{pages.push(componentProps);return null;},
  useSessions:selector=>selector({byId:{active:{id:'s-active',...(activeNative===undefined?{}:{workspaceId:activeNative}),retainedBy:{mainView:1}}}}),
  memoryRpc:async(endpoint,payload)=>{
   calls.push([endpoint,clone(payload)]);
   if(endpoint==='catalog')return ok(views[Math.min(catalogues++,views.length-1)]);
   if(endpoint==='read')return ok({revision:'store',value:[{...card,title:'Bound workspace card'}],truncated:false});
   throw Error('unexpected RPC: '+endpoint);
  },
 };
 const view=mountClient(c=>c.portalComponents.Workbench,settings);
 await view.ready();
 assert.deepEqual(readPayloads(calls).map(read=>read.workspaceId),[scopeA.storageId],'the first sole read is scoped directly with no empty-scope request');
 await showTab(view,'Configuration');pages.at(-1).onSaved();await view.ready();await view.ready();
 await showTab(view,'Personal memory');await view.ready();
 let reads=readPayloads(calls);
 assert.equal(reads.length,2,'the retained binding is used for the refreshed personal read');
 assert.equal(reads.at(-1).workspaceId,scopeA.storageId);
 assert.equal(workbenchPicker(view,'en').props.value,scopeA.storageId);
 assert.match(text(view.tree),/Bound workspace card/);
 await showTab(view,'Configuration');pages.at(-1).onSaved();await view.ready();await view.ready();
 await showTab(view,'Personal memory');await view.ready();
 reads=readPayloads(calls);
 assert.equal(reads.length,3);
 assert.ok(reads.every(read=>read.workspaceId===scopeA.storageId),'multiple candidates must not replace the first automatic binding');
 activeNative=scopeB.nativeWorkspaceId;view.render();await view.ready();
 reads=readPayloads(calls);
 assert.equal(reads.length,4,'a valid active native workspace replaces the sole binding with a new scoped read');
 assert.equal(reads.at(-1).workspaceId,scopeB.storageId);
 assert.equal(workbenchPicker(view,'en').props.value,scopeB.storageId);
 view.unmount();
});

test('an unmapped native selection after an automatic binding clears it and issues zero reads',async()=>{
 let activeNative;
 const calls=[];
 const useSessions=selector=>selector({byId:{active:{id:'s-active',...(activeNative===undefined?{}:{workspaceId:activeNative}),retainedBy:{mainView:1}}}});
 const view=mountClient(c=>c.portalComponents.Workbench,{locale:'en',useSessions,memoryRpc:async(endpoint,payload)=>{
  calls.push([endpoint,clone(payload)]);
  if(endpoint==='catalog')return ok({...activeCatalog(),workspaces:[scopeA]});
  if(endpoint==='read')return ok({revision:'store',value:[{...card,title:'Old bound card'}],truncated:false});
  throw Error('unexpected RPC: '+endpoint);
 }});
 await view.ready();
 assert.deepEqual(readPayloads(calls).map(read=>read.workspaceId),[scopeA.storageId]);
 const boundReads=readPayloads(calls).length;
 activeNative='native-not-registered';view.render();await view.ready();
 assert.equal(readPayloads(calls).length,boundReads,'an unmatched active native ID must not read the old bound workspace or fall back to the sole workspace');
 assert.equal(workbenchPicker(view,'en').props.value,'');
 assert.match(text(view.tree),/Choose a workspace to view personal memories/);
 assert.doesNotMatch(text(view.tree),/Old bound card/);
 view.unmount();
});

test('after valid native B takes over, losing it does not revive the cleared binding while A and B remain candidates',async()=>{
 let activeNative,catalogues=0;
 const calls=[],pages=[];
 const views=[{...activeCatalog(),workspaces:[scopeA]},{...activeCatalog(),workspaces:[scopeA,scopeB]}];
 const settings={
  locale:'en',ConfigurationPage:componentProps=>{pages.push(componentProps);return null;},
  useSessions:selector=>selector({byId:{active:{id:'s-active',...(activeNative===undefined?{}:{workspaceId:activeNative}),retainedBy:{mainView:1}}}}),
  memoryRpc:async(endpoint,payload)=>{
   calls.push([endpoint,clone(payload)]);
   if(endpoint==='catalog')return ok(views[Math.min(catalogues++,views.length-1)]);
   if(endpoint==='read')return ok({revision:'store',value:[{...card,title:payload.workspaceId===scopeB.storageId?'Beta bound card':'Alpha bound card'}],truncated:false});
   throw Error('unexpected RPC: '+endpoint);
  },
 };
 const view=mountClient(c=>c.portalComponents.Workbench,settings);
 await view.ready();
 assert.deepEqual(readPayloads(calls).map(read=>read.workspaceId),[scopeA.storageId]);
 await showTab(view,'Configuration');pages.at(-1).onSaved();await view.ready();await view.ready();
 await showTab(view,'Personal memory');await view.ready();
 let reads=readPayloads(calls);
 assert.deepEqual(reads.map(read=>read.workspaceId),[scopeA.storageId,scopeA.storageId]);
 activeNative=scopeB.nativeWorkspaceId;view.render();await view.ready();
 reads=readPayloads(calls);
 assert.equal(reads.length,3);
 assert.equal(reads.at(-1).workspaceId,scopeB.storageId);
 assert.equal(workbenchPicker(view,'en').props.value,scopeB.storageId);
 const beforeLoss=reads.length;
 activeNative=undefined;view.render();await view.ready();
 assert.equal(readPayloads(calls).length,beforeLoss,'neither the cleared binding nor a fallback may read after losing native B');
 assert.equal(workbenchPicker(view,'en').props.value,'');
 assert.match(text(view.tree),/Choose a workspace to view personal memories/);
 assert.doesNotMatch(text(view.tree),/Alpha bound card|Beta bound card/);
 view.unmount();
});

test('a bound sole workspace that disappears stays unselected and needs a new choice even when it reappears',async()=>{
 let catalogues=0;
 const calls=[],pages=[];
 const views=[
  {...activeCatalog(),workspaces:[scopeA]},
  {...activeCatalog(),workspaces:[scopeB]},
  {...activeCatalog(),workspaces:[scopeA,scopeB]},
 ];
 const settings={
  locale:'en',ConfigurationPage:componentProps=>{pages.push(componentProps);return null;},
  memoryRpc:async(endpoint,payload)=>{
   calls.push([endpoint,clone(payload)]);
   if(endpoint==='catalog')return ok(views[Math.min(catalogues++,views.length-1)]);
   if(endpoint==='read')return ok({revision:'store',value:[{...card,title:payload.workspaceId===scopeB.storageId?'Beta card':'Alpha card'}],truncated:false});
   throw Error('unexpected RPC: '+endpoint);
  },
 };
 const view=mountClient(c=>c.portalComponents.Workbench,settings);
 await view.ready();
 assert.deepEqual(readPayloads(calls).map(read=>read.workspaceId),[scopeA.storageId]);
 const boundReads=readPayloads(calls).length;
 await showTab(view,'Configuration');pages.at(-1).onSaved();await view.ready();await view.ready();
 await showTab(view,'Personal memory');await view.ready();
 assert.equal(readPayloads(calls).length,boundReads,'the missing bound workspace must not be replaced by the new sole workspace');
 assert.equal(workbenchPicker(view,'en').props.value,'');
 assert.match(text(view.tree),/The selected workspace is no longer available\. Choose a workspace again\./);
 assert.doesNotMatch(text(view.tree),/Beta card/);
 await showTab(view,'Configuration');pages.at(-1).onSaved();await view.ready();await view.ready();
 await showTab(view,'Personal memory');await view.ready();
 assert.equal(readPayloads(calls).length,boundReads,'the reappearing bound workspace still requires an explicit choice');
 assert.equal(workbenchPicker(view,'en').props.value,'');
 assert.match(text(view.tree),/The selected workspace is no longer available\. Choose a workspace again\./);
 change(view,workbenchPicker(view,'en'),{value:scopeA.storageId});await view.ready();
 const reads=readPayloads(calls);
 assert.equal(reads.length,boundReads+1);
 assert.equal(reads.at(-1).workspaceId,scopeA.storageId);
 assert.match(text(view.tree),/Alpha card/);
 view.unmount();
});

test('a changed memoryRpc identity resets the sole-workspace binding without reviving it later',async()=>{
 let cataloguesA=0;
 const callsA=[],callsB=[];
 const rpcA=async(endpoint,payload)=>{
  callsA.push([endpoint,clone(payload)]);
  if(endpoint==='catalog')return ok({...activeCatalog(),workspaces:cataloguesA++===0?[scopeA]:[scopeA,scopeB]});
  if(endpoint==='read')return ok({revision:'store',value:[],truncated:false});
  throw Error('unexpected RPC: '+endpoint);
 };
 const rpcB=async(endpoint,payload)=>{
  callsB.push([endpoint,clone(payload)]);
  if(endpoint==='catalog')return ok({...activeCatalog(),workspaces:[scopeB]});
  if(endpoint==='read')return ok({revision:'store',value:[],truncated:false});
  throw Error('unexpected RPC: '+endpoint);
 };
 const settings=memoryRpc=>({locale:'en',memoryRpc});
 const view=mountClient(c=>c.portalComponents.Workbench,settings(rpcA));
 await view.ready();
 assert.deepEqual(readPayloads(callsA).map(read=>read.workspaceId),[scopeA.storageId]);
 view.render(settings(rpcB));await view.ready();await view.ready();
 assert.deepEqual(readPayloads(callsB).map(read=>read.workspaceId),[scopeB.storageId],'the new identity derives and binds its own sole workspace');
 view.render(settings(rpcA));await view.ready();await view.ready();
 assert.equal(readPayloads(callsA).length,1,'returning to the old identity must not restore its old automatic binding');
 assert.equal(workbenchPicker(view,'en').props.value,'');
 assert.match(text(view.tree),/Choose a workspace to view personal memories/);
 view.unmount();
});

test('a nonempty active native workspace ID with no match never falls back to the sole workspace',async()=>{
 let activeNative='native-not-registered';
 const calls=[];
 const useSessions=selector=>selector({byId:{active:{id:'s-active',...(activeNative===undefined?{}:{workspaceId:activeNative}),retainedBy:{mainView:1}}}});
 const view=mountClient(c=>c.portalComponents.Workbench,{locale:'en',useSessions,memoryRpc:async(endpoint,payload)=>{
  calls.push([endpoint,clone(payload)]);
  if(endpoint==='catalog')return ok({...activeCatalog(),workspaces:[scopeA]});
  if(endpoint==='read')return ok({revision:'store',value:[{...card,title:'Sole card'}],truncated:false});
  throw Error('unexpected RPC: '+endpoint);
 }});
 await view.ready();
 assert.deepEqual(readPayloads(calls),[],'an active native ID without a catalog row blocks the sole fallback');
 assert.equal(workbenchPicker(view,'en').props.value,'');
 assert.match(text(view.tree),/Choose a workspace to view personal memories/);
 activeNative=undefined;view.render();await view.ready();
 assert.deepEqual(readPayloads(calls).map(read=>read.workspaceId),[scopeA.storageId],'the sole fallback applies only once there is no active native selection');
 assert.equal(workbenchPicker(view,'en').props.value,scopeA.storageId);
 assert.match(text(view.tree),/Sole card/);
 view.unmount();
});

test('invalid_scope has a specific actionable message in English and Chinese',async()=>{
 for(const locale of ['en','zh-CN']){
  const view=mountClient(c=>c.portalComponents.Workbench,{locale,memoryRpc:async(endpoint)=>{
   if(endpoint==='catalog')return ok({...activeCatalog(),workspaces:[scopeA]});
   if(endpoint==='read')return {ok:false,error:{code:'invalid_scope',message:'synthetic private details',details:{}}};
   throw Error('unexpected RPC: '+endpoint);
  }});
  await view.ready();
  const rendered=text(view.tree);
  assert.match(rendered,/invalid_scope/);
  assert.match(rendered,locale.startsWith('zh')?/选择工作空间.*重试/:/Choose a workspace.*retry/i);
  assert.doesNotMatch(rendered,/synthetic private details|无法读取或管理记忆|Memory is unavailable\. Check configuration and access/);
  view.unmount();
 }
});
