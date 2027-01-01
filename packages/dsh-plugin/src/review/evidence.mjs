// Bounded direct-user evidence contract adapted from Mnemon 0c4316a6,
// src/host/review-evidence.ts. MIT attribution in ../../THIRD_PARTY_NOTICES.md.
export const MAX_RAW_EVENTS=2048,MAX_USER_MESSAGES=32,MAX_EVIDENCE_CHARS=64000;
const safe=value=>Number.isSafeInteger(value)&&value>=0;
export function freeze(value){if(value&&typeof value==='object'&&!Object.isFrozen(value)){for(const v of Object.values(value))freeze(v);Object.freeze(value);}return value;}
// No images, attachment bytes, reasoning, tool content or inferred source identities.
export function directText(event){
 if(event.type!=='user/message'||event.data?.role!=='user'||event.data?.source?.kind!=='user'||event.surfaceOp!==undefined&&event.surfaceOp!=='append')return;
 const blocks=event.data.content;if(!Array.isArray(blocks))return;
 let size=0;const text=[];for(const block of blocks)if(block?.type==='text'&&typeof block.text==='string'){size+=block.text.length+(text.length?1:0);if(size>MAX_EVIDENCE_CHARS)return; text.push(block.text);}
 const joined=text.join('\n');return joined.length<=MAX_EVIDENCE_CHARS?joined:undefined;
}
const SURFACE_TYPES=new Set(['system/message','developer/message','user/message','assistant/message','tool/result']);
// Native replacement endpoints are positions in an ordered surface, not a seq
// interval. Missing endpoints invalidate all previously tracked candidates;
// only the replacement anchor and subsequent appends have provable order.
export function boundedVisible(events,{strict=false}={}){
 const nodes=[];
 for(const e of events){
  if(!SURFACE_TYPES.has(e.type)){if(e.surfaceOp!==undefined)return;continue;}
  const op=e.surfaceOp;
  if(op===undefined||op==='append'){nodes.push(e.seq);continue;}
  if(op?.op!=='replace')return;
  const start=nodes.indexOf(op.startSeq),end=nodes.indexOf(op.endSeq);
   if(start<0||end<0){if(strict)return;nodes.length=0;nodes.push(e.seq);continue;}
  if(end<start)return;
  nodes.splice(start,end-start+1,e.seq);
 }
 return new Set(nodes);
}
export function buildReviewEvidence(events,{sessionId,maxContextChars=24000,visibleSeqs}={}){
 if(!Array.isArray(events)||typeof sessionId!=='string'||!sessionId||!Number.isSafeInteger(maxContextChars)||maxContextChars<1)return;
 const window=events.slice(-MAX_RAW_EVENTS);let last=-1;for(const e of window){if(!safe(e.seq)||!safe(e.time)||e.seq<=last)return;last=e.seq;}
 let endIndex=-1;for(let i=window.length-1;i>=0;i--){if(window[i].type==='turn/start')return;if(window[i].type==='turn/end'){endIndex=i;break;}}
 if(endIndex<0)return;const end=window[endIndex],turn=end.data?.turn;if(!safe(turn)||end.data?.reason?.kind!=='completed')return;
 let start=-1,floor=-1;for(let i=endIndex-1;i>=0;i--){if(window[i].type==='turn/end'){floor=i;break;}if(window[i].type==='turn/start'){if(start>=0||window[i].data?.turn!==turn)return;start=i;}}
 if(start<0)return;
 const visible=visibleSeqs?new Set(visibleSeqs):boundedVisible(window);if(!visible)return;
 let budget=Math.min(maxContextChars,MAX_EVIDENCE_CHARS);const entries=[],seen=new Set();
 for(let i=endIndex-1;i>floor&&entries.length<MAX_USER_MESSAGES;i--){const e=window[i];if(!visible.has(e.seq))continue;const text=directText(e);if(text===undefined||!text.trim()||text.length>budget)continue;const id=e.data?.id;if(typeof id!=='string'||!id||seen.has(id))continue;seen.add(id);entries.push({seq:e.seq,time:e.time,text});budget-=text.length;}
 entries.reverse();return freeze({kind:'idle-review',sessionId,turn,throughSeq:end.seq,entries,original:{messages:entries.map(e=>({seq:e.seq,role:'user',blocks:[e.text]}))}});
}
