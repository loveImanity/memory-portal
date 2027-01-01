import {check,object,id} from '../domain.mjs';
import {listConfiguredWorkspaces} from '../workspace-config.mjs';
import {isWorkspaceId} from '../workspace-identity.mjs';
import {TeamResponseError} from '../team-client.mjs';

export const shape=(value,allowed,required=[])=>check(object(value)&&Object.keys(value).every(key=>allowed.includes(key))&&required.every(key=>Object.hasOwn(value,key)),'invalid_request');
export const publicDomain=domain=>check(domain==='personal'||domain==='team','domain_mismatch');
const bounded=(v,max)=>typeof v==='string'&&v.length>0&&v.length<=max&&!/[\x00-\x1f\x7f]/u.test(v);
export function validateReadInput(operation,input,{original=false}={}){
 check(['search','detail','evidence',...(original?['source']:[])].includes(operation),'invalid_operation');
 if(operation==='search'){
  shape(input,['query','limit','cursor','view'],['query']);check(typeof input.query==='string'&&input.query.length<=512,'invalid_query');
  check(input.limit===undefined||(Number.isSafeInteger(input.limit)&&input.limit>=1&&input.limit<=10),'invalid_limit');
  check(input.cursor===undefined||(typeof input.cursor==='string'&&input.cursor.length>0&&input.cursor.length<=4096&&!/[\x00-\x1f\x7f]/u.test(input.cursor)),'invalid_cursor');
  check(input.view===undefined||input.view==='full'||input.view==='summary','invalid_shape');
 }else{
  shape(input,operation==='source'?['cardId','revision','sourceRef','cursor']:['cardId','revision','cursor','view'],['cardId']);id(input.cardId);
  check(input.revision===undefined||(Number.isSafeInteger(input.revision)&&input.revision>0),'invalid_revision');
  if(operation==='source')check(Number.isSafeInteger(input.revision)&&input.revision>0&&typeof input.sourceRef==='string'&&/^[A-Za-z0-9_-]{43}$/u.test(input.sourceRef)&&(input.cursor===undefined||(typeof input.cursor==='string'&&/^[A-Za-z0-9_.-]{1,70}$/u.test(input.cursor))),'original_unavailable');
  else{
   check(input.cursor===undefined||(typeof input.cursor==='string'&&input.cursor.length>0&&input.cursor.length<=4096&&!/[\x00-\x1f\x7f]/u.test(input.cursor)),'invalid_cursor');
   check(input.view===undefined||input.view==='full'||input.view==='summary','invalid_shape');
  }
 }
}
const SAFE=new Set(['forbidden','owner_required','agent_required','request_aborted','invalid_request','invalid_operation','invalid_query','invalid_limit','invalid_revision','invalid_id','invalid_ref','invalid_cursor','invalid_shape','invalid_share_scope','invalid_scope','stale_fence','already_claimed','scope_changed','timeout','budget_exhausted','model_output_incomplete','unsupported_tools','too_large','ambiguous_source','invalid_source','remote_unavailable','model_unavailable','model_changed','invalid_max_tokens','idempotency_conflict','not_found','blocked','feature_unavailable','domain_mismatch','confirmation_required','revision_conflict','stale_revision','workspace_unavailable','workspace_excluded','unbound_team','write_disabled','disabled','runtime_unavailable','disposed','config_changed','workspace_changed','context_revoked','binding_changed','principal_changed','unauthorized','team_credentials_unavailable','transport_unknown','invalid_response','response_too_large','private_evidence','secret_evidence','original_unavailable','semantic_unavailable','invalid_card','invalid_kind','invalid_evidence','invalid_text','invalid_pitfall','journal_unavailable','history_unavailable','history_workspace_unavailable','history_session_unavailable','history_session_changed','history_turn_not_found','history_turn_not_completed','history_turn_omitted','history_turn_secret','history_turn_too_large','history_preview_stale','legacy_review_disabled']);
export const safeFailure=(error,signal)=>{const code=signal?.aborted?'request_aborted':SAFE.has(error?.code)?error.code:'memory_unavailable';return {ok:false,error:{code,message:code,details:{}}};};
const ok=value=>({ok:true,value});
const unavailable=()=>({ok:false,error:{code:'feature_unavailable',message:'feature_unavailable',details:{}}});
/** Owner-only forwarding wrapper for /memory-portal-history with live policy and post-await rechecks. */
export function createHistoryHandler({getRuntime,getConfig=()=>({}),signal:lifetime}={}){
 return async (endpoint,payload,requestSignal,peer)=>{
  if(peer?.principal?.kind!=='owner')return ownerFailure();
  const combined=AbortSignal.any([lifetime,requestSignal,peer.signal].filter(Boolean));
  let callSignal=combined;
  try{
   check(peer?.principal?.kind==='owner','forbidden');
   combined.throwIfAborted();
   check(getConfig().historyEnabled!==false,'history_unavailable');
   const runtime=getRuntime?.();
   if(!runtime?.reviewHandle||typeof runtime.reviewHandle.history!=='function')return unavailable();
   callSignal=AbortSignal.any([combined,runtime.historySignal?.()].filter(Boolean));
   callSignal.throwIfAborted();
   const result=await runtime.reviewHandle.history(endpoint,payload,callSignal,peer);
   if(peer?.principal?.kind!=='owner')return ownerFailure();
   callSignal.throwIfAborted();
   check(runtime===getRuntime?.(),'runtime_unavailable');
   return result;
  }catch(error){
   if(!callSignal.aborted&&peer?.principal?.kind!=='owner')return ownerFailure();
   return safeFailure(error,callSignal);
  }
 };
}
// Trusted Portal-owned response details. Do not copy any downstream details.
export const ownerFailure=()=>({ok:false,error:{code:'forbidden',message:'forbidden',details:{accessLoss:'owner'}}});
const localScopeLoss=new Set(['context_revoked','workspace_changed','workspace_unavailable','workspace_excluded','binding_changed','principal_changed','config_changed']);
const localTeamLoss=new Set(['unbound_team','team_credentials_unavailable','unauthorized']);

/** Owner-only UI transport; never accepts an Agent, actor, path, or issued context from JSON. */
export function createMemoryHandler({getRuntime,workspaceRegistry,getConfig=()=>({}),activation=()=>({state:'waiting-dependencies'}),signal:lifetime}={}){
 return async (endpoint,payload,requestSignal,peer)=>{
  if(peer?.principal?.kind!=='owner')return ownerFailure();
  const signal=AbortSignal.any([lifetime,requestSignal,peer.signal].filter(Boolean));
  let active=signal;
  const owner=()=>{check(peer.principal?.kind==='owner','forbidden');signal.throwIfAborted();};
  try{
   owner();
   const workspaces=()=>listConfiguredWorkspaces(workspaceRegistry);
   if(endpoint==='catalog'){
    shape(payload,[]);const value={activation:activation(),workspaces:workspaces(),domains:['personal','team'],writeEnabled:getConfig().writeEnabled!==false,confirmWrites:getConfig().confirmWrites===true};owner();return ok(value);
   }
   if(endpoint==='review-status'){
    shape(payload,['workspaceId','sessionId','state','before','cursor','limit']);
    if(payload.workspaceId!==undefined)check(isWorkspaceId(payload.workspaceId),'invalid_request');
    if(payload.sessionId!==undefined)check(bounded(payload.sessionId,128),'invalid_request');
    if(payload.state!==undefined)check(['running','succeeded','failed','interrupted'].includes(payload.state),'invalid_request');
    if(payload.before!==undefined)check(Number.isSafeInteger(payload.before)&&payload.before>=0,'invalid_request');
    if(payload.cursor!==undefined)check(bounded(payload.cursor,4096),'invalid_request');
    if(payload.limit!==undefined)check(Number.isSafeInteger(payload.limit)&&payload.limit>=1&&payload.limit<=200,'invalid_request');
    const runtime=getRuntime?.();
    if(!runtime?.reviewHandle||typeof runtime.reviewHandle.status!=='function')return unavailable();
    active=AbortSignal.any([signal,runtime.signal].filter(Boolean));
    const result=await runtime.reviewHandle.status(payload,active,peer);
    owner();runtime?.signal?.throwIfAborted();check(runtime===getRuntime(),'runtime_unavailable');
    return result;
   }
   const managing=endpoint==='manage';check(managing||endpoint==='read','invalid_request');
   shape(payload,managing?['domain','workspaceId','command','confirmed','expectedRevision']:['domain','workspaceId','operation','input'],managing?['domain','command']:['domain','operation','input']);
   publicDomain(payload.domain);if(payload.workspaceId!==undefined)check(bounded(payload.workspaceId,128),'invalid_request');
   if(managing){
    check(payload.confirmed===true,'confirmation_required');
    check(bounded(payload.expectedRevision,512),'invalid_request');
    check(object(payload.command)&&JSON.stringify(payload.command).length<=100000,'invalid_request');
    // Owner manage accepts ONLY feedback or visibility; legacy learn/correct/observe paths are retired.
    check(payload.command.action==='feedback'||payload.command.action==='visibility','invalid_operation');
   }else if(payload.operation==='browse'){
    shape(payload.input,['query','page','limit','filter'],['query','page','limit','filter']);
   }else validateReadInput(payload.operation,payload.input);
   const runtime=getRuntime?.();check(runtime?.service&&runtime.authority,'runtime_unavailable');
   let row;
   if(payload.workspaceId!==undefined){row=workspaces().find(item=>item.storageId===payload.workspaceId);check(row,'workspace_unavailable');}
   let result;
   if(managing){
    check(typeof runtime.manageOwner==='function','feature_unavailable');
    result=await runtime.manageOwner({domain:payload.domain,workspaceId:row?.storageId,command:payload.command,confirmed:true,expectedRevision:payload.expectedRevision,peer,signal});
   }else{
    let context=runtime.authority.forOwner(peer);
    context=context.atWorkspace(row?.storageId,{confirmed:payload.confirmed,expectedRevision:payload.expectedRevision,signal});
    result=await runtime.service.read(payload.domain,payload.operation,payload.input,context);
   }
   owner();check(runtime===getRuntime(),'runtime_unavailable');
   if(!managing&&payload.operation==='browse')return ok({revision:result.revision,value:result.items,total:result.total,matched:result.matched,page:result.page,hasNext:result.hasNext,incomplete:result.incomplete});
   return ok(managing?result:{revision:result.revision,value:payload.operation==='search'?result.items:(result.items[0]??null),truncated:result.truncated,...(result.incomplete===true?{incomplete:true}:{}),...(result.nextCursor!==undefined?{nextCursor:result.nextCursor}:{})});
  }catch(error){
   if(!signal.aborted&&peer.principal?.kind!=='owner')return ownerFailure();
   const failure=safeFailure(error,active);
   if(active.aborted)return failure;
   if(error instanceof TeamResponseError){
    // A team HTTP refusal can invalidate team projections, never local owner or workspace access.
    if(payload?.domain==='team'&&(error.status===401||error.status===403))failure.error.details.accessLoss='team';
   }else if(localScopeLoss.has(error?.code))failure.error.details.accessLoss='scope';
   else if(payload?.domain==='team'&&localTeamLoss.has(error?.code))failure.error.details.accessLoss='team';
   return failure;
  }
 };
}
