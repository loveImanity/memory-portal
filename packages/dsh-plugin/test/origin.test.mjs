import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {OriginIndex,originPointer} from '../src/origin.mjs';
import {digest} from '../src/domain.mjs';

const binding='a'.repeat(64);
const input={seq:5};
const review={sessionId:'old-session',turn:2,throughSeq:9,entries:[{seq:5,time:123,text:'Shared exact claim\nPrivate original text'}]};
const item={domain:'team',workspaceId:'project',bindingFingerprint:binding,principalId:'alice',command:{card:{evidence:[{id:'ev-1'}]}},origin:{sessionId:'old-session',turn:2,throughSeq:9,seq:5,textDigest:''}};
const card={id:'card',revision:2,status:'published',evidence:[{id:'ev-1'}]};
const scope={domain:'team',workspaceId:'project',bindingFingerprint:binding,principalId:'alice'};
const original={...review,original:{messages:[{seq:5,role:'user',blocks:['Shared exact claim\nPrivate original text']},{seq:8,role:'assistant',blocks:['Answer, only the visible text']}]}};

test('own receipt-linked reference survives reopen but cannot move across principals, bindings or revisions',async t=>{
 const root=mkdtempSync(join(tmpdir(),'origin-'));
 const filename=join(root,'origins.sqlite');let index=new OriginIndex({filename});
 index.record({...item,origin:originPointer(input,review)},{cardId:'card',revision:1,completion:'candidate'});index.close();
 index=new OriginIndex({filename});t.after(()=>{index.close();rmSync(root,{recursive:true,force:true});});
 const [ref]=index.references(card,scope,['ev-1']);assert.equal(ref.evidenceId,'ev-1');assert.doesNotMatch(ref.sourceRef,/old-session|ev-1/);
 assert.deepEqual(index.references(card,{...scope,principalId:'bob'},['ev-1']),[]);
 assert.deepEqual(index.references(card,scope,[]),[]);
 assert.deepEqual(index.references(card,{...scope,workspaceId:'other'},['ev-1']),[]);
 const reader=async (workspace,session,position)=>{assert.equal(workspace,'project');assert.equal(session,'old-session');assert.deepEqual(position,{turn:2,throughSeq:9});return original;};
 const page=await index.read({card,scope,ownEvidenceIds:['ev-1'],sourceRef:ref.sourceRef,reader,budget:4000});
 assert.deepEqual(page.messages.map(m=>m.text),['Shared exact claim\nPrivate original text','Answer, only the visible text']);
 assert.equal(page.nextCursor,null);
 await assert.rejects(()=>index.read({card:{...card,revision:3},scope,ownEvidenceIds:['ev-1'],sourceRef:ref.sourceRef,reader,budget:4000}),/original_unavailable/);
});

test('assistant originals verify the same visible assistant witness without accepting user entries', async t => {
  const root=mkdtempSync(join(tmpdir(),'origin-assistant-'));
  const index=new OriginIndex({filename:join(root,'origins.sqlite')});
  const second=new OriginIndex({filename:join(root,'second.sqlite')});
  t.after(()=>{index.close();second.close();rmSync(root,{recursive:true,force:true});});
  const answer='Answer, only the visible text';
  const item={...baseItem(),origin:{sessionId:'old-session',turn:2,throughSeq:9,seq:8,role:'assistant',textDigest:digest(answer)}};
  index.record({...item,command:{card:{evidence:[{id:'ev-1'}]}}},{cardId:'card',revision:1,completion:'committed'});
  const args={card,scope,ownEvidenceIds:['ev-1'],sourceRef:index.references(card,scope,['ev-1'])[0].sourceRef,budget:700};
  const page=await index.read({...args,reader:async()=>original});
  assert.equal(page.messages.find(m=>m.role==='assistant'&&m.seq===8)?.text,answer);
  await assert.rejects(()=>index.read({...args,reader:async()=>({...original,original:{messages:original.original.messages.map(m=>m.seq===8?{...m,blocks:['changed']}:m)}})}),/original_unavailable/);
  const roleSwap={...baseItem(),origin:{sessionId:'old-session',turn:2,throughSeq:9,seq:5,role:'assistant',textDigest:digest('Shared exact claim\nPrivate original text')}};
  second.record({...roleSwap,command:{card:{evidence:[{id:'ev-1'}]}}},{cardId:'card',revision:1,completion:'committed'});
  const ref=second.references(card,scope,['ev-1'])[0].sourceRef;
  await assert.rejects(()=>second.read({...args,sourceRef:ref,reader:async()=>original}),/original_unavailable/);
});

function baseItem(){return {domain:'team',workspaceId:'project',bindingFingerprint:binding,principalId:'alice'};}

test('personal original references accept only the fixed local principal',t=>{
 const root=mkdtempSync(join(tmpdir(),'origin-local-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const filename=join(root,'origins.sqlite');
 assert.throws(()=>new OriginIndex({filename,ownerId:'local'}),{code:'invalid_shape'});
 const index=new OriginIndex({filename});
 try{
  const personal={...scope,domain:'personal',principalId:'local'};
  const record={...item,...personal,origin:originPointer(input,review)};
  index.record(record,{cardId:'card',completion:'committed'});
  assert.equal(index.references(card,personal,['ev-1']).length,1);
  assert.throws(()=>index.record({...record,principalId:'alice'},{cardId:'card',completion:'committed'}),{code:'principal_mismatch'});
 }finally{index.close();}
});

test('missing, changed, or secret-bearing originals fail closed; page cursor is reference-bound',async t=>{
 const root=mkdtempSync(join(tmpdir(),'origin-page-'));
 const index=new OriginIndex({filename:join(root,'origins.sqlite')});t.after(()=>{index.close();rmSync(root,{recursive:true,force:true});});
 index.record({...item,origin:originPointer(input,review)},{cardId:'card',revision:1,completion:'committed'});
 const args={card,scope,ownEvidenceIds:['ev-1'],sourceRef:index.references(card,scope,['ev-1'])[0].sourceRef,budget:700};
 await assert.rejects(()=>index.read({...args,reader:async()=>undefined}),/original_unavailable/);
 await assert.rejects(()=>index.read({...args,reader:async()=>({...original,entries:[{...review.entries[0],text:'changed'}]})}),/original_unavailable/);
 await assert.rejects(()=>index.read({...args,reader:async()=>({...original,original:{messages:[...original.original.messages,{seq:8,role:'assistant',blocks:['Bearer ABCDEFGHIJKLMNOPQRSTUVWXYZ']}]}})}),/original_unavailable/);
 const large={...original,original:{messages:[...original.original.messages,{seq:8,role:'assistant',blocks:['你'.repeat(900)]}]}};
 const first=await index.read({...args,reader:async()=>large});assert.ok(first.nextCursor);assert.ok(JSON.stringify(first).length<=700);
 let text=first.messages.map(m=>m.text).join('');let next=first.nextCursor;
 for(let i=0;next&&i<20;i++){const page=await index.read({...args,reader:async()=>large,cursor:next});text+=page.messages.map(m=>m.text).join('');next=page.nextCursor;}
 assert.equal(next,null);assert.ok(text.endsWith('你'.repeat(900)));
 await assert.rejects(()=>index.read({...args,reader:async()=>large,cursor:first.nextCursor+'x'}),/original_unavailable/);
});
