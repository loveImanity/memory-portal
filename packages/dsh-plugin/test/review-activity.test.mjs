import test from 'node:test';
import assert from 'node:assert/strict';
import {scoreReviewActivity,reviewIntent,createReviewActivity} from '../src/review/activity.mjs';
test('exact activity score and substantive dual admission',()=>{
 for(const [userChars,turnCount,toolResults,uniqueTools,want] of [[150,1,0,0,4],[150,2,0,0,5],[100,1,5,3,5],[1000,2,100,8,9]])assert.equal(scoreReviewActivity({userChars,turnCount,toolResults,uniqueTools}),want);
 const a=createReviewActivity();a.add(1,{userChars:150});a.add(2,{userChars:169,assistantChars:599});assert.equal(a.snapshot().eligible,false);a.add(2,{userChars:170});assert.equal(a.snapshot().eligible,true);a.clear();a.add(1,{userChars:150,explicit:true});assert.equal(a.snapshot().eligible,true);
 a.add(2,{assistantChars:600});assert.equal(a.snapshot().eligible,true);a.add(3,{userChars:10000,noMaintenance:true,explicit:true});assert.equal(a.snapshot().eligible,false);a.add(4,{});assert.equal(a.snapshot().eligible,true);
});
test('exact positive patterns preserve wildcard and newline boundaries without regex opt-out veto',()=>{
 for(const text of ['please remember','记住','store '+'.'.repeat(30)+' memory'])assert.equal(reviewIntent(text).explicit,true);
 for(const text of ['do not remember','不要主动写记忆','please remember; no memory writes','别记下来'])assert.equal(reviewIntent(text).noMaintenance,false);
 assert.equal(reviewIntent('save'+'.'.repeat(32)+'memory').explicit,true);assert.equal(reviewIntent('save'+'.'.repeat(33)+'memory').explicit,false);
 assert.equal(reviewIntent('save\nmemory').explicit,false);
});
test('activity deduplicates turn replacement, bounds128 and excludes memory-only tools',()=>{
 const a=createReviewActivity();for(let i=0;i<130;i++)a.add(i,{userChars:1,toolResults:1,tools:['memory_portal_search','mnemon_search']});assert.equal(a.snapshot().turnCount,128);assert.equal(a.snapshot().userChars,128);assert.equal(a.snapshot().eligible,false);
 a.add(129,{userChars:1,toolResults:1,tools:['read']});assert.equal(a.snapshot().turnCount,128);assert.equal(a.snapshot().eligible,true);a.clear();assert.equal(a.snapshot().turnCount,0);
});
