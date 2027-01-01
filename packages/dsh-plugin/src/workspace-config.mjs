import {createHash} from 'node:crypto';
import {isWorkspaceId} from './workspace-identity.mjs';
import {check,noSecrets} from './domain.mjs';

export const DEFAULT_TEAM_ID='default';
export const STORAGE_ID=/^[\w.-]{1,128}$/u;
const PREFIX='.mbu1-';

export function normalizeProjectId(value){
 check(typeof value==='string'&&value.length<=4096&&!/[\p{C}\p{Zl}\p{Zp}]/u.test(value),'invalid_project_id');
 const name=value.trim().normalize('NFC');
 // A v4 catalog can only return the digest, not the original Chinese name.
 if(/^\.mbu1-[0-9a-f]{64}$/u.test(name))return name;
 check([...name].length<=128&&/^[\p{L}\p{N}\p{M}_.-]+$/u.test(name)&&/[\p{L}\p{N}_.-]/u.test(name)&&!name.startsWith(PREFIX),'invalid_project_id');
 noSecrets(name);
 return name;
}

export function wireProjectId(value){
 const name=normalizeProjectId(value);
 return STORAGE_ID.test(name)?name:PREFIX+createHash('sha256').update(name,'utf8').digest('hex');
}

// Only offer a remote ID when selecting the displayed label routes back to it.
export function displayProjectId(wire){
 try{
  const name=normalizeProjectId(wire);
  if(wireProjectId(name)===wire)return name;
 }catch{/* Foreign, malformed or sensitive identifiers are not suggestions. */}
}
export function workspaceSettings(index,id){
 const row=typeof id==='string'&&Object.hasOwn(index??{},id)?index[id]:undefined;
 return {...(row?.projectId===undefined?{}:{projectId:row.projectId}),autoDistill:row?.autoDistill!==false,contributeRemote:row?.contributeRemote!==false};
}

function safeText(value){
 if(typeof value!=='string'||!value.trim()||value.length>4096||/[\u0000-\u001f]/u.test(value))return false;
 try{noSecrets(value);return true;}catch{return false;}
}

export function listConfiguredWorkspaces(registry){
 try{
  const items=new Map(),conflicts=new Set();
  for(const row of registry?.list?.()??[]){
   try{
    if(!isWorkspaceId(row.id)||!safeText(row.id))continue;
    if(items.has(row.id)){conflicts.add(row.id);continue;}
    const title=safeText(row.title)?row.title.slice(0,512):row.id;
    items.set(row.id,{nativeWorkspaceId:row.id,storageId:row.id,title});
   }catch{/* invalid registry row */}
  }
  return [...items.values()].filter(row=>!conflicts.has(row.storageId));
 }catch{return [];}
}
