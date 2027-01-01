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

// Match stableClaim label normalization without comparing the editable title.
const scopeLabel=value=>value.normalize('NFC').trim().replace(/\s+/gu,' ');
export function assertFreshReplacement(previousCard,nextCardData){
 if(previousCard.kind!==nextCardData.kind||scopeLabel(previousCard.applicability)!==scopeLabel(nextCardData.applicability))return;
 const previous=sourceTimeOf(previousCard.evidence),incoming=sourceTimeOf(nextCardData.evidence);
 if(previous.sourceTime.trust==='direct'&&incoming.sourceTime.trust==='direct'&&incoming.lastSourceAt<previous.lastSourceAt){
  throw new MemoryError('source_time_conflict');
 }
}
