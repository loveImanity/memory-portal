import {canonical,check,digest,exact,MemoryError,noSecrets,object} from '../domain.mjs';
import {workspaceById,workspaceForSession} from '../workspace-identity.mjs';
import {workspaceSettings} from '../workspace-config.mjs';
import {teamBindingFor} from '../memory-lifecycle.mjs';

const domainOf=value=>value==='personal-memory-v2'?'personal':value==='team-memory-v2'?'team':value;
const combine=(...signals)=>AbortSignal.any(signals.filter(Boolean));
const policyKeys=['enabled','dataDir','teamEndpoint','username','workspaces','extractionModel','historyEnabled','originalTool','semanticRetrieval','review','reviewEpochs','writeEnabled','confirmWrites','excludedWorkspaces'];
const learningGrants=new WeakMap();
const MAX_GRANT_REF_LENGTH=128;

function validGrantId(value,code='invalid_ref'){
 check(typeof value==='string'&&value.length>0&&value.length<=MAX_GRANT_REF_LENGTH&&value.isWellFormed()&&!/[\s\u0000-\u001f\u007f]/u.test(value),code);
 noSecrets(value);
 return value;
}

/** Verify a Grant originated from createAuthority().authorize(); forged/copied objects throw forbidden. */
export function assertLearningGrant(grant){
 const state=grant&&typeof grant==='object'?learningGrants.get(grant):undefined;
 check(state,'forbidden');
 return state;
}

/** Host-internal lookup of monotonic ref bindings recorded via Grant.bind(). */
export function getGrantBindings(grant){
 return assertLearningGrant(grant).bindings;
}

/** Host-internal metadata side-table for events bound through history.readEvents / resolveEvidence. */
export function setGrantEventMeta(grant,ref,meta){
 const state=assertLearningGrant(grant);
 validGrantId(ref,'invalid_ref');
 state.eventMeta.set(ref,meta);
}

export function getGrantEventMeta(grant,ref){
 return assertLearningGrant(grant).eventMeta.get(ref)??null;
}

/** Host-only issuer. Never expose this object, Agent, PeerScope, or its methods to DTO dispatch.
 * Identity is held in a per-instance WeakMap; copying even a genuine context removes its grant.
 * getConfig returns live Host configuration (volatile fields already unwrapped), not user input.
 */
export function createAuthority({getConfig,workspaceRegistry,signal}={}) {
 check(typeof getConfig==='function','authority_unavailable');
 const issued=new WeakMap();
 const current=()=>{signal?.throwIfAborted();const config=getConfig();check(config&&typeof config==='object','authority_unavailable');return config;};
 const fingerprint=()=>{const config=current();return digest(Object.fromEntries(policyKeys.map(key=>[key,config[key]??null])));};
 function rows(){const value=workspaceRegistry?.list?.();check(Array.isArray(value),'workspace_unavailable');return value;}
 const registered=id=>workspaceById(workspaceRegistry,id);
 const sessionWorkspace=session=>workspaceForSession(workspaceRegistry,session?.id)?.id;
 const runtimeConfig=new Proxy({}, {get:(_target,key)=>key==='lookupWorkspace'?registered:current()[key]});
 function policy(workspaceId,mode,agentRead=false){
  const config=current();check(config.enabled!==false,'disabled');
  if(workspaceId&&(agentRead||mode==='write'))check(!(config.excludedWorkspaces??[]).includes(workspaceId),'workspace_excluded');
  if(mode==='write')check(config.writeEnabled!==false,'write_disabled');
  return config;
 }
 function agentLive(agent,session,workspaceId){
  check(agent&&typeof agent.ctx?.agents?.get==='function'&&agent.ctx.agents.get(session?.id)===agent&&agent.session===session,'agent_required');
  check(typeof agent.ctx?.sessions?.get==='function'&&agent.ctx.sessions.get(session.id)===session,'agent_required');
  check(workspaceId&&sessionWorkspace(session)===workspaceId,'workspace_changed');
 }
 // Public DSH AgentRegistry: both the driver chain and a committed open turn
 // are required; an exact Agent alone also exists during background hooks.
 function openForeground(agent,session){
  const agents=agent?.ctx?.agents;
  if(agent?.status!=='running'||session?.header?.origin==='subagent'||agents?.currentInitiator?.()!==agent)return;
  const seq=agents.turnBoundaryOf?.(session)?.openTurnStartSeq;
  return Number.isSafeInteger(seq)&&seq>=0?seq:undefined;
 }
 function binding(workspaceId,sessionId){
  if(sessionId)check(memberInWorkspace(workspaceId,sessionId),'workspace_changed');
  if(workspaceId!==undefined)check(registered(workspaceId),'workspace_changed');
  return workspaceId;
 }
 function mint({kind,agent,session,peer,workspaceId,options={},review,parentAssert}){
  const scope={workspaceId},stamp=fingerprint(),native=binding(scope.workspaceId,session?.id);
  const activeSignal=combine(signal,peer?.signal,options.signal);let revoked=false;
  const witness=review===undefined?undefined:digest(review);
  const turn=kind==='agent'&&options.original===true?openForeground(agent,session):undefined;
  const state={kind,...scope,sessionId:session?.id,signal:activeSignal,confirmed:options.confirmed===true,expectedRevision:options.expectedRevision,onCommitted:options.onCommitted,review:review&&structuredClone(review)};
  function assert(domain='personal',mode='read'){
   domain=domainOf(domain);check(domain==='personal'||domain==='team','domain_mismatch');activeSignal.throwIfAborted();check(!revoked,'context_revoked');
   try {
    check(fingerprint()===stamp,'config_changed');parentAssert?.();
    if(peer)check(peer.principal?.kind==='owner','owner_required');
    if(agent)agentLive(agent,session,scope.workspaceId);
    check(binding(scope.workspaceId,session?.id)===native,'workspace_changed');
    const config=policy(scope.workspaceId,mode,kind==='agent'||kind==='review');
    if(mode==='write'){
     check(kind==='owner'||kind==='review','owner_required');
     if(config.confirmWrites===true)check(kind==='owner'&&state.confirmed,'confirmation_required');
     if(kind==='review'){
      check(config.review?.enabled!==false,'review_disabled');
      check(scope.workspaceId&&registered(scope.workspaceId)&&workspaceSettings(config.workspaces,scope.workspaceId).autoDistill,'automatic_disabled');
      check(agent.status==='idle'&&!agent.inbox.nextTurn.length&&!agent.inbox.nextStep.length,'agent_active');
      if(session.header?.origin==='subagent'){
       check(config.review?.agentTeams==='scoped','agent_team_paused');
       const parent=agent.ctx.agents.get(session.header.parentSession);
        check(parent&&sessionWorkspace(parent.session)===scope.workspaceId,'parent_required');
       agentLive(parent,parent.session,scope.workspaceId);binding(scope.workspaceId,parent.session.id);
      }
     }
    }
    if(domain==='team'){
     check(scope.workspaceId&&registered(scope.workspaceId),'unbound_team');
     const pinned=teamBindingFor(runtimeConfig,scope.workspaceId);
     // Contribution policy gates extraction, not independent confirmed owner management.
     if(mode==='write'&&kind==='review')check(workspaceSettings(config.workspaces,scope.workspaceId).contributeRemote,'remote_contribution_disabled');
     return pinned;
    }
   }catch(error){if(['config_changed','workspace_changed','agent_required','owner_required','parent_required'].includes(error.code))revoked=true;throw error;}
  }
  let originalRevoked=false;
  function assertOriginal(domain){
   assert(domain);
   if(turn===undefined||openForeground(agent,session)!==turn)originalRevoked=true;
   check(!originalRevoked,'original_unavailable');
  }
  const context={...scope,sessionId:session?.id,signal:activeSignal,assert,assertOriginal};
  if(kind==='owner')context.atWorkspace=(workspaceId,childOptions={})=>{
   assert();return mint({kind:'owner',peer,workspaceId,options:childOptions,parentAssert:()=>assert()});
  };
   issued.set(context,{...state,assert,assertOriginal,witness,readOnly:options.readOnly===true});assert();return Object.freeze(context);
 }
 function forAgent(agent,options={}){
  const session=agent?.session,workspaceId=sessionWorkspace(session);agentLive(agent,session,workspaceId);
  return mint({kind:'agent',agent,session,workspaceId,options:{signal:options.signal,original:options.original,readOnly:options.readOnly}});
 }
 function forOwner(peer){check(peer?.principal?.kind==='owner'&&peer.signal instanceof AbortSignal,'owner_required');return mint({kind:'owner',peer});}
 function assertContext(context,operation,domain,review){
  const state=issued.get(context);check(state,'trusted_context_required');
  if(operation==='manage')check(state.kind==='owner','owner_required');
  if(operation==='distill')check(state.kind==='review'&&state.witness===digest(review),'review_context_required');
  check(['read','manage','distill'].includes(operation),'invalid_operation');
  const pin=state.assert(domain,operation==='read'?'read':'write');
  return {...state,...(pin?{team:pin}:{})};
 }
 // Used only behind an authenticated owner history handler and its native metadata discovery.
 // This grant is not a facade context, and cannot authorize Agent operations or distill().
 function historyAccess(workspaceId,mode){
  check(mode==='read'||mode==='write','invalid_operation');const stamp=fingerprint(),native=binding(workspaceId);
  const membership=()=>digest({rows:rows().map(row=>({id:row.id,sessionIds:[...row.sessionIds].sort()})).sort((a,b)=>a.id.localeCompare(b.id)),archived:[...(workspaceRegistry.archivedSessionIds??[])].sort()});
  const roster=membership();let revoked=false;
  return Object.freeze({assert(type){
   check(!revoked,'context_revoked');
   try{
    check(fingerprint()===stamp,'config_changed');check(binding(workspaceId)===native&&membership()===roster,'workspace_changed');
    const config=policy(workspaceId,mode);check(config.historyEnabled!==false,'history_unavailable');
    const domain=domainOf(type);check(domain==='personal'||domain==='team','domain_mismatch');
    if(domain==='team'){teamBindingFor(runtimeConfig,workspaceId);if(mode==='write')check(workspaceSettings(config.workspaces,workspaceId).contributeRemote,'remote_contribution_disabled');}
   }catch(error){revoked=true;throw error;}
  }});
 }
  // Admission alone cannot issue a service context or authorize a command.
  function admission(agent,domain,signal){
   const parent=forAgent(agent,{signal}),session=agent.session;
   const grant=mint({kind:'review',agent,session,workspaceId:parent.workspaceId,options:{signal},parentAssert:()=>parent.assert()});
   const authorize=()=>{grant.assert(domain,'write');};authorize();return authorize;
  }
  function memberInWorkspace(id,sessionId){
   return !!id&&workspaceForSession(workspaceRegistry,sessionId)?.id===id;
  }
  function authorizeLearning(input,options={}){
   check(object(input),'invalid_shape');
   const purpose=input.purpose;
   check(['foreground','auto','manual','owner','read'].includes(purpose),'invalid_scope');
   const config=current();
   check(config.enabled!==false,'disabled');
   const dataDirStamp=config.dataDir??null;
   let agent,session,peer,scope,sessionId,startSeq,selection,confirmed=false,expectedRevision,activeSignal;
   if(purpose==='foreground'||purpose==='read'){
    const exec=input.exec;
    check(exec&&typeof exec==='object'&&exec.agent,'agent_required');
    agent=exec.agent;session=agent.session;
    scope={workspaceId:sessionWorkspace(session)};
    check(scope.workspaceId,'invalid_scope');
    agentLive(agent,session,scope.workspaceId);
    sessionId=session.id;
    startSeq=openForeground(agent,session);
    if(purpose==='foreground'){
     check(config.activeLearning?.enabled===true,'scope_changed');
     check(startSeq!==undefined,'scope_changed');
    }
    activeSignal=combine(signal,exec.signal,input.signal);
   }else if(purpose==='auto'){
    agent=input.agent;session=agent?.session;
    check(agent&&session,'agent_required');
    scope={workspaceId:sessionWorkspace(session)};
    check(scope.workspaceId,'invalid_scope');
    agentLive(agent,session,scope.workspaceId);
    sessionId=session.id;
    check(object(input.selection),'invalid_scope');
    check(input.selection.workspaceId===scope.workspaceId&&input.selection.sessionId===sessionId,'invalid_scope');
    check(input.selection.trigger===undefined||input.selection.trigger==='auto','invalid_scope');
    selection=structuredClone(input.selection);
    activeSignal=combine(signal,input.signal);
   }else if(purpose==='manual'){
    peer=input.peer;
    check(peer?.principal?.kind==='owner'&&peer.signal instanceof AbortSignal,'forbidden');
    check(input.confirmed===true,'confirmation_required');
    confirmed=true;
    check(object(input.selection),'invalid_scope');
    const row=registered(input.selection.workspaceId);
    check(row,'forbidden');
    scope={workspaceId:row.id};
    check(scope.workspaceId===input.selection.workspaceId,'forbidden');
    sessionId=validGrantId(input.selection.sessionId,'invalid_scope');
    check(memberInWorkspace(scope.workspaceId,sessionId),'forbidden');
    check(input.selection.trigger===undefined||input.selection.trigger==='manual'||input.selection.trigger==='bulk','invalid_scope');
    if(input.expectedRevision!==undefined){
     check((typeof input.expectedRevision==='string'&&input.expectedRevision.length>0)||(Number.isSafeInteger(input.expectedRevision)&&input.expectedRevision>=0),'revision_conflict');
     expectedRevision=String(input.expectedRevision);
    }
    selection=structuredClone(input.selection);
    activeSignal=combine(signal,peer.signal,input.signal);
   }else{
    peer=input.peer;
    check(peer?.principal?.kind==='owner'&&peer.signal instanceof AbortSignal,'forbidden');
    const row=registered(input.workspaceId);
    check(row,'forbidden');
    scope={workspaceId:row.id};
    check(scope.workspaceId===input.workspaceId,'forbidden');
    confirmed=input.confirmed===true;
    if(input.expectedRevision!==undefined){
     check((typeof input.expectedRevision==='string'&&input.expectedRevision.length>0)||(Number.isSafeInteger(input.expectedRevision)&&input.expectedRevision>=0),'revision_conflict');
     expectedRevision=String(input.expectedRevision);
    }
    activeSignal=combine(signal,peer.signal,input.signal);
   }
   const native=binding(scope.workspaceId,purpose==='owner'?undefined:sessionId);
   let revoked=false,writeRevoked=false;
   const bindings=new Map(),eventMeta=new Map();
   const isExcluded=cfg=>(cfg.excludedWorkspaces??[]).includes(scope.workspaceId);
   const assertLiveBase=()=>{
    if(activeSignal.aborted)throw new MemoryError('request_aborted');
    check(!revoked,'scope_changed');
    const liveConfig=current();
    if((liveConfig.dataDir??null)!==dataDirStamp){revoked=true;throw new MemoryError('scope_changed');}
    if(liveConfig.enabled===false)throw new MemoryError('disabled');
    if(peer&&peer.principal?.kind!=='owner'){revoked=true;throw new MemoryError('forbidden');}
    if(agent){
     try{agentLive(agent,session,scope.workspaceId);}
     catch{revoked=true;throw new MemoryError('scope_changed');}
    }
    try{
     if(binding(scope.workspaceId,purpose==='owner'?undefined:sessionId)!==native){revoked=true;throw new MemoryError('scope_changed');}
    }catch{revoked=true;throw new MemoryError('scope_changed');}
    return liveConfig;
   };
   const assertGrant=mode=>{
    check(mode==='read'||mode==='write'||mode==='source','invalid_operation');
    const liveConfig=assertLiveBase();
    if(mode==='read'){
     if(purpose!=='owner'&&isExcluded(liveConfig))throw new MemoryError('workspace_excluded');
     return;
    }
    if(mode==='source'){
     if(purpose!=='owner'&&isExcluded(liveConfig))throw new MemoryError('workspace_excluded');
     check(liveConfig.originalTool===true,'original_unavailable');
     if(purpose==='foreground'||(purpose==='read'&&startSeq!==undefined)){
      if(openForeground(agent,session)!==startSeq)throw new MemoryError('original_unavailable');
     }
     return;
    }
    // mode === 'write'
    if(purpose==='read')throw new MemoryError('forbidden');
    if(writeRevoked)throw new MemoryError('scope_changed');
    if(isExcluded(liveConfig))throw new MemoryError('workspace_excluded');
    if(liveConfig.writeEnabled===false)throw new MemoryError('forbidden');
    if(purpose==='foreground'){
     if(liveConfig.activeLearning?.enabled!==true){writeRevoked=true;throw new MemoryError('scope_changed');}
     if(liveConfig.confirmWrites===true)throw new MemoryError('confirmation_required');
     if(openForeground(agent,session)!==startSeq){writeRevoked=true;throw new MemoryError('scope_changed');}
     return;
    }
    if(purpose==='auto'){
     if(liveConfig.review?.enabled!==true)throw new MemoryError('scope_changed');
     if(liveConfig.confirmWrites===true)throw new MemoryError('confirmation_required');
     if(!scope.workspaceId||!registered(scope.workspaceId)||!workspaceSettings(liveConfig.workspaces,scope.workspaceId).autoDistill){
      throw new MemoryError('scope_changed');
     }
     if(agent.status!=='idle'||agent.inbox?.nextTurn?.length||agent.inbox?.nextStep?.length){
      throw new MemoryError('scope_changed');
     }
     if(session.header?.origin==='subagent'){
      check(liveConfig.review?.agentTeams==='scoped','scope_changed');
      const parent=agent.ctx.agents.get(session.header.parentSession);
      check(parent&&sessionWorkspace(parent.session)===scope.workspaceId,'scope_changed');
      agentLive(parent,parent.session,scope.workspaceId);
      binding(scope.workspaceId,parent.session.id);
     }
     return;
    }
    if(purpose==='manual'){
     check(peer?.principal?.kind==='owner','forbidden');
     check(confirmed===true,'confirmation_required');
     return;
    }
    // purpose === 'owner'
    check(peer?.principal?.kind==='owner','forbidden');
    if(liveConfig.confirmWrites===true)check(confirmed===true,'confirmation_required');
   };
   const bind=(ref,source)=>{
    const key=validGrantId(ref,'invalid_ref');
    check(object(source),'invalid_ref');
    let normalized;
    if(source.type==='event'){
     exact(source,['type','sessionId','seq','role','digest']);
     const targetSessionId=validGrantId(source.sessionId,'invalid_ref');
     check(Number.isSafeInteger(source.seq)&&source.seq>=0,'invalid_ref');
     check(source.role==='user'||source.role==='assistant'||source.role==='tool','invalid_ref');
     check(typeof source.digest==='string'&&/^[a-f0-9]{64}$/u.test(source.digest),'invalid_ref');
     const allowed=memberInWorkspace(scope.workspaceId,targetSessionId);
     check(allowed,'forbidden');
     normalized=Object.freeze({type:'event',sessionId:targetSessionId,seq:source.seq,role:source.role,digest:source.digest});
    }else if(source.type==='card'){
     exact(source,['type','domain','cardId','revision']);
     check(source.domain==='personal'||source.domain==='team','invalid_ref');
     const cardId=validGrantId(source.cardId,'invalid_ref');
     check(Number.isSafeInteger(source.revision)&&source.revision>=1,'invalid_ref');
     normalized=Object.freeze({type:'card',domain:source.domain,cardId,revision:source.revision});
     options.validateCardBinding?.(scope,normalized);
    }else{
     throw new MemoryError('invalid_ref');
    }
    const existing=bindings.get(key);
    if(existing){
     check(canonical(existing)===canonical(normalized),'invalid_ref');
     return;
    }
    bindings.set(key,normalized);
   };
   const grant={
    workspaceId:scope.workspaceId,
    ...(sessionId!==undefined?{sessionId}:{}),
    ...(startSeq!==undefined?{startSeq}:{}),
    signal:activeSignal,
    assert:assertGrant,
    bind,
   };
   Object.freeze(grant);
   const foregroundCall=purpose==='foreground'?{id:input.exec.callId,name:input.exec.name}:undefined;
   learningGrants.set(grant,{purpose,workspaceId:scope.workspaceId,sessionId,startSeq,foregroundCall,agent,session,peer,selection,confirmed,expectedRevision,signal:activeSignal,bindings,eventMeta,assert:assertGrant,bind});
   if(purpose==='auto'||purpose==='manual'){
    const turns=selection?.turns;
    if(Array.isArray(turns)&&turns.length>0){
     const openSeq=typeof options.getOpenTurnStartSeq==='function'?options.getOpenTurnStartSeq(sessionId):undefined;
     if(Number.isSafeInteger(openSeq)&&openSeq>=0){
      check(turns.every(t=>!object(t)||!Number.isSafeInteger(t.throughSeq)||t.throughSeq<openSeq),'scope_changed');
     }
     if(typeof options.assertCompletedTurns==='function'){
      options.assertCompletedTurns(scope.workspaceId,sessionId,turns);
     }
    }
   }
   if(purpose==='auto'||purpose==='foreground'||purpose==='manual')assertGrant('write');
   else assertGrant('read');
   return grant;
  }
  return Object.freeze({forAgent,forOwner,admission,historyAccess,assertContext,authorize:authorizeLearning,getConfig:current,runtimeConfig});
}
