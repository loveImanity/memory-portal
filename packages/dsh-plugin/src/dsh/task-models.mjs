import {check,digest} from '../domain.mjs';
import {REVIEW_BOUNDS,REVIEW_DEFAULTS,REVIEW_REASONING_EFFORTS} from '../review/config.mjs';
import {workspaceForSession} from '../workspace-identity.mjs';

const controls=['provider','model','reasoningEffort','temperature','maxTokens','stop'];
const detached=value=>Object.fromEntries(controls.filter(key=>value?.[key]!==undefined).map(key=>[key,structuredClone(value[key])]));
async function abortable(signal,run){
 signal.throwIfAborted();let cancel;
 const aborted=new Promise((_,reject)=>{cancel=()=>reject(signal.reason);signal.addEventListener('abort',cancel,{once:true});});
 try{return await Promise.race([aborted,Promise.resolve().then(()=>{signal.throwIfAborted();return run();})]);}
 finally{signal.removeEventListener('abort',cancel);}
}

/** Native DSH llm/agents/agentDefaultModel services for route pinning and catalog only. */
export function createTaskModels({ctx,getConfig,signal:lifetime}={}){
 const pins=new WeakMap();
 const settings=()=>{lifetime?.throwIfAborted();return getConfig?.()??{};};
 const stamp=()=>digest({model:settings().extractionModel??null,maxTokens:settings().review?.maxTokens??REVIEW_DEFAULTS.maxTokens,reasoningEffort:settings().review?.reasoningEffort??REVIEW_DEFAULTS.reasoningEffort});
 const combine=signal=>AbortSignal.any([lifetime,signal].filter(Boolean));
 function cap(){const [min,max]=REVIEW_BOUNDS.maxTokens,value=settings().review?.maxTokens??REVIEW_DEFAULTS.maxTokens;check(Number.isSafeInteger(value)&&value>=min&&value<=max,'invalid_max_tokens');return value;}
 function effort(){const value=settings().review?.reasoningEffort??REVIEW_DEFAULTS.reasoningEffort;check(REVIEW_REASONING_EFFORTS.includes(value),'invalid_reasoning_effort');return value;}
 function available(route){check(typeof route?.provider==='string'&&route.provider.length&&typeof route.model==='string'&&route.model.length&&typeof ctx?.llm?.listProviders==='function','model_unavailable');check(ctx.llm.listProviders().some(row=>row.id===route.provider),'model_unavailable');}
 async function select(request={},catalog=false){
  const signal=combine(request.signal);signal.throwIfAborted();cap();effort();
  if(pins.has(request.modelOverride)){
   const pin=pins.get(request.modelOverride);check(pin.stamp===stamp(),'model_changed');available(pin.route);return request.modelOverride;
  }
  const fixed=settings().extractionModel;
  let selected=fixed??request.modelOverride,source=fixed!==undefined?'fixed':'override';
  if(selected===undefined){
   const agent=request.sessionId?ctx?.agents?.get(request.sessionId):undefined;
   if(agent && agent.session?.id===request.sessionId && (catalog ||
     (request.workspaceId && workspaceForSession(ctx.workspaceRegistry,request.sessionId)?.id===request.workspaceId)))selected=agent.model.current();
   if(selected==null){selected=ctx?.agentDefaultModel?.currentSelection();source='dsh-default';}else source='session';
  }
  available(selected);const route=detached(selected);if(route.stop)Object.freeze(route.stop);Object.freeze(route);
  pins.set(route,{route,source,stamp:stamp()});return route;
 }
 const resolve=request=>select(request);
 async function resolveForCatalog({sessionId,signal}={}){
  const route=await select({sessionId,signal},true);
  return {provider:route.provider,model:route.model,source:pins.get(route).source};
 }
 async function catalog(query={}){
  const signal=combine(query.signal);signal.throwIfAborted();check(ctx?.llm,'model_unavailable');
  const providers=ctx.llm.listProviders().filter(row=>!query.provider||row.id===query.provider),result=[];
  for(const provider of providers){const models=await abortable(signal,()=>ctx.llm.listModels(provider.id));for(const model of models)result.push({provider:provider.id,model:model.id,name:model.name});}
  signal.throwIfAborted();return result;
 }
 return Object.freeze({catalog,resolve,resolveForCatalog});
}
