import {randomUUID} from 'node:crypto';
import Schema from '@deepseek-ai/schemastery';
import {createConfigurationHandler,createModelCatalog,CONFIG_DEFAULTS} from './configuration.mjs';
import {check,exact,object} from './domain.mjs';
import {createLearningPorts,createMemoryService} from './memory-service.mjs';
import {resolveSyncTarget} from './memory-lifecycle.mjs';
import {createHistoryReader} from './history.mjs';
import {openLedger} from './learning/ledger.mjs';
import {createSync} from './learning/sync.mjs';
import {createRecall} from './learning/recall.mjs';
import {resolveLocalDataDir,prepareLocalLibrary} from './local-storage.mjs';
import {isWorkspaceId} from './workspace-identity.mjs';
import {createTeamAccess,normalizeTeamEndpoint,resolveUsername} from './team-credentials.mjs';
import {localEmbedding} from './local-embedding.mjs';
import {createAuthority} from './dsh/authority.mjs';
import {createTaskModels} from './dsh/task-models.mjs';
import {createHistoryHandler,createMemoryHandler} from './dsh/rpc.mjs';
import {registerMemoryTools} from './dsh/tools.mjs';
import {ACTIVE_LEARNING_DEFAULTS,normalizeActiveLearningConfig,normalizeReviewConfig,REVIEW_DEFAULTS,REVIEW_BOUNDS} from './review/config.mjs';
import {EXTRACTION_CONTEXT_BOUNDS,EXTRACTION_CONTEXT_DEFAULTS,normalizeExtractionContext} from './extraction-context.mjs';
import {nextEpochs} from './review/scope.mjs';
import {installReview as defaultInstallReview} from './review-agent/index.mjs';
import {installActiveLearning as defaultInstallActiveLearning} from './active-learning/index.mjs';

export const name='memory-portal';
// Setup must remain available even when runtime dependencies are absent.
export const inject=[];
const reviewFields={enabled:Schema.boolean().default(true),persistWatermark:Schema.boolean().default(false),agentTeams:Schema.union(['pause','scoped']).default('pause')};
for(const key of Object.keys(REVIEW_BOUNDS)){
 const [min,max]=REVIEW_BOUNDS[key];reviewFields[key]=Schema.number().step(1).min(min).max(max).default(REVIEW_DEFAULTS[key]);
}
const extractionContextFields={};
for(const [key,field] of Object.entries(EXTRACTION_CONTEXT_DEFAULTS)){
 const [min,max]=EXTRACTION_CONTEXT_BOUNDS[key];
 extractionContextFields[key]=Schema.number().step(1).min(min).max(max).default(field);
}
export const Config=Schema.object({
 enabled:Schema.boolean().default(false).description('Enable Memory Portal storage and read tools.'),
 dataDir:Schema.string().description('Absolute parent directory; library is .memory-portal-learning-04 under this directory or DSH_HOME. Switching never migrates or merges data.'),
 writeEnabled:Schema.boolean().default(true),confirmWrites:Schema.boolean().default(false),excludedWorkspaces:Schema.array(Schema.string()).default([]),
 activeLearning:Schema.object({enabled:Schema.boolean().default(true)}).default(ACTIVE_LEARNING_DEFAULTS),
 review:Schema.object(reviewFields).default(REVIEW_DEFAULTS),
 extractionContext:Schema.object(extractionContextFields).default(EXTRACTION_CONTEXT_DEFAULTS),
 extractionModel:Schema.object({provider:Schema.string().required(),model:Schema.string().required()}).default(undefined).description('Fixed extraction route; otherwise use the exact session model then DSH default.'),
 teamEndpoint:Schema.string(),username:Schema.string(),
 workspaces:Schema.dict(Schema.object({projectId:Schema.string(),autoDistill:Schema.boolean(),contributeRemote:Schema.boolean()})).description('Contribution off blocks remote sharing/backfill, not local recall or owner-confirmed feedback.'),
 originalTool:Schema.boolean().default(false),historyEnabled:Schema.boolean().default(true),
 semanticRetrieval:Schema.object({personal:Schema.boolean().default(true),team:Schema.boolean().default(true),threshold:Schema.number().min(-1).max(1).default(CONFIG_DEFAULTS.semanticRetrieval.threshold)})
});
const get=(ctx,key)=>typeof ctx.get==='function'?ctx.get(key,false):ctx[key];
const nativeContext=ctx=>new Proxy({}, {get:(_target,key)=>get(ctx,key)});
const identity=value=>value?.[Symbol.for('cordis.original')]??value;
const release=value=>typeof value==='function'?value():value.dispose();
const startCodes=new Set(['absolute_data_dir_required','legacy_local_library_unsupported','incompatible_library','local_library_probe_timeout','local_library_probe_unavailable','invalid_configuration']);
const startCode=error=>startCodes.has(error?.code)?error.code:'runtime_start_failed';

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

/** Dynamic facade over the live DSH sessionPersistence/workspaceRegistry pair. */
function historyRoot(ctx){
 let current;
 const getReader=()=>{
  const sessionPersistence=get(ctx,'sessionPersistence'),workspaceRegistry=get(ctx,'workspaceRegistry');
  if(!sessionPersistence||!workspaceRegistry){current=undefined;return;}
  const persistenceId=identity(sessionPersistence),registryId=identity(workspaceRegistry);
  const rows=Array.isArray(workspaceRegistry.list?.())?workspaceRegistry.list():[];
   const nextWorkspaces=Object.create(null),seen=new Set();
   for(const {id} of rows){
    if(!isWorkspaceId(id))continue;
    if(seen.has(id)){delete nextWorkspaces[id];continue;}
    seen.add(id);nextWorkspaces[id]={nativeWorkspaceId:id};
   }
  const stamp=JSON.stringify(Object.entries(nextWorkspaces).sort(([a],[b])=>a.localeCompare(b)));
  if(current?.persistenceId!==persistenceId||current?.registryId!==registryId||current?.stamp!==stamp){
   const reader=createHistoryReader({sessionPersistence,workspaceRegistry,workspaces:nextWorkspaces,
    cachedTitle:header=>get(ctx,'sessionProjections')?.getProjectionsFromCache(header,['title'])?.values.title});
   current={persistenceId,registryId,stamp,reader};
  }
  return current.reader;
 };
 const requireReader=()=>{const reader=getReader();check(reader,'history_unavailable');return reader;};
 const proxy=Object.freeze({
  list:(...args)=>requireReader().list(...args),
  preview:(...args)=>requireReader().preview(...args),
  inspect:(...args)=>requireReader().inspect(...args),
  readTurn:(...args)=>requireReader().readTurn(...args),
  readRawEvents:(...args)=>requireReader().readRawEvents(...args),
  sessionIds:(...args)=>requireReader().sessionIds(...args),
  assertMembership:(...args)=>requireReader().assertMembership(...args),
  assertCompletedTurns:(...args)=>requireReader().assertCompletedTurns(...args),
  forLocalOwner:(...args)=>requireReader().forLocalOwner(...args),
  listWorkspaces:(...args)=>requireReader().listWorkspaces(...args),
 });
 return {getReader,proxy};
}

/** One enabled Host generation. Owns v4 learning ports, isolated feature slots, native hooks and cooperative shutdown. */
export function createRuntime(ctx,config,{signal,teamCredentials,clock,embedding=localEmbedding,taskModelTimeoutMs,installReview=defaultInstallReview,installActiveLearning=defaultInstallActiveLearning,ledger:injectedLedger,sync:injectedSync}={}){
 check(config.enabled===true,'disabled');
 const lifetime=new AbortController(),active=AbortSignal.any([signal,lifetime.signal].filter(Boolean));
 const resolved={
  ...CONFIG_DEFAULTS,
  ...config,
  reviewEpochs:config.reviewEpochs??nextEpochs({},config),
  activeLearning:normalizeActiveLearningConfig(config.activeLearning),
  review:normalizeReviewConfig(config.review),
  extractionContext:normalizeExtractionContext(config.extractionContext),
  dataDir:resolveLocalDataDir(config.dataDir),
  username:resolveUsername(config.username),
  teamCredentials,
 };
 if(config.teamEndpoint!==undefined)resolved.teamEndpoint=normalizeTeamEndpoint(config.teamEndpoint);
 check(Array.isArray(resolved.excludedWorkspaces)&&resolved.excludedWorkspaces.length<=128,'invalid_configuration');
 check(resolved.excludedWorkspaces.every(isWorkspaceId),'invalid_configuration');
 prepareLocalLibrary(resolved.dataDir);
 const runtimeClock=normalizeClock(clock);
 const getConfig=()=>resolved;
 const authority=createAuthority({getConfig,workspaceRegistry:get(ctx,'workspaceRegistry'),signal:active});
 const taskModels=createTaskModels({ctx:nativeContext(ctx),getConfig,signal:active,timeoutMs:taskModelTimeoutMs});
 const {getReader,proxy:historyProxy}=historyRoot(ctx);
 const getHistory=()=>active.aborted?undefined:getReader();
 const resolveTarget=grant=>{
  const live=authority.runtimeConfig;
  if(live.enabled===false)return null;
   if(live.excludedWorkspaces?.includes(grant?.workspaceId))return null;
  return resolveSyncTarget(live,grant?.workspaceId,{actorId:grant?.sessionId??null});
 };
 const ledger=injectedLedger??openLedger({dir:resolved.dataDir,clock:runtimeClock.now,embedding});
 let sync,service,activeLearningHandle,reviewHandle;
 const cleanup=[];let closing,historyEpoch=new AbortController();
 const closeHandles=async()=>{
  const handles=[activeLearningHandle,reviewHandle];
  activeLearningHandle=undefined;reviewHandle=undefined;
  for(const handle of handles){
   if(handle&&typeof handle.close==='function')await Promise.resolve().then(()=>handle.close()).catch(()=>{});
  }
 };
 try{
  sync=injectedSync??createSync({clock:runtimeClock,resolveTarget,ledger,signal:active});
  const recall=createRecall({ledger,sync,embedding,history:getHistory,getConfig,resolveTarget});
  const ports=createLearningPorts({ctx:nativeContext(ctx),getConfig,authority,history:historyProxy,models:taskModels,embedding,signal:active,clock:runtimeClock,ledger,sync,recall,resolveTarget});
  service=createMemoryService({config:resolved,authority,getHistory,signal:active,embedding,ledger,sync,recall,resolveTarget});
  // review.enabled gates automatic review only; keep installReview mounted for manual/history/status.
  reviewHandle=installReview(ctx,ports);
  // activeLearning.enabled gates mounting installActiveLearning altogether.
  if(resolved.activeLearning.enabled===true)activeLearningHandle=installActiveLearning(ctx,ports);

  const policyChanged=()=>{
   sync?.invalidate?.();
   const old=historyEpoch;historyEpoch=new AbortController();old.abort();
   if(resolved.activeLearning?.enabled===false&&activeLearningHandle){
    const stale=activeLearningHandle;activeLearningHandle=undefined;
    void Promise.resolve().then(()=>stale.close?.()).catch(()=>{});
   }
  };
  const manageOwner=async({domain,workspaceId,command,confirmed,expectedRevision,peer,signal:reqSignal})=>{
   check(typeof workspaceId==='string'&&workspaceId.length>0,'workspace_unavailable');
   check(object(command),'invalid_request');
   const combined=AbortSignal.any([active,reqSignal].filter(Boolean));
   if(command.action==='visibility'){
    exact(command,['action','cardId','state','expectedStateVersion','reason']);
    check(Number.isSafeInteger(command.expectedStateVersion)&&command.expectedStateVersion>=0,'revision_conflict');
    const grant=ports.authorize({purpose:'owner',peer,workspaceId,confirmed,signal:combined});
    grant.assert('write');
    const updated=ledger.setVisibility(command.cardId,{
     workspaceId,
     state:command.state,
     expectedStateVersion:command.expectedStateVersion,
     updatedBy:'owner',
     ...(command.reason!==undefined?{reason:command.reason}:{}),
    });
    if(command.state==='blocked')sync?.invalidate?.();
    return {visibility:updated};
   }
   check(command.action==='feedback','invalid_operation');
   exact(command,['action','requestId','target','verdict','comment','evidence','basis','summary']);
   check(command.evidence===undefined||(Array.isArray(command.evidence)&&command.evidence.length===0),'invalid_evidence');
   check(command.basis===undefined||command.basis==='user'||command.basis==='analysis','invalid_source');
   check(typeof expectedRevision==='string'&&expectedRevision.length>0,'revision_conflict');
   const grant=ports.authorize({purpose:'owner',peer,workspaceId,confirmed,expectedRevision,signal:combined});
   grant.assert('write');
   const reqId=command.requestId??randomUUID();
   const target=domain==='team'&&typeof command.target==='string'&&!ledger.card(command.target,{includeBlocked:true})
    ?{domain:'team',cardId:command.target}
    :command.target;
   const op={
    action:'feedback',
    target,
    verdict:command.verdict,
    comment:command.comment,
    basis:command.basis??'user',
    evidence:[{kind:'owner',quote:command.comment}],
   };
   return ports.commitLearning(grant,{
    key:{kind:'owner',requestId:reqId},
    report:{operations:[op],summary:command.summary??command.comment},
    settle:null,
   });
  };
  const providers=()=>{
   const selected=new Set();
   if(resolved.extractionModel)selected.add(resolved.extractionModel.provider);
   else selected.add(get(ctx,'agentDefaultModel')?.currentSelection()?.provider);
   selected.delete(undefined);return selected;
  };
  function modelCredential(subject,kind){
   try{
    const selected=providers();
    if(kind==='record'&&[...selected].some(provider=>subject===`llm-pi-ai/${provider}`))return true;
    const directory=get(ctx,'llm')?.listConfigurableProviders?.()??[];
    const matches=directory.filter(row=>selected.has(row.provider));
    if(kind==='reference'&&matches.some(row=>row.nativeAuth?.env?.includes(subject)))return true;
    const forms=matches.some(row=>row.settingsNs)?get(ctx,'settings')?.describe({redactSecrets:true})??[]:[];
    const contains=(value,depth=0)=>depth<=8&&(value===subject||(value&&typeof value==='object'&&Object.values(value).some(child=>contains(child,depth+1))));
    return matches.some(row=>{let value=forms.find(form=>form.ns===row.settingsNs)?.value;for(const key of row.settingsPath??[])value=value?.[key];return contains(value);});
   }catch{return true;}
  }

  cleanup.push(registerMemoryTools(ctx,{service,authority,getConfig}));
  cleanup.push(ctx.on('domain/changed',change=>{if(change.domain==='workspace')policyChanged();}));
  cleanup.push(ctx.on('llm/adapters-updated',()=>policyChanged()));
  cleanup.push(ctx.on('loader/volatile-update',function(){
   try{
    const owner=this?.fiber?.entry?.options?.id,selected=providers();
    const directory=get(ctx,'llm')?.listConfigurableProviders?.()??[];
    const ownership=[...selected].map(provider=>directory.filter(row=>row.provider===provider&&typeof row.settingsNs==='string'&&row.settingsNs.length>0).map(row=>row.settingsNs));
    const unknown=ownership.some(names=>names.length===0),namespaces=ownership.flat();
    if(!owner||unknown||!namespaces.length||namespaces.includes(owner))policyChanged();
   }catch{policyChanged();}
  },{global:true,prepend:true}));
  cleanup.push(ctx.on('llm/models-updated',provider=>{if(providers().has(provider))policyChanged();}));
  cleanup.push(ctx.on('credentials/record-updated',key=>{
   if(key==='memory-portal/team-access'){
    if(resolved.teamEndpoint&&!teamCredentials?.isOwnInitializationNotification?.(key))policyChanged();
   }else if(modelCredential(key,'record'))policyChanged();
  }));
  cleanup.push(ctx.on('credentials/reference-updated',ref=>{
   if(modelCredential(ref,'reference'))policyChanged();
  }));
  if(typeof ctx.inject==='function')for(const key of ['llm','credentials','sessionPersistence'])cleanup.push(ctx.inject([key],scope=>{
   const changed=()=>policyChanged();
   changed();scope.effect(()=>changed);
  }));

  const runtime={
   authority,
   ports,
   service,
   taskModels,
   reviewHandle,
   activeLearningHandle,
   getConfig,
   signal:active,
   historySignal:()=>AbortSignal.any([active,historyEpoch.signal]),
   policyChanged,
   invalidateSync:()=>sync.invalidate(),
   manageOwner,
   // Strict L1 §1 shutdown order: signal -> listeners/tools -> feature handles -> sync -> ledger.
   close(){
    return closing??=(async()=>{
     lifetime.abort();
     historyEpoch.abort();
     for(const stop of cleanup.reverse())await Promise.resolve().then(()=>release(stop)).catch(()=>{});
     try{await closeHandles();}
     finally{
      try{await service?.close?.();}
      finally{
       try{await sync?.close?.();}
       finally{ledger?.close?.();}
      }
     }
    })();
   },
  };
  return runtime;
 }catch(error){
  lifetime.abort();
  historyEpoch.abort();
  void Promise.allSettled(cleanup.map(stop=>Promise.resolve().then(()=>release(stop))))
   .then(()=>closeHandles())
   .then(()=>service?.close?.())
   .then(()=>sync?.close?.())
   .finally(()=>ledger?.close?.());
  throw error;
 }
}

// Only explicit legacy budgets constrain incremental review.
export function hostReviewConfig(config,raw){
 const review={...normalizeReviewConfig(raw?raw.review:config.review)};
 if(raw?.extractionContext?.previousTurns!==undefined)review.lookbackTurns=Math.min(review.lookbackTurns,raw.extractionContext.previousTurns);
 if(raw?.extractionContext?.maxTokens!==undefined){
  if(raw.extractionContext.maxTokens===0)review.lookbackTurns=0;
  else review.dialogTokens=Math.min(review.dialogTokens,raw.extractionContext.maxTokens);
 }
 return normalizeReviewConfig(review);
}

export function apply(ctx,config){
 config={
  ...config,
  activeLearning:normalizeActiveLearningConfig(config.activeLearning),
  review:hostReviewConfig(config,ctx.fiber.entry?.options?.config),
 };
 const generation=ctx.fiber.entry?.options?.config?.reviewEpochs??nextEpochs({},config);
 const lifetime=new AbortController();let active,activation={state:config.enabled===true?'waiting-dependencies':'disabled'};
 const tasks=new Set(),track=handler=>(...args)=>{const work=Promise.resolve().then(()=>handler(...args));tasks.add(work);work.then(()=>tasks.delete(work),()=>tasks.delete(work));return work;};
 const teamCredentials=createTeamAccess({credentials:()=>get(ctx,'credentials'),signal:lifetime.signal});
 const modelConfig=()=>({...CONFIG_DEFAULTS,...config,activeLearning:normalizeActiveLearningConfig(config.activeLearning),review:normalizeReviewConfig(config.review),extractionContext:normalizeExtractionContext(config.extractionContext)});
 const taskModels=createTaskModels({ctx:nativeContext(ctx),getConfig:modelConfig,signal:lifetime.signal});
 const catalog=createModelCatalog({ctx:nativeContext(ctx),taskModels});
 // Setup remains available even when runtime dependencies are absent.
 ctx.inject(['connection','webServer'],scope=>{
  const rpcLifetime=new AbortController(),signal=AbortSignal.any([lifetime.signal,rpcLifetime.signal]),entry=ctx.fiber.entry;
  const configuration=createConfigurationHandler({
   entry,
   configEditor:get(scope,'configEditor'),
   workspaceRegistry:{list:()=>get(scope,'workspaceRegistry')?.list()??[]},
   signal,
   teamCredentials,
   modelCatalog:catalog,
   activation:()=>activation,
   // Saving settings or switching team endpoints/contributeRemote only invalidates pending sync; never scans or uploads.
   onSaved:async()=>{active?.invalidateSync?.();},
  });
  const memory=createMemoryHandler({getRuntime:()=>active,workspaceRegistry:{list:()=>get(scope,'workspaceRegistry')?.list()??[]},getConfig:modelConfig,activation:()=>activation,signal});
  const history=createHistoryHandler({getRuntime:()=>active,getConfig:modelConfig,signal});
  const connection=scope.extend({webServer:get(scope,'webServer')}).connection;
  const trackedConfiguration=track(configuration);
  const stops=[
   connection.rpc.handle('/memory-portal-config',(...args)=>args[0]==='save'?configuration(...args):trackedConfiguration(...args)),
   connection.rpc.handle('/memory-portal-history',track(history)),
   connection.rpc.handle('/memory-portal-memory',track(memory)),
  ];
  scope.effect(()=>async()=>{rpcLifetime.abort();await Promise.allSettled(stops.map(stop=>stop()));});
 });
 if(config.enabled===true)ctx.inject(['workspaceRegistry','tools'],scope=>{
  const reviewEpochs=ctx.fiber.entry?.options?.config?.reviewEpochs??generation;
  let runtime;
  try{
   runtime=createRuntime(scope,{...config,reviewEpochs},{signal:lifetime.signal,teamCredentials});
   active=runtime;activation={state:'active'};
  }catch(error){
   activation={state:'failed',code:startCode(error)};return;
  }
  scope.effect(()=>async()=>{
   if(active===runtime){active=undefined;activation={state:lifetime.signal.aborted?'disabled':'waiting-dependencies'};}
   await runtime.close();
  });
 });
 ctx.effect(()=>async()=>{lifetime.abort();active?.policyChanged();await active?.close();active=undefined;await Promise.allSettled([...tasks]);});
}
