import test from 'node:test';
import assert from 'node:assert/strict';
import {createMemoryService} from '../src/memory-service.mjs';
import {createMemoryHandler} from '../src/dsh/rpc.mjs';
import {mountClient,all,text,button,control} from './client-fixture.mjs';

function fixture(){
 const cards=Array.from({length:101},(_,i)=>({cardId:`card-${i}`,title:`Example ${i}`,content:'a'.repeat(4000),revision:1,kind:i%2?'pitfall':'fact',shareScope:i<2?'shareable':'personal',visibility:{state:'visible',stateVersion:0,remoteSyncStatus:'pending_remote_verify'},evidence:[{excerpt:'x'.repeat(13000)}]}));
 const seen=[];
 const ledger={listCards:()=>cards,card:id=>cards.find(c=>c.cardId===id)};
 const sync={reconcile:c=>{seen.push(c.cardId);return c===cards[0]?{...c,visibility:{...c.visibility,remoteSyncStatus:'verified'}}:{...c,syncState:'conflict',syncCode:'synthetic-internal-code'};}};
 const config={dataDir:'synthetic',semanticRetrieval:{personal:false}};
 const authority={runtimeConfig:config,forOwner:()=>({atWorkspace:()=>({})}),assertContext:()=>({kind:'owner',workspaceId:'workspace'})};
 const service=createMemoryService({ledger,sync,authority,config});
 const runtime={service,authority};
 const handler=createMemoryHandler({getRuntime:()=>runtime,getConfig:()=>config,workspaceRegistry:{list:()=>[]}});
 async function read(operation,input,domain='personal'){
  const result=await handler('read',{domain,operation,input},undefined,{principal:{kind:'owner'},signal:new AbortController().signal});
  assert.equal(result.ok,true,result.error?.code);return result.value;
 }
 return {read,seen,service};
}
test('owner pages count long cards past rank 100 without sending private IDs or changing agent limits',async()=>{
 const {read,seen,service}=fixture();
 const browse=page=>read('browse',{query:'',page,limit:50,filter:'all'});
 const first=await browse(1);assert.equal(first.value.length,50);assert.equal(first.hasNext,true);
 assert.equal(first.value[0].evidenceCount,1);assert.ok(!JSON.stringify(first).includes('x'.repeat(500)));
 assert.equal((await browse(2)).value[0].cardId,'card-50');
 const last=await browse(3);assert.deepEqual(last.value.map(c=>c.cardId),['card-100']);assert.equal(last.hasNext,false);
 assert.deepEqual(seen,['card-0','card-1']);
 assert.equal(last.total,101);assert.equal(last.matched,101);assert.equal(last.page,3);
 const filtered=await read('browse',{query:'',page:4,limit:50,filter:'pitfall'});
 assert.equal(filtered.total,101);assert.equal(filtered.matched,50);assert.equal(filtered.page,1);assert.equal(filtered.value.length,50);
 await assert.rejects(service.recall({workspaceId:'workspace',assert(){}},{op:'search',domain:'personal',query:'',limit:50}),{code:'invalid_limit'});
});
for(const domain of ['personal','team'])test(`${domain} shows total, current count, numeric pages and human attribution without evidence`,async()=>{
 const management={read:async(op,{page,limit,filter})=>{
  assert.equal(op,'browse');const matched=filter==='pitfall'?11:101;
  return {revision:'1',total:101,matched,page,hasNext:page*limit<matched,value:Array.from({length:Math.min(limit,matched-(page-1)*limit)},(_,i)=>({cardId:`c${i}`,kind:'pitfall',title:'Example',isMine:true,originKind:'manual',shareScope:'shareable',evidence:[{excerpt:'secret excerpt'}]}))};
 }};
 const v=mountClient(c=>c.portalComponents.MemoryView,{domain,locale:'zh-CN',management});await v.ready();
 assert.match(text(v.tree),/总卡片数\s*101.*当前页卡片数\s*10.*第 1 \/ 11 页/);
 await button(v,'11').props.onClick();await v.ready();assert.match(text(v.tree),/当前页卡片数\s*1\D.*第 11 \/ 11 页/);
 assert.equal(button(v,'下一页').props.disabled,true);
 await button(v,'踩坑').props.onClick();await v.ready();assert.match(text(v.tree),/总卡片数\s*101.*匹配 11 张.*第 1 \/ 2 页/);
 button(v,'查看详情').props.onClick();await v.ready();assert.match(text(v.tree),/手动提炼/);assert.doesNotMatch(text(v.tree),/来源与证据|来源不明|secret excerpt/);
});
test('personal workbench shows three states in list and exact detail; paging, size and search use card counts',async()=>{
 const view=mountClient(c=>c.portalComponents.MemoryView,{domain:'personal',locale:'zh-CN',exactDetail:true,management:fixture()});await view.ready();
 const rows=()=>all(view.tree,n=>n.props.className==='mp-card');
 assert.equal(rows().length,10);
 for(const [i,label] of ['已共享','未共享','纯私人记忆'].entries()){
  assert.ok(text(rows()[i]).includes(label));await all(rows()[i],n=>n.type==='button')[0].props.onClick();await view.ready();
  assert.ok(text(all(view.tree,n=>n.type==='aside')[0]).includes(label));
  if(i===1){
   for(const node of [rows()[i],all(view.tree,n=>n.type==='aside')[0]]){
    assert.ok(text(node).includes('团队记录冲突'));assert.doesNotMatch(text(node),/synthetic-internal-code/);
   }
  }
 }
 await button(view,'下一页').props.onClick();await view.ready();assert.match(text(rows()[0]),/Example 10/);
 await button(view,'上一页').props.onClick();await view.ready();assert.match(text(rows()[0]),/Example 0/);
 for(const size of [20,50]){
  await button(view,'下一页').props.onClick();await view.ready();
  await control(view,'每页条数','select').props.onChange({target:{value:String(size)}});await view.ready();
  assert.equal(rows().length,size);assert.equal(button(view,'上一页').props.disabled,true);
 }
 await button(view,'下一页').props.onClick();await view.ready();
 control(view,'搜索记忆').props.onChange({target:{value:'Example'}});view.render();
 await all(view.tree,n=>n.type==='form')[0].props.onSubmit({preventDefault(){}});await view.ready();
 assert.equal(button(view,'上一页').props.disabled,true);assert.equal(rows().length,50);
});
