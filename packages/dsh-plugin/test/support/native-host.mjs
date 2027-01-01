import {registryFor} from './registry.mjs';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {tick} from './review.mjs';
export const owner={principal:{kind:'owner'},signal:new AbortController().signal};
export function host(t,config={}){
 const root=mkdtempSync(join(tmpdir(),'portal-plugin-')),routes=new Map(),tools=new Map(),listeners=new Map(),services={},injections=[],entry={options:{config:{...config,dataDir:join(root,'data')}}};
 function context(){const cleanup=[];return {fiber:{entry},get:k=>services[k],extend:()=>context(),effect(fn){const release=fn();if(release)cleanup.push(release);return release;},on(name,fn){if(!listeners.has(name))listeners.set(name,new Set());listeners.get(name).add(fn);const release=()=>listeners.get(name).delete(fn);cleanup.push(release);return release;},inject(keys,fn){const i={keys,fn};injections.push(i);const release=async()=>{i.dead=true;await i.scope?.dispose();};cleanup.push(release);return {dispose:release};},get connection(){return services.connection;},get tools(){return services.tools;},get workspaceRegistry(){return services.workspaceRegistry;},async dispose(){for(const release of cleanup.splice(0).reverse())await release();}};}
 const ctx=context();
 services.connection={rpc:{handle:(channel,handler)=>{assert(!routes.has(channel));routes.set(channel,handler);return async()=>routes.delete(channel);}}};services.webServer={};services.configEditor={async edit(e,change){assert.equal(e,entry);e.options.config=change(e.options.config);}};
 services.workspaceRegistry=registryFor(()=>[]);services.tools={register:def=>{tools.set(def.name,def);return ()=>tools.delete(def.name);}};
 async function settle(){for(let pass=0;pass<5;pass++){for(const i of injections){if(i.dead)continue;if(i.keys.every(k=>services[k])){if(!i.scope){i.scope=context();await i.fn(i.scope);}}else if(i.scope){await i.scope.dispose();i.scope=undefined;}}await tick();}}
 const call=(channel,endpoint,payload={},peer=owner)=>routes.get(channel)(endpoint,payload,new AbortController().signal,peer);
 t.after(async()=>{await ctx.dispose();await rm(root,{recursive:true,force:true,maxRetries:20,retryDelay:100});});return {ctx,root,routes,tools,services,entry,settle,call,listeners};
}
