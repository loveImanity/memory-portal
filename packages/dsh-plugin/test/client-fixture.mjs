// Synthetic slot/hook harness for the shipped bundle; no DOM or substitute app.
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import vm from 'node:vm';

const artifact=new URL('../client/bundle.js',import.meta.url);
export function mountClient(pick,props,{timers}={}){
 let descriptor,index=0,instance,tree,dirty=false;
 const instances=new Map();
 const react={
  createElement:(type,props,...children)=>({type,props:props??{},children:children.flat(Infinity)}),
  useState(initial){const hooks=instance.hooks,i=index++;if(!(i in hooks))hooks[i]=typeof initial==='function'?initial():initial;return [hooks[i],v=>{const value=typeof v==='function'?v(hooks[i]):v;if(!Object.is(value,hooks[i])){hooks[i]=value;dirty=true;}}];},
  useRef:initial=>instance.hooks[index++]??={current:initial},
  useEffect(fn,deps){const i=index++,old=instance.hooks[i];if(!old||!deps||!old.deps||deps.length!==old.deps.length||deps.some((dep,j)=>!Object.is(dep,old.deps[j])))instance.hooks[i]={deps,pending:fn,cleanup:old?.cleanup};},
  useSyncExternalStore(subscribe,getSnapshot){const [,update]=react.useState(getSnapshot);react.useEffect(()=>subscribe(()=>update(getSnapshot())),[subscribe,getSnapshot]);return getSnapshot();},
 };
 assert.ok(existsSync(artifact),'native client bundle is missing');
 vm.runInNewContext(readFileSync(artifact,'utf8'),{window:{__ModuleLoader__:{load(value){descriptor=value;}}},AbortController,AbortSignal,URL,console,crypto:globalThis.crypto,...(timers??{setTimeout:(fn,ms)=>setTimeout(fn,ms).unref(),clearTimeout})});
 const client=descriptor.factory(name=>{assert.equal(name,'react');return react;});
 const component=pick(client);assert.equal(typeof component,'function','client component is missing');
 function render(next=props){
  props=next;dirty=false;const seen=new Set();
  function resolve(node,path){
   if(!node||typeof node!=='object')return node;
   if(typeof node.type==='function'){
    const key=JSON.stringify([path,node.type.name,node.props.key]);seen.add(key);
    instance=instances.get(key)??{hooks:[]};instances.set(key,instance);index=0;
    return resolve(node.type(node.props),`${path}/${key}`);
   }
   return {...node,children:node.children.map((x,i)=>resolve(x,`${path}/${x?.props?.key??i}`))};
  }
  tree=resolve(react.createElement(component,props),'root');
  for(const [key,old] of instances)if(!seen.has(key)){for(const hook of old.hooks)hook?.cleanup?.();instances.delete(key);}
  for(const value of instances.values())for(const hook of value.hooks)if(hook?.pending){hook.cleanup?.();hook.cleanup=hook.pending();delete hook.pending;}
  return tree;
 }
 function unmount(){for(const value of instances.values())for(const hook of value.hooks)hook?.cleanup?.();instances.clear();tree=null;}
 render();return {render,unmount,async ready(){for(let i=0;i<8;i++){await new Promise(r=>setImmediate(r));render();if(i>0&&!dirty)return tree;}return tree;},get tree(){return tree;},client};
}
export function all(node,p){return !node||typeof node!=='object'?[]:[...(p(node)?[node]:[]),...node.children.flatMap(x=>all(x,p))];}
export function text(node){return typeof node==='string'||typeof node==='number'?String(node):node?.children?.map(text).join(' ')??'';}
export const button=(v,label)=>all(v.tree,x=>x.type==='button'&&text(x)===label)[0];
export const control=(v,label,type='input')=>all(v.tree,x=>x.type===type&&x.props['aria-label']===label)[0];
export const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
export const clone=value=>JSON.parse(JSON.stringify(value));
