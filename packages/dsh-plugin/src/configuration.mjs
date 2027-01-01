import {isAbsolute} from 'node:path';
import {isWorkspaceId} from './workspace-identity.mjs';
import {digest,object,noSecrets} from './domain.mjs';
import {prepareLocalLibrary,resolveLocalDataDir} from './local-storage.mjs';
import {assertDirectoryCandidate} from './locator-config.mjs';
import {DEFAULT_TEAM_ID,STORAGE_ID,listConfiguredWorkspaces,normalizeProjectId,wireProjectId} from './workspace-config.mjs';
import {TeamClient} from './team-client.mjs';
import {nextEpochs} from './review/scope.mjs';
import {ownerFailure} from './dsh/rpc.mjs';
import {normalizeTeamEndpoint,resolveUsername,validTeamToken,REGISTRATION_DISABLED} from './team-credentials.mjs';

import {ACTIVE_LEARNING_DEFAULTS,normalizeActiveLearningConfig,normalizeReviewConfig,REVIEW_DEFAULTS,REVIEW_BOUNDS} from './review/config.mjs';
import {EXTRACTION_CONTEXT_BOUNDS,EXTRACTION_CONTEXT_DEFAULTS,normalizeExtractionContext} from './extraction-context.mjs';
const BOOL='boolean',STRING='string';
const WORKSPACE={projectId:STRING,autoDistill:BOOL,contributeRemote:BOOL};
const MODEL={provider:STRING,model:STRING};
export const CONFIG_DEFAULTS=Object.freeze({enabled:false,historyEnabled:true,originalTool:false,writeEnabled:true,confirmWrites:false,excludedWorkspaces:[],activeLearning:ACTIVE_LEARNING_DEFAULTS,review:REVIEW_DEFAULTS,extractionContext:EXTRACTION_CONTEXT_DEFAULTS,semanticRetrieval:{personal:true,team:true,threshold:0.74}});
const DEFAULTS=CONFIG_DEFAULTS;
const FIELDS={enabled:BOOL,dataDir:STRING,originalTool:BOOL,historyEnabled:BOOL,writeEnabled:BOOL,confirmWrites:BOOL,activeLearning:'activeLearning',review:'review',extractionContext:'context',excludedWorkspaces:'ids',extractionModel:MODEL,
  semanticRetrieval:{personal:BOOL,team:BOOL,threshold:'number'},
  teamEndpoint:STRING,username:STRING,workspaces:'workspaces'};
const DEFAULTS_SCHEMA=Object.fromEntries(Object.keys(DEFAULTS).map(key=>[key,FIELDS[key]]));
const LEGACY='legacy_local_library_unsupported';
const INCOMPATIBLE='incompatible_library';
const SAFE_REMOTE_CODES=new Set(['unauthorized','forbidden','registration_disabled','registration_failed','registration_rate_limit','team_credentials_unavailable','transport_unknown','request_aborted','invalid_response','too_large','response_too_large']);
class ConfigurationFailure extends Error {constructor(code){super(code);this.code=code;}}
const fail=code=>{throw new ConfigurationFailure(code);};
const requireThat=(value,code='invalid_configuration')=>{if(!value)fail(code);};
const resultError=code=>({ok:false,error:{code,message:code==='registration_disabled'?REGISTRATION_DISABLED:code,details:{}}});
const own=(value,key)=>Object.hasOwn(value,key);
function isLeaf(value,type){return typeof value===type&&(type!==STRING||(value.length<=4096&&!/[\u0000-\u001f]/u.test(value)));}
const validThreshold=value=>typeof value==='number'&&Number.isFinite(value)&&value>=-1&&value<=1;
function safeString(value,key){
  try{
    noSecrets(value);
    if((key==='endpoint'||key==='teamEndpoint')&&value){const url=new URL(value);if(url.username||url.password||url.search||url.hash)return false;}
    return true;
  }catch{return false;}
}
const safeText=value=>isLeaf(value,STRING)&&value.trim().length>0&&safeString(value);

/** Keep only safely representable owned fields; an incomplete projection must not be saved. */
function project(value,schema=FIELDS,status={complete:true}){
  if(!object(value)){status.complete=false;return {};}
  return Object.fromEntries(Object.entries(schema).flatMap(([key,type])=>{
    if(!own(value,key))return [];
    const item=value[key];
    if(type==='activeLearning'){try{return [[key,{...normalizeActiveLearningConfig(item)}]];}catch{status.complete=false;return [];}}
    if(type==='review'){try{normalizeReviewConfig(item);return [[key,migrateReview(item)]];}catch{status.complete=false;return [];}}
    if(type==='context'){try{normalizeExtractionContext(item);return [[key,structuredClone(item)]];}catch{status.complete=false;return [];}}
     if(type==='ids'){try{validateIds(item);return [[key,[...item]]];}catch{status.complete=false;return [];}}
     if(type==='number'){if(!validThreshold(item)){status.complete=false;return [];}return [[key,item]];}
     if(type==='workspaces'){
      if(!object(item)||Object.keys(item).length>128){status.complete=false;return [];}
      return [[key,Object.fromEntries(Object.entries(item).flatMap(([id,row])=>{
        if(!STORAGE_ID.test(id)||!safeString(id)){status.complete=false;return [];}
        const settings=project(row,WORKSPACE,status);
        if(settings.projectId!==undefined){try{settings.projectId=normalizeProjectId(settings.projectId);}catch{status.complete=false;delete settings.projectId;}}
        return [[id,settings]];
      }))]];
    }
    if(object(type))return [[key,project(item,type,status)]];
    if(!isLeaf(item,type)||(type===STRING&&!safeString(item,key))){status.complete=false;return [];}
    return [[key,item]];
  }));
}
function migrateReview({maxPerSession,...review}){return maxPerSession===0?{...review,enabled:false}:review;}
function validateIds(value){requireThat(Array.isArray(value)&&value.length<=128&&value.every(isWorkspaceId));}
function validateShape(value,schema=FIELDS){
 requireThat(object(value)&&Object.keys(value).length<=128);
 for(const [key,item] of Object.entries(value)){
  requireThat(own(schema,key));const type=schema[key];
  if(type==='activeLearning'){try{normalizeActiveLearningConfig(item);}catch{fail('invalid_configuration');}}
  else if(type==='review'){try{normalizeReviewConfig(item);}catch{fail('invalid_configuration');}}
  else if(type==='context'){try{normalizeExtractionContext(item);}catch{fail('invalid_configuration');}}
  else if(type==='ids')validateIds(item);
  else if(type==='workspaces'){requireThat(object(item)&&Object.keys(item).length<=128);for(const [id,row] of Object.entries(item)){requireThat(STORAGE_ID.test(id)&&safeString(id));validateShape(row,WORKSPACE);}}
  else if(type==='number')requireThat(validThreshold(item));
  else if(object(type))validateShape(item,type);
  else requireThat(isLeaf(item,type)&&(type!==STRING||safeString(item,key)));
 }
}
/** Replace owned fields and keep independent settings. The fixed model is an atomic pair. */
function merge(current,draft,schema=FIELDS){
  const source=object(current)?current:{};
  const pairs=Object.entries(source).filter(([key])=>!own(schema,key)&&!(schema===FIELDS&&['teamMappings','workspacePolicies','nativeReview'].includes(key)));
  for(const [key,type] of Object.entries(schema)){
    const submitted=own(draft,key);
    if(type==='workspaces'){
      const previous=object(source[key])?source[key]:{},next=draft[key]??{};
      const rows=new Map(Object.entries(next).map(([id,row])=>[id,merge(own(previous,id)?previous[id]:{},row,WORKSPACE)]));
      for(const [id,row] of Object.entries(previous))if(!rows.has(id)){
        const hidden=merge(row,{},WORKSPACE);if(Object.keys(hidden).length)rows.set(id,hidden);
      }
      requireThat(rows.size<=128);
      if(submitted||rows.size)pairs.push([key,Object.fromEntries(rows)]);
    }else if(object(type)&&(submitted||key==='semanticRetrieval')){
      const retained=merge(source[key],draft[key]??{},type);
      if(submitted||Object.keys(retained).length)pairs.push([key,retained]);
    }else if(submitted)pairs.push([key,draft[key]]);
  }
  return structuredClone(Object.fromEntries(pairs));
}
function checkSignals(...signals){if(signals.some(signal=>signal?.aborted))fail('request_aborted');}
async function whileActive(signal,run){
  checkSignals(signal);
  let abort;
  try{
    const cancelled=new Promise((_,reject)=>{abort=()=>reject(new ConfigurationFailure('request_aborted'));signal.addEventListener('abort',abort,{once:true});});
    const result=await Promise.race([cancelled,run()]);checkSignals(signal);return result;
  }finally{signal.removeEventListener('abort',abort);}
}
function localDirectory(dataDir,environment){
  if(dataDir!==undefined)requireThat(isLeaf(dataDir,STRING)&&safeString(dataDir)&&isAbsolute(dataDir));
  const effective=resolveLocalDataDir(dataDir,environment);
  requireThat(isLeaf(effective,STRING)&&safeString(effective),'data_dir_unavailable');
  return effective;
}
function storageIssue(dataDir){
  // B's preflight only reads managed file headers; verify the folder itself first.
  try{assertDirectoryCandidate(dataDir);prepareLocalLibrary(dataDir);}catch(error){return error?.code===LEGACY||error?.code===INCOMPATIBLE?error.code:'data_dir_unavailable';}
}
function checkedDirectory(dataDir,environment){
  const effective=localDirectory(dataDir,environment),issue=storageIssue(effective);
  if(issue)fail(issue);
  return effective;
}
function validateDraft(draft,defaults,current,catalog){
  validateShape(draft);
  if(own(draft,'extractionModel'))requireThat(safeText(draft.extractionModel.provider)&&safeText(draft.extractionModel.model));
  try{
    if(own(draft,'teamEndpoint'))draft.teamEndpoint=normalizeTeamEndpoint(draft.teamEndpoint);
    if(own(draft,'username'))draft.username=resolveUsername(draft.username);
  }catch{fail('invalid_configuration');}
  const previous=project(current).workspaces??{},registered=new Set(catalog.map(row=>row.storageId));
  const rows=new Map(Object.entries(draft.workspaces??{}));
  try{
    for(const [id,row] of rows){
      if(row.projectId!==undefined)row.projectId=normalizeProjectId(row.projectId);
      if(!registered.has(id))requireThat(own(previous,id)&&digest(previous[id])===digest(row));
    }
    for(const [id,row] of Object.entries(previous))if(!registered.has(id))rows.set(id,row);
    if(own(draft,'workspaces')||rows.size){requireThat(rows.size<=128);draft.workspaces=Object.fromEntries(rows);}
  }catch{fail('invalid_configuration');}

}

function catalogDto(catalog){
  requireThat(object(catalog)&&Array.isArray(catalog.groups)&&Array.isArray(catalog.failures),'model_catalog_unavailable');
  const named=item=>object(item)&&safeText(item.id)&&safeText(item.name);
  const selection=item=>object(item)&&safeText(item.provider)&&safeText(item.model)?{provider:item.provider,model:item.model}:null;
  const catalogResult={groups:catalog.groups.filter(group=>named(group)&&Array.isArray(group.models)).map(group=>({id:group.id,name:group.name,models:group.models.filter(named).map(model=>({id:model.id,name:model.name,
    ...(safeText(model.description)?{description:model.description}:{}),...(Array.isArray(model.inputModalities)?{inputModalities:model.inputModalities.filter(safeText)}:{})}))})),
    failures:catalog.failures.filter(named).map(({id,name})=>({id,name,message:'model_catalog_provider_unavailable'}))};
  for(const key of ['defaultSelection','session','inherited','effective']){
    const value=catalog[key],route=selection(value);if(!route)continue;
    if(key==='effective'||key==='inherited'){
      const allowed=key==='effective'?['fixed','session','dsh-default']:['dsh-default'];
      if(!allowed.includes(value.source))continue;route.source=value.source;
    }
    catalogResult[key]=route;
  }
  if(catalog.unavailable==='model_unavailable')catalogResult.unavailable='model_unavailable';
  return catalogResult;
}

/** Flat native task-model catalog to the configuration UI's grouped DTO. No model dispatch. */
export function createModelCatalog({ctx,taskModels}){
 return async ({sessionId,signal}={})=>{
  signal?.throwIfAborted();const groups=[],failures=[];
  requireThat(ctx.llm&&taskModels,'model_catalog_unavailable');
  for(const provider of ctx.llm.listProviders()){
   try{const rows=await taskModels.catalog({provider:provider.id,signal});signal?.throwIfAborted();groups.push({id:provider.id,name:provider.name??provider.id,models:rows.map(row=>({id:row.model,name:row.name??row.model}))});}
   catch{signal?.throwIfAborted();failures.push({id:provider.id,name:provider.name??provider.id,message:'model_catalog_provider_unavailable'});}
  }
  const result={groups,failures};
  try{
   result.effective=await taskModels.resolveForCatalog({sessionId,signal});
   const {provider,model,source}=result.effective;
   if(source==='session')result.session={provider,model};
   if(source==='dsh-default')result.defaultSelection={provider,model};
  }catch{signal?.throwIfAborted();result.unavailable='model_unavailable';}
  if(!result.defaultSelection){const selection=ctx.agentDefaultModel?.currentSelection();if(selection)result.defaultSelection={provider:selection.provider,model:selection.model};}
  return result;
 };
}

/** Owner-only native Connection RPC. Construction has no I/O or service side effects. */
export function createConfigurationHandler({entry,configEditor,workspaceRegistry,environment=process.env,defaults,activation=()=>({state:'disabled'}),signal,modelCatalog,teamCredentials,onSaved,teamClientFactory=options=>new TeamClient(options)}={}){
  const catalogWorkspaces=()=>listConfiguredWorkspaces(workspaceRegistry);
  return async function configuration(endpoint,payload,requestSignal,peer){
    // Do not inspect entry, registry, environment, catalog, or editor before the owner gate.
    if(peer?.principal?.kind!=='owner')return ownerFailure();
    try{
      checkSignals(requestSignal,peer.signal,signal);
       const ownerActive=()=>{requireThat(peer?.principal?.kind==='owner','forbidden');checkSignals(requestSignal,peer.signal,signal);};
       ownerActive();
      requireThat(object(payload),'invalid_request');
      if(endpoint==='bootstrap'){
        requireThat(Object.keys(payload).length===0,'invalid_request');
        const raw=entry?.options?.config??{},projection={complete:true};const config=project(raw,FIELDS,projection);
        const baseDefaults={...DEFAULTS,...project(defaults??{},DEFAULTS_SCHEMA),dataDir:localDirectory(undefined,environment),username:resolveUsername()};
        let effectiveDataDir,issue;
        try{effectiveDataDir=localDirectory(config.dataDir,environment);issue=storageIssue(effectiveDataDir);}catch(error){issue=error instanceof ConfigurationFailure?error.code:'data_dir_unavailable';}
        return {ok:true,value:{revision:digest(raw),config,defaults:baseDefaults,reviewBounds:structuredClone(REVIEW_BOUNDS),extractionContextBounds:structuredClone(EXTRACTION_CONTEXT_BOUNDS),effectiveDataDir,...(issue?{storageIssue:issue}:{}),
          workspaces:catalogWorkspaces(),canSave:projection.complete&&!!entry&&typeof configEditor?.edit==='function',activation:structuredClone(activation()),...(projection.complete?{}:{issues:['configuration_projection_incomplete']})}};
      }
      if(endpoint==='check-data-dir'){
        requireThat(Object.keys(payload).every(key=>key==='dataDir'),'invalid_request');
        return {ok:true,value:{dataDir:checkedDirectory(payload.dataDir,environment)}};
      }
      if(endpoint==='models'){
        requireThat(Object.keys(payload).every(key=>key==='sessionId')&&(!own(payload,'sessionId')||safeText(payload.sessionId)),'invalid_request');
        requireThat(typeof modelCatalog==='function','model_catalog_unavailable');
        const combined=AbortSignal.any([requestSignal,peer.signal,signal].filter(Boolean));
        try{
          const catalog=await whileActive(combined,()=>modelCatalog({...payload,signal:combined}));
          ownerActive();return {ok:true,value:catalogDto(catalog)};
        }catch(error){if(error instanceof ConfigurationFailure)throw error;fail(combined.aborted?'request_aborted':'model_catalog_unavailable');}
      }
      if(['team-access','team-projects','save-team-token','test-team'].includes(endpoint)){
        if(endpoint==='team-access'||endpoint==='team-projects')requireThat(Object.keys(payload).length===0,'invalid_request');
        if(endpoint==='save-team-token')requireThat(Object.keys(payload).length===1&&validTeamToken(payload.token),'invalid_request');
        let projectId;
        if(endpoint==='test-team'){
          requireThat(Object.keys(payload).length===2&&typeof payload.workspaceId==='string'&&STORAGE_ID.test(payload.workspaceId)&&catalogWorkspaces().some(row=>row.storageId===payload.workspaceId),'invalid_request');
          try{projectId=wireProjectId(payload.projectId);}catch{fail('invalid_request');}
        }
        const current=entry?.options?.config;
        requireThat(typeof current?.teamEndpoint==='string','team_endpoint_unconfigured');
        const address=normalizeTeamEndpoint(current.teamEndpoint);
        requireThat(teamCredentials,'team_credentials_unavailable');
        const combined=AbortSignal.any([requestSignal,peer.signal,signal,AbortSignal.timeout(6500)].filter(Boolean));
        const savedEndpoint=current.teamEndpoint;
        const credentialAdmission=()=>{ownerActive();checkSignals(combined);requireThat(entry?.options?.config===current&&current.teamEndpoint===savedEndpoint,'config_conflict');};
        const credentialOptions={signal:combined,authorize:credentialAdmission};
        let credentialCommitted=false;
        try{
          if(endpoint==='save-team-token'){
            credentialAdmission();await teamCredentials.save(address,payload.token,credentialOptions);
            // A fulfilled native mutation is known committed, even if cancellation followed admission.
            return {ok:true,value:{configured:true}};
          }
          if(current.enabled!==true){requireThat(endpoint==='team-access','disabled');const value=await whileActive(combined,()=>teamCredentials.status(address,credentialOptions));credentialAdmission();return {ok:true,value};}
          if(endpoint==='team-projects'){
            credentialAdmission();
            const token=await whileActive(combined,()=>teamCredentials.existing(address,credentialOptions));
            credentialAdmission();
            const client=teamClientFactory({endpoint:address,token,username:current.username,teamId:DEFAULT_TEAM_ID,projectId:'catalog'});
            const value=await whileActive(combined,()=>client.projects(combined));credentialAdmission();
            const labels=new Map();
            for(const {storageId} of catalogWorkspaces()){
              const name=current.workspaces?.[storageId]?.projectId;
              if(name&&!name.startsWith('.mbu1-'))labels.set(wireProjectId(name),normalizeProjectId(name));
            }
            return {ok:true,value:{projects:value.projects.map(id=>labels.get(id)??id),truncated:value.truncated}};
          }
          // Provisioning owns its admission/commit boundary; an outer read race would misreport a durable grant.
          const provisioned=await teamCredentials.provision(address,credentialOptions);
          const anonymous=provisioned?.anonymous===true&&provisioned.token===''&&provisioned.committed===false;
          requireThat((anonymous||validTeamToken(provisioned?.token))&&typeof provisioned.committed==='boolean','team_credentials_unavailable');
          const {token}=provisioned;credentialCommitted=provisioned.committed;
          if(endpoint==='team-access'&&credentialCommitted)return {ok:true,value:{configured:true}};
          credentialAdmission();
          if(endpoint==='team-access')return {ok:true,value:{configured:true,...(anonymous?{anonymous:true}:{})}};
          const start=performance.now();
          const client=teamClientFactory({endpoint:address,token,username:current.username,teamId:DEFAULT_TEAM_ID,projectId});
          const facts=await whileActive(combined,()=>client.facts(combined));ownerActive();requireThat(entry?.options?.config===current,'config_conflict');
          requireThat(object(facts)&&typeof facts.revision==='string'&&/^\d+$/.test(facts.revision),'invalid_response');
          return {ok:true,value:{configured:true,latencyMs:Math.round(performance.now()-start)}};
        }catch(error){
          if(endpoint==='test-team'&&credentialCommitted){
            const code=combined.aborted?'request_aborted':error instanceof ConfigurationFailure?error.code:SAFE_REMOTE_CODES.has(error?.code)?error.code:'connection_failed';
            const result=peer.principal?.kind==='owner'?resultError(code):ownerFailure();
             result.error.details.credentialCommitted=true;return result;
          }
          if(combined.aborted)fail('request_aborted');
          if(error instanceof ConfigurationFailure)throw error;
          fail(SAFE_REMOTE_CODES.has(error?.code)?error.code:'connection_failed');
        }
      }
      if(endpoint==='save'){
        requireThat(entry&&typeof configEditor?.edit==='function','editor_unavailable');
        requireThat(Object.keys(payload).every(key=>['revision','config','confirmedDataDir'].includes(key))&&own(payload,'revision')&&own(payload,'config')&&typeof payload.revision==='string'&&/^[a-f0-9]{64}$/u.test(payload.revision),'invalid_request');
        const draft=structuredClone(payload.config);let previous,accepted,effectiveDataDir;
        try{
          await configEditor.edit(entry,current=>{
            // The winning queued edit can reload this plugin before a stale edit is dequeued.
            requireThat(peer?.principal?.kind==='owner','forbidden');checkSignals(requestSignal,peer.signal);
            requireThat(digest(current)===payload.revision,'config_conflict');
            checkSignals(signal);
            const projection={complete:true};project(current,FIELDS,projection);
            requireThat(projection.complete,'configuration_projection_incomplete');
            validateDraft(draft,{...DEFAULTS,...project(defaults??{},DEFAULTS_SCHEMA)},current,catalogWorkspaces());
            effectiveDataDir=checkedDirectory(draft.dataDir,environment);
             if(effectiveDataDir!==localDirectory(current.dataDir,environment))requireThat(payload.confirmedDataDir===effectiveDataDir,'data_dir_confirmation_required');
            previous=current;accepted=merge(current,draft);
            if(accepted.review)accepted.review=migrateReview(accepted.review);
            if(current.reviewEpochs||current.enabled===true||accepted.enabled===true)accepted.reviewEpochs=nextEpochs(current,accepted);
            return accepted;
          });
        }catch(error){
          if(error instanceof ConfigurationFailure)throw error;
          fail(/overridden by.*(?:patch|overlay)/iu.test(error?.message??'')?'config_overridden':'save_failed');
        }
        // Own reload may already have aborted `signal`; the editor has committed and must finish.
         requireThat(accepted!==undefined,'save_failed');
         await onSaved?.(previous,accepted);
        return {ok:true,value:{revision:digest(accepted),config:project(accepted),effectiveDataDir,storageIssue:null}};
      }
      fail('invalid_request');
    }catch(error){return peer.principal?.kind==='owner'?resultError(error instanceof ConfigurationFailure?error.code:'configuration_unavailable'):ownerFailure();}
  };
}
