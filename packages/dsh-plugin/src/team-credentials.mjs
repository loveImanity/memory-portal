import {userInfo} from 'node:os';
import {AsyncLocalStorage} from 'node:async_hooks';
import {boundedJson} from './model.mjs';
import {MemoryError,check,noSecrets} from './domain.mjs';

export const REGISTRATION_DISABLED='当前已关闭自动注册，请联系team-server管理员获取访问凭证';
// Public CredentialKey wire format; never adopt another plugin's record.
const KEY='memory-portal/team-access';
export const validTeamToken=value=>typeof value==='string'&&/^[A-Za-z0-9._~-]{20,256}$/u.test(value);
export function resolveUsername(value){
 const username=value===undefined?userInfo().username:value;
 check(typeof username==='string'&&username.length>0&&username.length<=128&&username.trim()===username&&!/[\p{Cc}\p{Cf}]/u.test(username),'invalid_username');
 noSecrets(username);return username;
}
export function normalizeTeamEndpoint(value){
 let url;try{url=new URL(value);}catch{throw new MemoryError('invalid_endpoint');}
 check(!url.username&&!url.password&&!url.hash&&!url.search&&url.pathname==='/v4','invalid_endpoint');
 check(url.protocol==='https:'||(url.protocol==='http:'&&['127.0.0.1','[::1]'].includes(url.hostname)),'insecure_endpoint');
 return url.href;
}
async function register(endpoint,transport,signal,onDispatch){
 const deadline=AbortSignal.timeout(5000),combined=signal?AbortSignal.any([signal,deadline]):deadline;
 let response;
 try{
  combined.throwIfAborted();
  onDispatch?.();response=await transport(endpoint+'/register',{method:'POST',headers:{'content-type':'application/json'},body:'{}',redirect:'error',signal:combined});
  combined.throwIfAborted();
 }catch{throw new MemoryError(combined.aborted?'request_aborted':'transport_unknown');}
 const parsed=await boundedJson(response,4096);
 combined.throwIfAborted();
 if(response.status===403&&parsed?.error?.code==='registration_disabled'){
  const error=new MemoryError('registration_disabled');error.message=REGISTRATION_DISABLED;throw error;
 }
 if(response.status===429)throw new MemoryError('registration_rate_limit');
 check(response.status===201&&parsed?.ok===true&&validTeamToken(parsed.token),'registration_failed');
 return parsed.token;
}
/** Native runtime adapter. A capability probe carries no project, user, or credential.
 * Only the explicit v4 response can select anonymous mode. Authentication failures
 * on data requests are never retried using a different identity. */
export function createTeamAccess({credentials,fetch:transport=globalThis.fetch,signal}={}){
 const secured=createTeamCredentials({credentials,fetch:transport,signal});
 let openEndpoint;
 async function anonymous(value,options={}){
  const endpoint=normalizeTeamEndpoint(value);
  // Personal coverage is local-only. This hint never authorizes an actual request.
  if(options.localOnly)return openEndpoint===endpoint;
  const active=AbortSignal.any([signal,options.signal,AbortSignal.timeout(3500)].filter(Boolean));
  const guard=async()=>{active.throwIfAborted();await options.authorize?.();active.throwIfAborted();};
  await guard();let response;
  try{response=await transport(endpoint+'/access',{method:'POST',headers:{'content-type':'application/json'},body:'{}',signal:active,redirect:'error'});}
  catch{throw new MemoryError(active.aborted?'request_aborted':'transport_unknown');}
  await guard();
  check(response.status===200,'connection_failed');const result=await boundedJson(response,1024);
  check(result?.ok===true&&typeof result.anonymous==='boolean','invalid_response');
  const open=result.anonymous;
  await guard();openEndpoint=open?endpoint:undefined;return open;
 }
 return {...secured,
  async save(value,token,options){openEndpoint=undefined;return secured.save(value,token,options);},
  async existing(value,options){return await anonymous(value,options)?'':secured.existing(value,options);},
  async provision(value,options){return await anonymous(value,options)?{anonymous:true,token:'',committed:false}:secured.provision(value,options);},
  async ensure(value,options){return await anonymous(value,options)?'':secured.ensure(value,options);}
 };
}
export function createTeamCredentials({credentials,fetch:transport=globalThis.fetch,signal}={}){
 function store(){const service=typeof credentials==='function'?credentials():credentials;check(service&&typeof service.readRecord==='function'&&typeof service.modifyRecord==='function','team_credentials_unavailable');return service;}
 function tokenFor(record,endpoint){const payload=record?.payload;return record?.kind==='grant'&&payload?.endpoint===endpoint&&validTeamToken(payload.token)?payload.token:undefined;}
 const record=(endpoint,token)=>({kind:'grant',payload:{endpoint,token}});
 const identity=value=>value?.[Symbol.for('cordis.original')]??value;
 const notificationOrigin=new AsyncLocalStorage();
 function admission(options={}){
  const provider=store(),active=AbortSignal.any([signal,options.signal,AbortSignal.timeout(6500)].filter(Boolean));
  const refusals=new Set(),refused=error=>{refusals.add(error);return error;};
  const guard=async()=>{try{check(!active.aborted,'request_aborted');await options.authorize?.();check(!active.aborted,'request_aborted');check(identity(store())===identity(provider),'team_credentials_unavailable');}catch(error){throw refused(error);}};
  const wait=async run=>{await guard();let abort;try{const stopped=new Promise((_,reject)=>{abort=()=>reject(refused(new MemoryError('request_aborted')));active.addEventListener('abort',abort,{once:true});});const value=await Promise.race([stopped,Promise.resolve().then(()=>{check(!active.aborted,'request_aborted');return run();})]);await guard();return value;}finally{active.removeEventListener('abort',abort);}};
  // Before callback admission cancellation is reversible. Once a record was handed to the
  // native provider, await its definite outcome rather than reporting a committed write as cancelled.
  const mutate=async(change,initializing=false)=>{await guard();let admitted=false,abort;
   const notification={initialization:false};
   try{return await new Promise((resolve,reject)=>{
    abort=()=>{if(!admitted)reject(refused(new MemoryError('request_aborted')));};active.addEventListener('abort',abort,{once:true});if(active.aborted)abort();
    Promise.resolve().then(async()=>{await guard();return notificationOrigin.run(notification,()=>provider.modifyRecord(KEY,async current=>{
     await guard();const next=await change(current,guard,active);await guard();
     if(next!==undefined){admitted=true;notification.initialization=initializing&&current===undefined;}
     return next;
    }));}).then(resolve,reject);
   });}finally{notification.initialization=false;active.removeEventListener('abort',abort);}
  };
  return {guard,wait,mutate,active,wasRefused:error=>refusals.has(error),read:endpoint=>wait(()=>provider.readRecord(KEY)).then(value=>tokenFor(value,endpoint))};
 }
 const pending=new Map(),failures=new Map();
 async function provision(value,options){
  const endpoint=normalizeTeamEndpoint(value),access=admission(options);
  for(;;){
   const existing=await access.read(endpoint);if(existing)return {token:existing,committed:false};
   const shared=pending.get(endpoint);
   if(shared){
    try{return await access.wait(()=>shared.promise);}
    catch(error){await access.guard();if(!shared.retryableAdmission)throw shared.endpointFailure??error;if(pending.get(endpoint)===shared)pending.delete(endpoint);continue;}
   }
   const failed=failures.get(endpoint);if(failed&&performance.now()<failed.until)throw failed.error;
   const attempt={dispatched:false,retryableAdmission:false,promise:undefined};
   attempt.promise=(async()=>{
    try{
     let token,committed=false;
     await access.mutate(async(current,guard,active)=>{
      token=tokenFor(current,endpoint);if(token)return;
      await guard();token=await register(endpoint,transport,active,()=>{attempt.dispatched=true;});await guard();committed=true;return record(endpoint,token);
     },true);
     check(validTeamToken(token),'registration_failed');failures.delete(endpoint);return {token,committed};
    }catch(error){
     // Only the caller's own admission origin can release a pre-POST slot; error names are not authority.
     attempt.retryableAdmission=!attempt.dispatched&&access.wasRefused(error);
     if(attempt.dispatched){
      // Once POST began, cancellation/authorization loss cannot prove that remote registration did not happen.
      attempt.endpointFailure=error instanceof MemoryError&&!access.active.aborted&&!access.wasRefused(error)?error:new MemoryError('transport_unknown');
      failures.clear();failures.set(endpoint,{error:attempt.endpointFailure,until:performance.now()+5000});
     }
     throw error;
    }
   })();
   pending.set(endpoint,attempt);
   try{return await attempt.promise;}finally{if(pending.get(endpoint)===attempt)pending.delete(endpoint);}
  }
 }
 return {
  // Consume exactly one native notification, not descendant operations inheriting this ALS store.
  isOwnInitializationNotification(key){const origin=notificationOrigin.getStore();if(key!==KEY||origin?.initialization!==true)return false;origin.initialization=false;return true;},
  async status(value,options){const endpoint=normalizeTeamEndpoint(value);return {configured:!!await admission(options).read(endpoint)};},
  async existing(value,options){const endpoint=normalizeTeamEndpoint(value),token=await admission(options).read(endpoint);check(token,'team_credentials_unavailable');return token;},
  async save(value,token,options){const endpoint=normalizeTeamEndpoint(value);check(validTeamToken(token),'invalid_token');await admission(options).mutate(()=>record(endpoint,token));failures.delete(endpoint);return {committed:true};},
  provision,
  async ensure(value,options){return (await provision(value,options)).token;}
 };
}
