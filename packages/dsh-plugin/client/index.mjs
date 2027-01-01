import {createElement as h,useRef,useSyncExternalStore} from 'react';
import {createConfigurationPage,configurationLocales} from './configuration.mjs';
import {Workbench,MemoryView} from './workbench.mjs';
import {HistoryPanel,HistoryOverview} from './history.mjs';
import {ReviewStatus} from './review-status.mjs';

export const inject=['slots','locale','connection'];
export const portalComponents={Workbench,MemoryView,HistoryPanel,HistoryOverview,ReviewStatus,configurationLocales};
const panel='memory-portal';

function PortalIcon({size=20,active=false}){
 return h('svg',{viewBox:'0 0 24 24',width:size,height:size,fill:'none',stroke:'currentColor',strokeWidth:active?2:1.65,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true,focusable:'false'},
  h('path',{d:'M5 5h14v14H5z M8.5 9h7 M8.5 12h7 M8.5 15h4'}));
}

const configChannel='/memory-portal-config';
const memoryChannel='/memory-portal-memory';
const lockCopy={
 en:{portalDenied:'Only the local owner can access Memory Portal.',portalScopeChanged:'Workspace or memory access changed. Recheck access to continue.',portalConnecting:'Waiting for a new DSH connection. Private data and actions are hidden.',portalChecking:'Checking current access…',portalCheckFailed:'Access could not be checked. Private data and actions remain hidden.',portalRecheck:'Recheck access'},
 zh:{portalDenied:'仅本机所有者可以访问 Memory Portal。',portalScopeChanged:'工作空间或记忆访问权限已变化。请重新检查访问权限。',portalConnecting:'正在等待新的 DSH 连接，已隐藏私有数据与操作。',portalChecking:'正在检查当前访问权限…',portalCheckFailed:'无法检查访问权限，私有数据与操作仍处于隐藏状态。',portalRecheck:'重新检查访问权限'},
};

function createPrivateAccess(connection){
 const generation=connection.generation,listeners=new Set();
 let current,serial=0,native=generation.getSnapshot(),disposed=false;
 const available=()=>native!==undefined||connection.interactions==='none';
 function rotate(mode){
  const old=current,controller=new AbortController();
  const epoch={id:++serial,mode,controller};
  if(mode==='ready'){
   const rpc=channel=>(endpoint,payload,signal)=>request(epoch,channel,endpoint,payload,signal);
   epoch.configurationRpc=rpc(configChannel);epoch.memoryRpc=rpc(memoryChannel);epoch.historyRpc=rpc('/memory-portal-history');
  }
  current=epoch;old?.controller.abort();
  for(const listener of [...listeners])listener();
 }
 function sync(){
  const next=generation.getSnapshot();
  if(next!==native){native=next;rotate(available()?'ready':'connecting');}
 }
 function check(epoch,signal){
  sync();signal.throwIfAborted();
  if(disposed||epoch!==current)throw Error('private_access_changed');
 }
 async function request(epoch,channel,endpoint,payload,callerSignal){
  const signal=callerSignal?AbortSignal.any([epoch.controller.signal,callerSignal]):epoch.controller.signal;
  check(epoch,signal);
  let result;
  try{result=await connection.rpc.call(channel,endpoint,payload,signal);}
  catch(error){
   check(epoch,signal);
   // The installed generic Web caller reports definitive admission HTTP status
   // this way. Do not reclassify timeouts, disconnects or other transport errors.
   const prefix=`transport failure for ${channel}/${endpoint}: HTTP `;
   if(error?.message===prefix+'401'||error?.message===prefix+'403')rotate('denied');
   throw error;
  }
  // Check before classifying even a denial. An obsolete request is not
  // permitted to revoke access acquired by a newer epoch or native generation.
  check(epoch,signal);
  // Application codes can originate downstream. Only the Host's explicitly
  // authored owner/scope detail may retire unrelated private state.
  const loss=result?.ok===false?result.error?.details?.accessLoss:undefined;
  if(loss==='owner'||loss==='scope'){
   rotate(loss==='owner'?'denied':'scope');
   signal.throwIfAborted();
  }
  return result;
 }
 async function recheck(){
  sync();if(disposed||!available()||!['denied','scope','unavailable'].includes(current.mode))return;
  rotate('checking');const epoch=current;
  try{
   const result=await request(epoch,configChannel,'bootstrap',{});
   if(current===epoch)rotate(result?.ok===true&&typeof result.value?.revision==='string'?'ready':'unavailable');
  }catch{if(current===epoch)rotate('unavailable');}
 }
 rotate(available()?'ready':'connecting');
 return {
  getSnapshot:()=>current,subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);},recheck,
  attach(){const unsubscribe=generation.subscribe(sync);sync();return ()=>{disposed=true;unsubscribe();current.controller.abort();listeners.clear();};},
 };
}

const ConfigBody=createConfigurationPage();
function AccessNotice({access,mode,t}){
 const key={denied:'portalDenied',scope:'portalScopeChanged',connecting:'portalConnecting',checking:'portalChecking',unavailable:'portalCheckFailed'}[mode];
 const tx=name=>t?.(name)??lockCopy.en[name];
 const canRecheck=['denied','scope','unavailable'].includes(mode);
 return h('section',{className:'mp-workbench','aria-label':'Memory Portal'},
  h('p',{role:canRecheck?'alert':'status'},tx(key)),canRecheck?h('button',{type:'button',className:'mp-button',onClick:access.recheck},tx('portalRecheck')):null);
}
function PrivateConfiguration({access,...props}){
 const epoch=useSyncExternalStore(access.subscribe,access.getSnapshot);
 return epoch.mode==='ready'?h(ConfigBody,{...props,key:epoch.id,rpc:epoch.configurationRpc}):h(AccessNotice,{access,mode:epoch.mode,t:props.t});
}
export function ConfigurationPage({access,...props}){
 return access&&props.view!=='summary'?h(PrivateConfiguration,{access,...props}):h(ConfigBody,props);
}
function PrivateWorkbench({access,...props}){
 const epoch=useSyncExternalStore(access.subscribe,access.getSnapshot);
 const tab=useRef(undefined);
 return epoch.mode==='ready'?h(Workbench,{...props,key:epoch.id,initialTab:tab.current,onTabChange:value=>{tab.current=value;},ConfigurationPage,
  configurationRpc:epoch.configurationRpc,memoryRpc:epoch.memoryRpc,historyRpc:epoch.historyRpc}):h(AccessNotice,{access,mode:epoch.mode,t:props.t});
}

export function apply(ctx){
 const access=createPrivateAccess(ctx.connection);
 ctx.effect(()=>access.attach());
 const localized=Object.fromEntries(Object.entries(configurationLocales).map(([language,dict])=>[language,{...dict,...lockCopy[language],panel,portalLanguage:language,portalTitle:'Memory Portal'}]));
 ctx.effect(()=>ctx.locale.register(panel,localized));
 const t=ctx.locale.bind(panel);
 const register=(options,component)=>ctx.effect(()=>ctx.slots.inject(options.name,()=>ctx.slots.register({...options,locale:panel},component)));
 register({name:'sidebar.panellist',id:panel,order:50,label:()=>t('portalTitle')},PortalIcon);
 register({name:'main',key:panel,inject:()=>({access,ConfigurationPage})},PrivateWorkbench);
 register({name:'plugins.row.config',key:`${panel}#${panel}`,inject:()=>({access})},ConfigurationPage);
}
