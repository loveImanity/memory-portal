import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mountClient,text,all,deferred,clone} from './client-fixture.mjs';

const task=(state,n,extra={})=>({
 taskId:`task-${n}`,
 workspaceId:'a'.repeat(64),
 sessionId:`session-${n}`,
 trigger:'auto',
 redo:false,
 fence:`fence-${n}`,
 state,
 startedAt:1700000000000+n*1000,
 deadlineAt:1700000600000+n*1000,
 finishedAt:state==='running'?null:1700000005000+n*1000,
 reason:state==='failed'?'timeout':state==='interrupted'?'foreground':null,
 selection:{workspaceId:'a'.repeat(64),sessionId:`session-${n}`,trigger:'auto',turns:[{turn:n,startSeq:0,throughSeq:4}],redo:false},
 stats:state==='running'?null:{modelCalls:2,toolCalls:3,inputTokens:120,outputTokens:60,elapsedMs:5000,reviewedWrites:1,added:1,observed:0,feedbacks:0,relations:0},
 ...extra,
});
const ok=(items=[],nextCursor=null)=>({ok:true,value:{items,nextCursor}});
const mount=(rpc,props={},options)=>mountClient(c=>c.portalComponents.ReviewStatus,{rpc,workspaceId:'a'.repeat(64),t:(_zh,en)=>en,date:value=>Number.isSafeInteger(value)?'2023-11-14 22:13':'',...props},options);
const L1_FILTER_KEYS=new Set(['workspaceId','sessionId','state','before','cursor','limit']);

test('ReviewStatus sends only L1 Filter keys and never retired v2/v3 keys or automatic retry buttons',async()=>{
 const calls=[];
 const view=mount(async(ep,p)=>{calls.push([ep,clone(p)]);return ok([task('succeeded',1),task('interrupted',2),task('failed',3)]);});
 await view.ready();
 assert.ok(calls.length>=1);
 for(const [ep,payload] of calls){
  assert.equal(ep,'review-status');
  for(const key of Object.keys(payload??{}))assert.equal(L1_FILTER_KEYS.has(key),true,`unexpected review-status key: ${key}`);
  assert.equal(Object.hasOwn(payload??{},'beforeOrder'),false);
  assert.equal(Object.hasOwn(payload??{},'beforeAttemptOrder'),false);
  assert.equal(Object.hasOwn(payload??{},'status'),false);
 }
 assert.ok(all(view.tree,x=>x.type==='button').every(x=>!/(?:replay|resume|retry run)/i.test(text(x))));
 assert.match(text(view.tree),/session-1/);
 view.unmount();
});

test('ReviewStatus reports feature_unavailable explicitly and stops automatic polling',async()=>{
 const scheduled=new Map();let id=0;
 const view=mount(async()=>({ok:false,error:{code:'feature_unavailable',message:'feature_unavailable',details:{}}}),{},{timers:{setTimeout(fn){scheduled.set(++id,fn);return id;},clearTimeout(key){scheduled.delete(key);}}});
 await view.ready();
 assert.match(text(view.tree),/unavailable/i);
 assert.equal(scheduled.size,0);
 view.unmount();
});

test('ReviewStatus hides raw error details on owner denial',async()=>{
 const view=mount(async()=>({ok:false,error:{code:'forbidden',message:'PRIVATE_OWNER_ERROR_DETAIL',details:{}}}));
 await view.ready();
 assert.match(text(view.tree),/owner/i);
 assert.doesNotMatch(text(view.tree),/PRIVATE_OWNER_ERROR_DETAIL/);
 view.unmount();
});

test('ReviewStatus aborts in-flight requests and cancels timers on unmount',async()=>{
 const requests=[],pending=deferred(),scheduled=new Map();let id=0;
 const view=mount((ep,p,signal)=>{requests.push([ep,p,signal]);return requests.length===1?Promise.resolve(ok()):pending.promise;},{},{timers:{setTimeout(fn){scheduled.set(++id,fn);return id;},clearTimeout(key){scheduled.delete(key);}}});
 await view.ready();
 if(scheduled.size>0){
  const [key,fn]=[...scheduled][0];scheduled.delete(key);fn();
  assert.equal(requests.length,2);
  view.unmount();
  assert.equal(requests[1][2].aborted,true);
 }else{
  view.unmount();
 }
 pending.resolve(ok([task('interrupted',9)]));
 await new Promise(r=>setImmediate(r));
 assert.equal(scheduled.size,0);
});
