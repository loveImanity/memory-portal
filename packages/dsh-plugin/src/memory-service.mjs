import {MemoryError,check,digest,exact} from './domain.mjs';
import {localEmbedding} from './local-embedding.mjs';
import {createRecall} from './learning/recall.mjs';
import {completedTurnsFromEvents} from './history.mjs';
import {assertLearningGrant,getGrantBindings} from './dsh/authority.mjs';
import {createEvidenceResolver,createScopedHistory} from './learning/evidence.mjs';
import {openLedger} from './learning/ledger.mjs';
import {parseReport} from './learning/operations.mjs';
import {normalizeTarget,recordRemoteBlocked} from './learning/reconcile.mjs';
import {attemptKeyFor,validateCallKey,validateSettle} from './learning/receipts.mjs';
import {createSync} from './learning/sync.mjs';
import {createTasks} from './learning/tasks.mjs';
import {resolveSyncTarget} from './memory-lifecycle.mjs';

function workspaceRevision(ledger, workspaceId) {
  const row = ledger?.db?.prepare?.(`SELECT COALESCE(SUM(c.revision), 0) + COALESCE((SELECT SUM(v.state_version) FROM visibility v WHERE v.workspace_id = ?), 0) AS rev
    FROM cards c WHERE c.workspace_id = ?`)?.get?.(workspaceId, workspaceId);
  return String(row?.rev ?? 0);
}

/** Independent application facade backed strictly by the v4 learning ledger/recall.
 * Configuration and readers are Host dependencies, never deserialized operation input.
 */
export function createMemoryService({config,getHistory=()=>undefined,authority,signal,embedding=localEmbedding,ledger,sync,recall:injectedRecall,resolveTarget}={}){
 check(typeof authority?.assertContext==='function','authority_unavailable');
 const live=authority.runtimeConfig,dataDir=live.dataDir;check(config?.dataDir===dataDir,'config_changed');
 const activeRecall=injectedRecall??(ledger?createRecall({ledger,sync,embedding,history:getHistory,getConfig:()=>live,resolveTarget:resolveTarget??(grant=>resolveSyncTarget(live,grant?.workspaceId,{actorId:grant?.sessionId??null}))}):null);
 check(activeRecall,'legacy_review_disabled');
 const lifetime=new AbortController(),combined=other=>AbortSignal.any([lifetime.signal,signal,other].filter(Boolean));
 let closed=false;const running=new Set();
 function scope(context,operation,domain,review){check(!closed,'disposed');check(live.dataDir===dataDir,'config_changed');const state=authority.assertContext(context,operation,domain,review);combined(state.signal).throwIfAborted();return state;}
 async function readOperation(domain,operation,input,context){
  check(domain==='personal'||domain==='team'||domain==='both','domain_mismatch');
  check(['browse','search','detail','evidence','source'].includes(operation),'invalid_operation');
  if(operation==='source')check(domain==='personal'||domain==='team','domain_mismatch');
  const authDomain=domain==='both'?'personal':domain;
  const state=scope(context,'read',authDomain),active=combined(state.signal);
  const grant={
   owner:state.kind==='owner',
   readOnly:state.readOnly===true,
   workspaceId:state.workspaceId,
   sessionId:state.sessionId,
   signal:active,
   assert(mode){
    const latest=scope(context,'read',authDomain);
    if(mode==='source'){latest.assertOriginal(authDomain);check(latest.workspaceId&&live.originalTool===true,'original_unavailable');}
    if(domain==='both'){try{scope(context,'read','team');}catch(error){if(!['unbound_team','team_credentials_unavailable'].includes(error?.code))throw error;}}
   },
   bind(){},
  };
  if(operation==='browse'){
   check(grant.owner&&domain!=='both','owner_required');
   const result=await activeRecall.browse(grant,input,domain);
   grant.assert('read');
   return {...result,revision:workspaceRevision(ledger,state.workspaceId)};
  }
  const page=await activeRecall.recall(grant,{op:operation,domain,...input});
  const revision=workspaceRevision(ledger,state.workspaceId);
  return {revision,items:page.items,nextCursor:page.nextCursor,incomplete:page.incomplete,truncated:page.nextCursor!==null||page.incomplete===true,...(page.output!==undefined?{output:page.output}:{})};
 }
 function track(operation){const promise=Promise.resolve().then(operation);running.add(promise);promise.then(()=>running.delete(promise),()=>running.delete(promise));return promise;}
 return Object.freeze({
  read:(...args)=>track(()=>readOperation(...args)),
  manage:()=>Promise.reject(new MemoryError('legacy_review_disabled')),
  distill:()=>Promise.reject(new MemoryError('legacy_review_disabled')),
  recall:(...args)=>track(()=>activeRecall.recall(...args)),
  checkVisible:(...args)=>track(()=>activeRecall.checkVisible(...args)),
  history:Object.freeze({getReader:getHistory}),
  async close(){if(closed)return;closed=true;lifetime.abort();await Promise.allSettled([...running]);}
 });
}

function actorForGrant(state){
 if(state.purpose==='foreground')return {actorType:'agent',actorId:`agent:${state.sessionId}`,recordedBy:`agent:${state.sessionId}`};
 if(state.purpose==='auto')return {actorType:'review_agent',actorId:`review:${state.sessionId}`,recordedBy:`review:${state.sessionId}`};
 if(state.purpose==='manual')return {actorType:'review_agent',actorId:`review:${state.sessionId}`,recordedBy:'owner'};
 if(state.purpose==='owner')return {actorType:'owner',actorId:'owner',recordedBy:'owner'};
 throw new MemoryError('forbidden');
}

function checkKeyMatchesGrant(key,state){
 if(state.purpose==='foreground'){
  check(key.kind==='foreground'&&key.sessionId===state.sessionId&&key.startSeq===state.startSeq,'scope_changed');
  return;
 }
 if(state.purpose==='auto'||state.purpose==='manual'){
  check(key.kind==='review','forbidden');
  return;
 }
 if(state.purpose==='owner'){
  check(key.kind==='owner','forbidden');
  return;
 }
 throw new MemoryError('forbidden');
}

function sanitizeConfigSnapshot(raw){
 if(!raw||typeof raw!=='object')return {};
 const {teamCredentials:_creds,...safe}=raw;
 return Object.freeze(structuredClone(safe));
}

function normalizeClock(clock){
 if(clock&&typeof clock.now==='function'){
  return Object.freeze({
   now:()=>clock.now(),
   setTimeout:typeof clock.setTimeout==='function'?clock.setTimeout.bind(clock):globalThis.setTimeout.bind(globalThis),
   clearTimeout:typeof clock.clearTimeout==='function'?clock.clearTimeout.bind(clock):globalThis.clearTimeout.bind(globalThis),
  });
 }
 const read=typeof clock==='function'?clock:Date.now;
 return Object.freeze({
  now:()=>read(),
  setTimeout:globalThis.setTimeout.bind(globalThis),
  clearTimeout:globalThis.clearTimeout.bind(globalThis),
 });
}

function buildTargetResolver({getConfig,resolveTarget,team}){
 return grant=>{
  const live=getConfig?.()??{};
  // Already-committed shareable sync must NOT be blocked by activeLearning.enabled=false.
  if(live.enabled===false)return null;
  if(live.excludedWorkspaces?.includes(grant?.workspaceId))return null;
  if(typeof resolveTarget==='function')return resolveTarget(grant);
  if(typeof team==='function')return team(grant);
  return resolveSyncTarget(live,grant?.workspaceId,{actorId:grant?.sessionId??null});
 };
}

/**
 * Assemble the L1 §1/§3/§5 LearningPorts facade without exposing SQLite DB handles,
 * HTTP TeamClient instances, owner tokens, or the Host authority issuer.
 */
export function createLearningPorts(deps={}){
 const {ctx,getConfig=()=>({}),authority,history,models,embedding=localEmbedding,signal}=deps;
 check(typeof authority?.authorize==='function','authority_unavailable');
 const clock=normalizeClock(deps.clock);
 const liveConfig=()=>getConfig()??{};
 const targetResolver=buildTargetResolver({getConfig:liveConfig,resolveTarget:deps.resolveTarget,team:deps.team});
 const ledger=deps.ledger??openLedger({dir:deps.dataDir??liveConfig().dataDir,clock:clock.now,embedding});
 const sync=deps.sync??createSync({clock,resolveTarget:targetResolver,ledger,signal});
 const rawHistory=history;
 const scopedHistory=createScopedHistory({reader:rawHistory,getConfig:liveConfig,ledger});
 const recallApi=deps.recall??createRecall({ledger,sync,embedding,history:rawHistory,getConfig:liveConfig,resolveTarget:targetResolver});
 const evidenceApi=createEvidenceResolver({reader:rawHistory,ctx,ledger,recall:recallApi.recall,checkVisible:recallApi.checkVisible});
 const tasksApi=createTasks({ledger,clock:clock.now,getConfig:liveConfig,history:rawHistory,ctx});
 const inFlightCommits=new Map();

 function awaitWithSignal(promise,sig){
  if(!sig)return promise.catch(()=>{});
  if(sig.aborted)return Promise.reject(new MemoryError('request_aborted'));
  return new Promise((resolve,reject)=>{
   const onAbort=()=>reject(new MemoryError('request_aborted'));
   sig.addEventListener('abort',onAbort,{once:true});
   promise.then(
    ()=>{sig.removeEventListener('abort',onAbort);resolve();},
    ()=>{sig.removeEventListener('abort',onAbort);resolve();},
   );
  });
 }

 function collectReplayVisibilityRefs(replayed,parsed,bindings){
  const seen=new Set();
  const refs=[];
  const addRef=(domain,cardId)=>{
   if(typeof cardId!=='string'||!cardId)return;
   const normalizedDomain=domain==='team'?'team':'personal';
   const key=`${normalizedDomain}:${cardId}`;
   if(seen.has(key))return;
   seen.add(key);
   refs.push({domain:normalizedDomain,cardId});
  };
  for(const item of replayed?.items??[]){
   addRef(item.local==='not_applicable'?'team':'personal',item.cardId);
   if(item.action==='link'&&item.entityId){
    const rel=ledger.db.prepare('SELECT from_id, from_domain, to_id, to_domain FROM relations WHERE relation_id = ?').get(item.entityId);
    if(rel){
     addRef(rel.from_domain,rel.from_id);
     addRef(rel.to_domain,rel.to_id);
    }
   }
  }
  const addParsedRef=ref=>{
   if(typeof ref==='string'){
    const bound=bindings.get(ref);
    if(bound?.type==='card')addRef(bound.domain,bound.cardId);
   }else if(ref&&typeof ref==='object'){
    addRef(ref.domain,ref.cardId);
   }
  };
  for(const op of parsed?.operations??[]){
   if(op.action==='observe'||op.action==='feedback')addParsedRef(op.target);
   else if(op.action==='link'){addParsedRef(op.from);addParsedRef(op.to);}
   for(const ev of op.evidence??[]){
    if(ev&&typeof ev==='object'&&ev.kind==='known'&&typeof ev.ref==='string'){
     const bound=bindings.get(ev.ref);
     if(bound?.type==='card')addRef(bound.domain,bound.cardId);
     else if(ledger.card(ev.ref,{includeBlocked:true}))addRef('personal',ev.ref);
     else if(ledger.getVisibility(ev.ref))addRef('team',ev.ref);
    }
   }
  }
  return refs;
 }

 async function replayExistingReceipt(existingReceipt,requestHash,parsed,bindings,g){
  check(existingReceipt.request_hash===requestHash,'idempotency_conflict');
  const replayed={...JSON.parse(existingReceipt.receipt_json),replayed:true};
  const visRefs=collectReplayVisibilityRefs(replayed,parsed,bindings);
  if(visRefs.length>0){
   await recallApi.checkVisible(g,visRefs);
  }
  g.assert('write');
  return sync.afterCommit(replayed,g);
 }

 function getOpenTurnStartSeq(sessionId){
  const session=ctx?.sessions?.get?.(sessionId);
  return session?ctx?.agents?.turnBoundaryOf?.(session)?.openTurnStartSeq:undefined;
 }

 function validateCardBinding(scope,source){
  const local=ledger.card(source.cardId,{includeBlocked:true});
  if(local){
   check(local.workspaceId===scope.workspaceId,'forbidden');
   check(local.visibility?.state!=='blocked','blocked');
   if(source.domain==='team')check(local.shareScope==='shareable','forbidden');
   return;
  }
  const vis=ledger.getVisibility(source.cardId);
  if(vis){
   check(vis.workspaceId===scope.workspaceId,'forbidden');
   check(vis.state!=='blocked','blocked');
  }
 }

 function assertCompletedTurns(workspaceId,sessionId,turns){
  if(typeof rawHistory?.assertCompletedTurns!=='function')return;
  rawHistory.assertCompletedTurns(workspaceId,sessionId,turns);
 }

 function authorize(input){
  return authority.authorize(input,{validateCardBinding,getOpenTurnStartSeq,assertCompletedTurns});
 }

 async function resolveEvidence(g,refs,options){
  assertLearningGrant(g);
  return evidenceApi.resolveEvidence(g,refs,options);
 }

 async function recall(g,q){
  assertLearningGrant(g);
  return recallApi.recall(g,q);
 }

 async function checkVisible(g,refs){
  assertLearningGrant(g);
  return recallApi.checkVisible(g,refs);
 }

 async function listTurnWrites(g,turns){
  const state=assertLearningGrant(g);
  g.assert('read');
  check(typeof state.sessionId==='string'&&state.sessionId.length>0,'invalid_scope');
  const initial=ledger.listTurnWrites(g.workspaceId,state.sessionId,turns);
  const remoteCheckIds=new Set();
  for(const attempt of initial){
   for(const item of attempt.items??[]){
    const local=ledger.card(item.cardId,{includeBlocked:true,workspaceId:g.workspaceId});
    if(local?.shareScope==='shareable')remoteCheckIds.add(item.cardId);
    else if(!local&&item.shareScope==='shareable')remoteCheckIds.add(item.cardId);
    if(item.action==='link'&&item.entityId){
     const rel=ledger.db.prepare('SELECT from_id, from_domain, to_id, to_domain FROM relations WHERE relation_id = ?').get(item.entityId);
     if(rel){
      for(const [id,dom] of [[rel.from_id,rel.from_domain],[rel.to_id,rel.to_domain]]){
       const peerLocal=ledger.card(id,{includeBlocked:true,workspaceId:g.workspaceId});
       if(peerLocal){if(peerLocal.shareScope==='shareable')remoteCheckIds.add(id);}
       else if(dom==='team')remoteCheckIds.add(id);
      }
     }
    }
   }
   for(const cardView of attempt.cards??[]){
    for(const relView of cardView.relations??[]){
     const rel=ledger.db.prepare('SELECT from_id, from_domain, to_id, to_domain FROM relations WHERE relation_id = ?').get(relView.relationId);
     if(rel){
      for(const [id,dom] of [[rel.from_id,rel.from_domain],[rel.to_id,rel.to_domain]]){
       const peerLocal=ledger.card(id,{includeBlocked:true,workspaceId:g.workspaceId});
       if(peerLocal){if(peerLocal.shareScope==='shareable')remoteCheckIds.add(id);}
       else if(dom==='team')remoteCheckIds.add(id);
      }
     }
    }
   }
  }
  if(remoteCheckIds.size>0){
   const target=normalizeTarget(await Promise.resolve().then(()=>targetResolver(g)).catch(()=>null));
   g.assert('read');
   if(target){
    const ids=[...remoteCheckIds];
    for(let i=0;i<ids.length;i+=100){
     let res;
     try{res=await target.client.status(ids.slice(i,i+100),g.signal);}
     catch(error){
      if(g.signal?.aborted)throw new MemoryError('request_aborted');
      if(error?.code==='blocked')break;
      break;
     }
     g.assert('read');
     for(const row of res?.items??[]){
      if(row?.cardId&&row.state==='blocked'){
       recordRemoteBlocked(ledger,row.cardId,g.workspaceId,row);
      }
     }
    }
   }
  }
  // Always re-project directly from SQLite after remote status discovery so every
  // CardView is a full visible snapshot and blocked cards/relations/items are omitted.
  return ledger.listTurnWrites(g.workspaceId,state.sessionId,turns);
 }

 function noteAttempt(g,key,action){
  const state=assertLearningGrant(g);
  g.assert('write');
  const cleanKey=validateCallKey(key);
  checkKeyMatchesGrant(cleanKey,state);
  const actor=actorForGrant(state);
  ledger.noteAttempt({workspaceId:state.workspaceId,actorType:actor.actorType,actorId:actor.actorId,key:cleanKey,action});
 }

 function failAttempt(g,key,code){
  const state=assertLearningGrant(g);
  check(state.purpose!=='read','forbidden');
  const cleanKey=validateCallKey(key);
  checkKeyMatchesGrant(cleanKey,state);
  const actor=actorForGrant(state);
  ledger.failAttempt({workspaceId:state.workspaceId,actorType:actor.actorType,actorId:actor.actorId,key:cleanKey,code});
 }

 function resolveCardRef(ref,bindings,aliasSet,remoteRefs,checkRefs){
  if(typeof ref==='string'){
   if(aliasSet.has(ref))return ref;
   const bound=bindings.get(ref);
   if(bound?.type==='card'){
    const resolved={domain:bound.domain,cardId:bound.cardId};
    checkRefs.push(resolved);
    if(bound.domain==='team'&&!ledger.card(bound.cardId,{includeBlocked:true})){
     remoteRefs[bound.cardId]={domain:'team',shareScope:'shareable'};
    }
    return resolved;
   }
   checkRefs.push(ref);
   return ref;
  }
  checkRefs.push({domain:ref.domain,cardId:ref.cardId});
  if(ref.domain==='team'&&!ledger.card(ref.cardId,{includeBlocked:true})){
   remoteRefs[ref.cardId]={domain:'team',shareScope:'shareable'};
  }
  return ref;
 }

 async function commitLearning(g,req){
  const state=assertLearningGrant(g);
  g.assert('write');
  check(req&&typeof req==='object'&&!Array.isArray(req),'invalid_shape');
  exact(req,['key','report','settle']);
  const key=validateCallKey(req.key);
  checkKeyMatchesGrant(key,state);
  const actor=actorForGrant(state);
  const settle=validateSettle(req.settle);
  if(state.purpose==='foreground'||state.purpose==='owner'){
   check(settle===null,'invalid_shape');
  }else if(state.purpose==='auto'||state.purpose==='manual'){
   check(settle!==null,'stale_fence');
   check(settle.taskId===key.taskId,'stale_fence');
  }

  const attemptKey=attemptKeyFor({workspaceId:state.workspaceId,actorType:actor.actorType,actorId:actor.actorId,key});
  while(inFlightCommits.has(attemptKey)){
   await awaitWithSignal(inFlightCommits.get(attemptKey),g.signal);
   g.assert('write');
  }

  let releaseInFlight;
  const gate=new Promise(resolve=>{releaseInFlight=resolve;});
  inFlightCommits.set(attemptKey,gate);
  try{
   return await commitLearningSerialized(g,state,req,key,actor,settle,attemptKey);
  }finally{
   if(inFlightCommits.get(attemptKey)===gate)inFlightCommits.delete(attemptKey);
   releaseInFlight();
  }
 }

 async function commitLearningSerialized(g,state,req,key,actor,settle,attemptKey){
  g.assert('write');
  const existingReceipt=ledger.db.prepare('SELECT payload_hash, request_hash, receipt_json FROM receipts WHERE attempt_key = ?').get(attemptKey);

  let taskSelection=state.selection??null;
  if(settle){
   const taskRow=ledger.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(settle.taskId);
   check(
    taskRow&&
    taskRow.workspace_id===state.workspaceId&&
    (state.sessionId===undefined||taskRow.session_id===state.sessionId)&&
    taskRow.fence===settle.fence,
    'stale_fence',
   );
   if(!existingReceipt){
    check(taskRow.state==='running'&&clock.now()<taskRow.deadline_at,'stale_fence');
   }
   taskSelection=JSON.parse(taskRow.selection_json);
  }

  const bindings=getGrantBindings(g);
  const knownCardRefs=[...bindings.entries()].filter(([,v])=>v.type==='card').map(([k])=>k);
  const parsed=parseReport(req.report,{knownRefs:existingReceipt?[]:knownCardRefs,allowOwnerEvidence:state.purpose==='owner'});
  const requestHash=digest({v:1,actor,key,report:parsed,settle});

  // Receipt-first check: verify normalized request hash BEFORE mutable card revisions,
  // mutable open-turn selectors, or turn-completion probes, while enforcing live
  // write authorization and card-blocking visibility on replay.
  if(existingReceipt&&existingReceipt.request_hash!==null){
   return replayExistingReceipt(existingReceipt,requestHash,parsed,bindings,g);
  }

  // Verify selected review turns actually completed with turn/end(completed) before accepting new writes.
  if(settle&&!existingReceipt&&typeof rawHistory?.readRawEvents==='function'){
   const maxThrough=Math.max(...taskSelection.turns.map(t=>t.throughSeq));
   const raw=await rawHistory.readRawEvents(state.workspaceId,taskSelection.sessionId,{startSeq:0,throughSeq:maxThrough,allowOpen:false,signal:g.signal});
   g.assert('write');
   const done=completedTurnsFromEvents(raw.events);
   for(const t of taskSelection.turns){
    const hit=done.get(t.turn);
    check(hit&&hit.startSeq===t.startSeq&&hit.throughSeq===t.throughSeq,'scope_changed');
   }
  }

  const aliasSet=new Set();
  const remoteRefs={};
  const checkRefs=[];
  const normalizedOps=[];
  const opEvidence={};
  const batchTargetEvidence=new Map();
  const linkEvidence={};
  let turnAnchorCache=null;

  function recordBatchEvidence(key,evList){
   if(typeof key!=='string'||!key)return;
   let list=batchTargetEvidence.get(key);
   if(!list){list=[];batchTargetEvidence.set(key,list);}
   const seen=new Set(list.map(ev=>ev.evidenceId));
   for(const ev of evList){
    if(!seen.has(ev.evidenceId)){seen.add(ev.evidenceId);list.push(ev);}
   }
  }
  function collectInheritedLinkEvidence(rawRef,resolvedRef){
   const out=[];
   const seen=new Set();
   for(const candidate of [rawRef,resolvedRef]){
    const k=typeof candidate==='string'?candidate:candidate?.cardId;
    if(!k)continue;
    for(const ev of batchTargetEvidence.get(k)??[]){
     if(!seen.has(ev.evidenceId)){seen.add(ev.evidenceId);out.push(ev);}
    }
   }
   return out;
  }

  for(let i=0;i<parsed.operations.length;i++){
   const op=parsed.operations[i];
   try{
    if(op.action==='add'){
     const evList=await evidenceApi.resolveEvidence(g,op.evidence);
     g.assert('write');
     evidenceApi.validateOperationSemantics(op,evList,state,taskSelection);
     if(op.as!==undefined){aliasSet.add(op.as);recordBatchEvidence(op.as,evList);}
     opEvidence[i]=evList;
     normalizedOps.push({...op,evidence:evList.map(ev=>ev.evidenceId)});
    }else if(op.action==='observe'){
     const target=resolveCardRef(op.target,bindings,aliasSet,remoteRefs,checkRefs);
     const evList=await evidenceApi.resolveEvidence(g,op.evidence);
     g.assert('write');
     evidenceApi.validateOperationSemantics(op,evList,state,taskSelection);
     if(typeof op.target==='string')recordBatchEvidence(op.target,evList);
     recordBatchEvidence(typeof target==='string'?target:target.cardId,evList);
     opEvidence[i]=evList;
     normalizedOps.push({...op,target,evidence:evList.map(ev=>ev.evidenceId)});
    }else if(op.action==='feedback'){
     const target=resolveCardRef(op.target,bindings,aliasSet,remoteRefs,checkRefs);
     const evList=await evidenceApi.resolveEvidence(g,op.evidence,state.purpose==='owner'?{
      ownerRequestId:key.kind==='owner'?key.requestId:null,
      ownerTargetId:typeof target==='string'?target:target.cardId,
      now:clock.now(),
     }:undefined);
     g.assert('write');
     evidenceApi.validateOperationSemantics(op,evList,state,taskSelection);
     if(typeof op.target==='string')recordBatchEvidence(op.target,evList);
     recordBatchEvidence(typeof target==='string'?target:target.cardId,evList);
     opEvidence[i]=evList;
     normalizedOps.push({...op,target,evidence:evList.map(ev=>ev.evidenceId)});
    }else{
     const from=resolveCardRef(op.from,bindings,aliasSet,remoteRefs,checkRefs);
     const to=resolveCardRef(op.to,bindings,aliasSet,remoteRefs,checkRefs);
     const inherited=[];
     const seenIds=new Set();
     for(const ev of [...collectInheritedLinkEvidence(op.from,from),...collectInheritedLinkEvidence(op.to,to)]){
      if(!seenIds.has(ev.evidenceId)){seenIds.add(ev.evidenceId);inherited.push(ev);}
     }
     const hasAnchor=state.purpose==='owner'||inherited.some(ev=>evidenceApi.isTurnAnchor(ev,state,taskSelection));
     if(!hasAnchor){
      if(turnAnchorCache===null)turnAnchorCache=await evidenceApi.resolveTurnAnchor(g,state,taskSelection);
      g.assert('write');
      if(!seenIds.has(turnAnchorCache.evidenceId))inherited.push(turnAnchorCache);
     }
     if(inherited.length>0)linkEvidence[i]=inherited;
     normalizedOps.push({...op,from,to});
    }
   }catch(error){
    if(error&&typeof error==='object'&&!error.submitDetail){
     error.submitDetail={opIndex:i,action:op.action};
    }
    throw error;
   }
  }

  // Filter out local cards from remoteRefs before visibility checks & commit.
  for(const cardId of Object.keys(remoteRefs)){
   if(ledger.card(cardId,{includeBlocked:true}))delete remoteRefs[cardId];
  }
  if(checkRefs.length>0&&!existingReceipt){
   await recallApi.checkVisible(g,checkRefs);
  }
  g.assert('write');

  const batch={
   workspaceId:state.workspaceId,
   actorType:actor.actorType,
   actorId:actor.actorId,
   recordedBy:actor.recordedBy,
   key,
   report:{operations:normalizedOps,summary:parsed.summary},
   opEvidence,
   ...(Object.keys(linkEvidence).length>0?{linkEvidence}:{}),
   ...(Object.keys(remoteRefs).length>0?{remoteRefs}:{}),
   ...(settle?{settle}:{}),
  };

  const prepared=existingReceipt?new Map():await ledger.prepare(batch,g.signal);
  // Final synchronous re-authorization, cross-instance receipt recheck, and owner CAS immediately before SQLite BEGIN IMMEDIATE commit.
  g.assert('write');
  const latestReceipt=ledger.db.prepare('SELECT payload_hash, request_hash, receipt_json FROM receipts WHERE attempt_key = ?').get(attemptKey);
  if(latestReceipt&&latestReceipt.request_hash!==null){
   return replayExistingReceipt(latestReceipt,requestHash,parsed,bindings,g);
  }
  if(!latestReceipt&&state.purpose==='owner'&&state.expectedRevision!==undefined){
   check(workspaceRevision(ledger,state.workspaceId)===state.expectedRevision,'revision_conflict');
  }
  let committed;
  try{
   committed=ledger.commit(batch,{
    prepared,
    requestHash,
    ...(state.sessionId!==undefined?{sessionId:state.sessionId}:{}),
   });
  }catch(error){
   if(error?.submitDetail&&Number.isInteger(error.submitDetail.opIndex)&&typeof error.submitDetail.field==='string'){
    const origOp=parsed.operations[error.submitDetail.opIndex];
    if(origOp&&origOp[error.submitDetail.field]!==undefined){
     error.submitDetail={...error.submitDetail,ref:origOp[error.submitDetail.field]};
    }
   }
   throw error;
  }
  if(committed.replayed){
   const visRefs=collectReplayVisibilityRefs(committed,parsed,bindings);
   if(visRefs.length>0)await recallApi.checkVisible(g,visRefs);
   g.assert('write');
  }
  return sync.afterCommit(committed,g);
 }

 return Object.freeze({
  authorize,
  resolveEvidence,
  recall,
  checkVisible,
  listTurnWrites,
  noteAttempt,
  failAttempt,
  commitLearning,
  tasks:tasksApi,
  getConfig:()=>sanitizeConfigSnapshot(liveConfig()),
  clock,
  signal,
  models,
  history:scopedHistory,
 });
}
