import {check,exact,noSecrets,object} from './domain.mjs';

export const EXTRACTION_CONTEXT_DEFAULTS=Object.freeze({previousTurns:5,maxTokens:4096});
export const EXTRACTION_CONTEXT_BOUNDS=Object.freeze({previousTurns:Object.freeze([0,20]),maxTokens:Object.freeze([0,32768])});
// Message framing costs tokens too; keep a small reserve so the configured
// budget is an upper bound for the context payload rather than text alone.
const MESSAGE_OVERHEAD_TOKENS=8;
const MAX_CONTEXT_MESSAGES=32;

export function normalizeExtractionContext(value={}){
 check(object(value)&&Object.keys(value).every(key=>Object.hasOwn(EXTRACTION_CONTEXT_DEFAULTS,key)),'invalid_extraction_context');
 const result={...EXTRACTION_CONTEXT_DEFAULTS,...value};
 for(const [key,[min,max]] of Object.entries(EXTRACTION_CONTEXT_BOUNDS)){
  check(Number.isInteger(result[key])&&result[key]>=min&&result[key]<=max,'invalid_extraction_context');
 }
 return Object.freeze(result);
}

// No provider tokenizer is available at this boundary. This deliberately
// conservative approximation avoids undercounting CJK text and punctuation.
export function estimateContextTokens(value){
 check(typeof value==='string','invalid_extraction_context');
 let ascii=0,other=0;
 for(const character of value){
  if(character.codePointAt(0)<128)ascii++;
  else other++;
 }
 return Math.ceil(ascii/3)+other*2;
}

// Automatic review has its own dialogue limit. A route's output cap is not
// its input capacity. The caller reserves non-dialogue input and output.
export function reviewBudget({lookback=10,turns=20,dialogTokens=32768,routeTokens,reservedTokens=0,maxChars=32000}={}){
 check([lookback,turns,dialogTokens,routeTokens??0,reservedTokens,maxChars].every(n=>Number.isSafeInteger(n)&&n>=0),'invalid_review_limits');
 return {lookback:Math.min(10,lookback),turns:Math.min(20,turns),chars:Math.min(32000,maxChars),
  tokens:Math.min(32768,dialogTokens,routeTokens==null?Infinity:Math.max(0,routeTokens-reservedTokens))};
}

/** Select complete recent turns (never partial turns) within both limits. */
export function selectExtractionContext(turns,options={}){
 check(Array.isArray(turns),'invalid_extraction_context');
 const config=normalizeExtractionContext(options);
 if(!config.previousTurns||!config.maxTokens)return [];
 let remaining=config.maxTokens,selected=[];
 for(const candidate of turns.slice(-config.previousTurns).reverse()){
  check(object(candidate),'invalid_extraction_context');
  exact(candidate,['turn','messages']);
  check(Number.isSafeInteger(candidate.turn)&&candidate.turn>0&&Array.isArray(candidate.messages)&&candidate.messages.length<=MAX_CONTEXT_MESSAGES,'invalid_extraction_context');
  const messages=[];
  for(const message of candidate.messages){
   check(object(message),'invalid_extraction_context');
   exact(message,['role','text']);
   check((message.role==='user'||message.role==='assistant')&&typeof message.text==='string'&&message.text.length<=64000,'invalid_extraction_context');
   if(!message.text.trim())continue;
   noSecrets(message.text);
   messages.push({role:message.role,text:message.text});
  }
  const cost=messages.reduce((total,message)=>total+estimateContextTokens(message.text)+MESSAGE_OVERHEAD_TOKENS,0);
  if(cost>remaining)break;
  selected.unshift({turn:candidate.turn,messages});
  remaining-=cost;
 }
 return selected;
}
