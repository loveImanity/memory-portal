import test from 'node:test';
import assert from 'node:assert/strict';
import {buildReviewEvidence} from '../src/review/evidence.mjs';
import {events} from './support/review.mjs';
const build=(e,extra={})=>buildReviewEvidence(e,{sessionId:'s',maxContextChars:24000,...extra});
test('completed visible direct user evidence keeps exact coordinates and frozen original lines',()=>{
 const e=events(['a\n\nb','scheduled','replacement']);e[2].data.source.kind='schedule';e[3].surfaceOp={op:'replace',startSeq:2,endSeq:2};const r=build(e,{visibleSeqs:new Set([1,3])});assert.deepEqual(r.entries,[{seq:1,time:101,text:'a\n\nb'}]);assert.equal(r.throughSeq,4);assert.equal(r.original.messages[0].blocks[0],'a\n\nb');assert(Object.isFrozen(r.entries[0]));assert(Object.isFrozen(r.original.messages));
});
test('reject newer unfinished, mismatched, cancelled, malformed and beyond2048 boundaries',()=>{
 for(const kind of ['aborted','interrupted','forked','error','max-tokens']){const e=events();e.at(-1).data.reason.kind=kind;assert.equal(build(e),undefined);}
 const e=events();e.at(-1).data.turn=2;assert.equal(build(e),undefined);assert.equal(build([...events(),{seq:3,time:1,type:'turn/start',data:{turn:2}}]),undefined);
 assert.equal(build([{...events()[0],seq:NaN},...events().slice(1)]),undefined);
 const long=events();long.splice(1,0,...Array.from({length:2048},(_,i)=>({seq:i+1,time:1,type:'step/start',data:{turn:1,step:1}})));long.forEach((e,i)=>e.seq=i);assert.equal(build(long),undefined);
});
test('whole-message skip,32 message and64000 hard bounds, duplicate IDs do not repeat',()=>{
 const r=build(events(['x'.repeat(1001),'yes']),{maxContextChars:1000});assert.deepEqual(r.entries.map(e=>e.text),['yes']);
 assert.equal(build(events(Array(33).fill('x'))).entries.length,32);assert.equal(build(events(['x'.repeat(64001),'yes']),{maxContextChars:1000000}).entries.length,1);
 const e=events(['one','two']);e[2].data.id=e[1].data.id;assert.equal(build(e).entries.length,1);
});
