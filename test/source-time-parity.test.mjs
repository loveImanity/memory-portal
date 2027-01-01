import test from 'node:test';
import assert from 'node:assert/strict';
import * as personalTime from '../packages/dsh-plugin/src/source-time.mjs';
import * as teamTime from '../packages/team-server/src/source-time.mjs';

for(const [name,time] of [['personal',personalTime],['team',teamTime]])test(`${name} compares only complete direct maxima of equivalent scopes and kinds`,()=>{
 const card=(...times)=>({kind:'fact',applicability:'Café API',evidence:times.map(observedAt=>({kind:'user-assertion',observedAt}))});
 const previous=card(200,100),old={...card(150),applicability:' Cafe\u0301\n  API '};
 assert.throws(()=>time.assertFreshReplacement(previous,old),{name:'MemoryError',code:'source_time_conflict'});
 for(const next of [card(100,200),card(201,50),card(undefined),card(100,undefined),{...old,kind:'pitfall'},{...old,applicability:'other'}]){
  time.assertFreshReplacement(previous,next);
 }
 time.assertFreshReplacement(card(undefined),old);
 time.assertFreshReplacement(card(200,undefined),old);
});

test('independent packages agree on direct, partial and unknown source ranges',()=>{
 for(const times of [[],[300,100,300],[0,-1,5],[undefined,1.2,2**53]]){
  const evidence=[...times.map(observedAt=>({kind:'user-assertion',observedAt})),{kind:'test-result',observedAt:900}];
  assert.deepEqual(teamTime.sourceTimeOf(evidence),personalTime.sourceTimeOf(evidence));
 }
});
