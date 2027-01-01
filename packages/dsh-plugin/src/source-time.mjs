import {MemoryError} from './domain.mjs';

// Kept package-local; test/source-time-parity.test.mjs checks both distributions.
export function sourceTimeOf(evidence){
 let firstSourceAt=null,lastSourceAt=null,total=0,usable=0;
 for(const {kind,observedAt} of evidence){
  if(kind!=='user-assertion')continue;
  total++;
  if(!Number.isSafeInteger(observedAt)||observedAt<0)continue;
  usable++;
  if(firstSourceAt===null||observedAt<firstSourceAt)firstSourceAt=observedAt;
  if(lastSourceAt===null||observedAt>lastSourceAt)lastSourceAt=observedAt;
 }
 const trust=usable===0?'unknown':usable===total?'direct':'partial';
 return {firstSourceAt,lastSourceAt,sourceTime:{trust,usable,total}};
}

/** Compute direct user source-time bounds from learning {sourceKind} or legacy {kind} evidence rows. */
export function learningSourceTimeOf(evidence){
 let firstSourceAt=null,lastSourceAt=null,total=0,usable=0;
 for(const item of evidence??[]){
  const kind=item?.sourceKind??item?.kind;
  if(kind!=='user_assertion'&&kind!=='user-assertion')continue;
  total++;
  const observedAt=item?.observedAt;
  if(!Number.isSafeInteger(observedAt)||observedAt<0)continue;
  usable++;
  if(firstSourceAt===null||observedAt<firstSourceAt)firstSourceAt=observedAt;
  if(lastSourceAt===null||observedAt>lastSourceAt)lastSourceAt=observedAt;
 }
 const trust=usable===0?'unknown':usable===total?'direct':'partial';
 return {firstSourceAt,lastSourceAt,sourceTime:{trust,usable,total}};
}

const WEEKDAYS=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const MIN_CALENDAR_MS=86400000;

export function formatUtcTimestamp(ms){
 if(!Number.isSafeInteger(ms)||ms<MIN_CALENDAR_MS)return undefined;
 const d=new Date(ms);
 if(Number.isNaN(d.getTime()))return undefined;
 const pad=n=>String(n).padStart(2,'0');
 return `${d.getUTCFullYear()}-${pad(d.getUTCMonth()+1)}-${pad(d.getUTCDate())} (${WEEKDAYS[d.getUTCDay()]}) ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

export function annotateSourceDates(result){
 if(!result||!Array.isArray(result.items))return result;
 return {
  ...result,
  items:result.items.map(item=>{
   if(!item||typeof item!=='object')return item;
   const firstSourceDate=formatUtcTimestamp(item.firstSourceAt);
   const lastSourceDate=formatUtcTimestamp(item.lastSourceAt);
   const evidence=Array.isArray(item.evidence)?item.evidence.map(ev=>{
    if(!ev||typeof ev!=='object')return ev;
    const observedDate=formatUtcTimestamp(ev.observedAt);
    return observedDate?{...ev,observedDate}:ev;
   }):item.evidence;
   return {
    ...item,
    ...(firstSourceDate?{firstSourceDate}:{}),
    ...(lastSourceDate?{lastSourceDate}:{}),
    ...(Array.isArray(item.evidence)?{evidence}:{}),
   };
  }),
 };
}

// Match stableClaim label normalization without comparing the editable title.
const scopeLabel=value=>value.normalize('NFC').trim().replace(/\s+/gu,' ');
export function assertFreshReplacement(previousCard,nextCardData){
 if(previousCard.kind!==nextCardData.kind||scopeLabel(previousCard.applicability)!==scopeLabel(nextCardData.applicability))return;
 const previous=sourceTimeOf(previousCard.evidence),incoming=sourceTimeOf(nextCardData.evidence);
 if(previous.sourceTime.trust==='direct'&&incoming.sourceTime.trust==='direct'&&incoming.lastSourceAt<previous.lastSourceAt){
  throw new MemoryError('source_time_conflict');
 }
}
