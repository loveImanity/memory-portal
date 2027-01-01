import {registryFor} from './registry.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAuthority} from '../../src/dsh/authority.mjs';
export const tick=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
export function clock(){let time=0,id=0;const jobs=new Map();return {now:()=>time,setTimeout(fn,ms){jobs.set(++id,{fn,at:time+ms});return id;},clearTimeout:id=>jobs.delete(id),async advance(ms){time+=ms;for(const [id,job] of [...jobs])if(job.at<=time){jobs.delete(id);job.fn();}await tick();},async fireNext(){const [id,job]=jobs.entries().next().value; jobs.delete(id);job.fn();await tick();},set:value=>{time=value;},get size(){return jobs.size;}};}
export function native(t,{config:extra={},inherited=0,origin,parentSession}={}){
 const dir=mkdtempSync(join(tmpdir(),'portal-review-')),path=join(dir,'workspace'),workspaceId='native',signal=new AbortController(),listeners=new Map();
 const config={enabled:true,dataDir:join(dir,'data'),review:{idleMs:5000,minIntervalMs:5000},...extra};
 const session={id:'session-1',header:{id:'session-1',cwd:path,origin,parentSession},inheritedEventCount:inherited,seq:inherited};
 const agent={session,status:'idle',inbox:{nextTurn:[],nextStep:[]},model:{current:()=>({provider:'fake',model:'fake'})}};
 let present=true,flushes=0,observations=0,releases=0;
 const ctx={on(name,fn){if(!listeners.has(name))listeners.set(name,new Set());listeners.get(name).add(fn);return ()=>listeners.get(name).delete(fn);},agents:{list:()=>present?[agent]:[],get:id=>present&&id===session.id?agent:undefined},sessions:{get:id=>present&&id===session.id?session:undefined,async flush(s){if(s!==session)throw Error('wrong session');flushes++;await ctx.flushHook?.();}},sessionQuery:{async observeSession(id,{signal,projectionMode}){signal.throwIfAborted();if(id!==session.id||projectionMode!=='none')throw Error('wrong observation');observations++;return {header:session.header,cursor:session.seq-1,inheritedEventCount:inherited,get events(){throw Error('must not materialize history');},[Symbol.dispose](){releases++;}};}}};
 agent.ctx=ctx;const authority=createAuthority({getConfig:()=>config,workspaceRegistry:registryFor(()=>[{id:'native',sessionIds:[session.id]}]),signal:signal.signal});
 const emit=(name,...args)=>{for(const fn of listeners.get(name)??[])fn(...args);};
 Object.assign(session.header,{version:4,createdAt:100,isSeeded:false});
 const log=[],persistence={revision:1,pageSize:256,openCount:0,closeCount:0,
  async stat(){return {revision:String(this.revision),header:structuredClone(session.header),eventCount:log.length,sizeBytes:JSON.stringify(log).length};},
  async open(id,access){this.openCount++;return {id,access,header:structuredClone(session.header),inheritedEventCount:inherited,
   read:(offset,length)=>({events:structuredClone(log.slice(offset,offset+Math.min(length,this.pageSize)))}),close:()=>{this.closeCount++;}};}};
 const event=(type,data,opts={})=>{const e={seq:session.seq++,time:123,type,data,...opts};log.push(structuredClone(e));persistence.revision++;emit('session/event',session,e);return e;};
 let turn=0;
 const complete=(text='x'.repeat(320),options={})=>{turn++;agent.status='running';emit('agent/status',{agent,status:'running'});event('turn/start',{turn});event('user/message',{id:'msg-'+turn,role:'user',source:{kind:options.source??'user'},content:[{type:'text',text}]},{surfaceOp:'append'});if(options.assistant)event('assistant/message',{turn,step:1,message:{id:'assistant-'+turn,role:'assistant',source:{kind:'model',provider:'fake',model:'fake'},content:[{type:'text',text:options.assistant}]},stream:[]},{surfaceOp:'append'});if(options.tools)for(let i=0;i<options.tools;i++){event('tool/call',{turn,step:1,name:'read',callId:'call'+i,arguments:'{}'});event('tool/result',{turn,step:1,message:{role:'tool',toolCallId:'call'+i,source:{kind:'tool',callId:'call'+i},content:[]}},{surfaceOp:'append'});}
  const end=event('turn/end',{turn,reason:{kind:options.reason??'completed'}});agent.status='idle';emit('agent/status',{agent,status:'idle'});return end;};
 const cleanups=[];t.after(async()=>{signal.abort();for(const fn of cleanups)await fn();rmSync(dir,{recursive:true,force:true});});
 return {log,persistence,cleanup:fn=>cleanups.push(fn),dir,path,workspaceId,ctx,agent,session,authority,signal,config,emit,event,complete,remove:()=>{present=false;},stats:()=>({flushes,observations,releases,listeners:[...listeners.values()].reduce((n,s)=>n+s.size,0)})};
}
export const events=(texts=['hello'])=>[{seq:0,time:100,type:'turn/start',data:{turn:1}},...texts.map((text,i)=>({seq:i+1,time:101+i,type:'user/message',surfaceOp:'append',data:{id:'m'+i,role:'user',source:{kind:'user'},content:[{type:'text',text}]}})),{seq:texts.length+1,time:200,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}}];
