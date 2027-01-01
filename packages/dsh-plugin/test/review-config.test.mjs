import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeReviewConfig,REVIEW_DEFAULTS,REVIEW_BOUNDS} from '../src/review/config.mjs';
test('review defaults and inclusive integer ranges reject rather than clamp',()=>{
 assert.deepEqual(normalizeReviewConfig(),{enabled:true,maxIterations:10,maxToolCalls:30,timeoutSeconds:600,idleMs:30000,minIntervalMs:60000,fallbackMs:180000,dialogTokens:32768,lookbackTurns:10,batchTurns:20,maxContextChars:24000,persistWatermark:false,agentTeams:'pause',maxTokens:16384,reasoningEffort:'inherit'});
 assert.deepEqual(REVIEW_BOUNDS.maxTokens,[128,32768]);
 for(const [key,[min,max]] of Object.entries(REVIEW_BOUNDS)){assert.equal(normalizeReviewConfig({[key]:min})[key],min);assert.equal(normalizeReviewConfig({[key]:max})[key],max);for(const value of [min-1,max+1,1.5,NaN,Infinity,'5',null])assert.throws(()=>normalizeReviewConfig({[key]:value}),/invalid_review/);}
 for(const effort of ['inherit','low','medium','high'])assert.equal(normalizeReviewConfig({reasoningEffort:effort}).reasoningEffort,effort);
 for(const value of [null,[],true,{enabled:1},{persistWatermark:'false'},{agentTeams:'auto'},{reasoningEffort:'xhigh'},{reasoningEffort:1},{silent:true}])assert.throws(()=>normalizeReviewConfig(value),/invalid_review/);
 assert(Object.isFrozen(REVIEW_DEFAULTS));assert.equal(normalizeReviewConfig({maxPerSession:0}).enabled,false);
});
