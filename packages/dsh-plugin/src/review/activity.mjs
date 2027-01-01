// Score and intent patterns adapted from Mnemon 0c4316a6, review-activity.ts
// and lifecycle.ts:156–169. MIT attribution: ../../THIRD_PARTY_NOTICES.md.
const EXPLICIT=[/(?:记住|记下来|保存到记忆|写入记忆|长期记录)/u,/\b(?:please\s+)?remember\b/iu,/\b(?:save|store|write|record|persist)\b.{0,32}\b(?:memory|memories)\b/iu];
export function reviewIntent(value){
 const text=value.normalize('NFKC').replace(/[‘’ʼ]/gu,"'").replace(/\p{Cf}/gu,'');
 // Leave opt-out semantics ("don't remember X, remember Y") to the LLM reviewer
 // rather than regex-vetoing the whole turn.
 return {explicit:EXPLICIT.some(re=>re.test(text)),noMaintenance:false};
}
export function scoreReviewActivity({userChars=0,turnCount=0,toolResults=0,uniqueTools=0}={}){return Math.min(Math.floor(userChars/50),3)+turnCount+Math.min(Math.floor(toolResults/5),2)+(uniqueTools<3?0:Math.min(uniqueTools-2,2));}
export function createReviewActivity(){
 const turns=new Map();let latest;
 return Object.freeze({add(key,value){turns.set(key,Object.freeze({...value,tools:Object.freeze([...(value.tools??[])])}));latest=key;while(turns.size>128)turns.delete(turns.keys().next().value);},clear(){turns.clear();latest=undefined;},snapshot(){
  let userChars=0,assistantChars=0,toolResults=0,turnCount=0,explicit=false,nonMemoryTool=false;const tools=new Set();
  for(const t of turns.values()){if(t.noMaintenance)continue;turnCount++;userChars+=t.userChars??0;assistantChars+=t.assistantChars??0;toolResults+=t.toolResults??0;explicit||=t.explicit===true;for(const name of t.tools??[]){tools.add(name);if(t.toolResults>0&&!/^(?:memory_portal_|mnemon_)/u.test(name))nonMemoryTool=true;}}
  const noMaintenance=turns.get(latest)?.noMaintenance===true,score=scoreReviewActivity({userChars,turnCount,toolResults,uniqueTools:tools.size});
  return Object.freeze({userChars,assistantChars,toolResults,turnCount,uniqueTools:tools.size,explicit,nonMemoryTool,noMaintenance,score,eligible:!noMaintenance&&(explicit||score>=5&&(userChars>=320||assistantChars>=600||nonMemoryTool))});
 }});
}
