import {check} from '../domain.mjs';
export const ACTIVE_LEARNING_DEFAULTS=Object.freeze({enabled:true});
export const REVIEW_REASONING_EFFORTS=Object.freeze(['inherit','low','medium','high']);
export const REVIEW_DEFAULTS=Object.freeze({enabled:true,maxIterations:10,maxToolCalls:30,timeoutSeconds:600,idleMs:30000,minIntervalMs:60000,fallbackMs:180000,dialogTokens:32768,lookbackTurns:10,batchTurns:20,maxContextChars:24000,persistWatermark:false,agentTeams:'pause',maxTokens:16384,reasoningEffort:'inherit'});
export const REVIEW_BOUNDS=Object.freeze(Object.fromEntries(Object.entries({maxIterations:[1,50],maxToolCalls:[1,150],timeoutSeconds:[1,3600],idleMs:[5000,86400000],minIntervalMs:[5000,86400000],fallbackMs:[5000,86400000],dialogTokens:[1,32768],lookbackTurns:[0,10],batchTurns:[1,20],maxContextChars:[1000,1000000],maxTokens:[128,32768]}).map(([k,v])=>[k,Object.freeze(v)])));
// The bounded policy projection is shared with automatic admission. It says
// whether policy permits work, not whether a session is eligible or the journal is healthy.
export function automaticReviewPolicy(config,review=config.review??REVIEW_DEFAULTS){
 const reason=config.enabled!==true?'disabled':review.enabled===false||review.maxPerSession===0?'review_disabled':config.writeEnabled===false?'write_disabled':config.confirmWrites===true?'confirmation_required':null;
 return {state:reason==='disabled'||reason==='review_disabled'?'off':reason?'paused':'on',reason};
}
export function normalizeActiveLearningConfig(value={}){
 check(value&&typeof value==='object'&&!Array.isArray(value),'invalid_configuration');
 check(Object.keys(value).every(key=>Object.hasOwn(ACTIVE_LEARNING_DEFAULTS,key)),'invalid_configuration');
 const result={...ACTIVE_LEARNING_DEFAULTS,...value};
 check(typeof result.enabled==='boolean','invalid_configuration');
 return Object.freeze(result);
}
export function normalizeReviewConfig(value={}){
 check(value&&typeof value==='object'&&!Array.isArray(value),'invalid_review');
 const {maxPerSession,...fields}=value;
 if(Object.hasOwn(value,'maxPerSession'))check(Number.isInteger(maxPerSession)&&maxPerSession>=0&&maxPerSession<=200,'invalid_review');
 check(Object.keys(fields).every(key=>Object.hasOwn(REVIEW_DEFAULTS,key)),'invalid_review');
 const result={...REVIEW_DEFAULTS,...fields,...(maxPerSession===0?{enabled:false}:{})};
 for(const [key,[min,max]] of Object.entries(REVIEW_BOUNDS))check(Number.isInteger(result[key])&&result[key]>=min&&result[key]<=max,'invalid_review');
 for(const key of ['enabled','persistWatermark'])check(typeof result[key]==='boolean','invalid_review');
 check(['pause','scoped'].includes(result.agentTeams),'invalid_review');
 check(REVIEW_REASONING_EFFORTS.includes(result.reasoningEffort),'invalid_review');
 return Object.freeze(result);
}
