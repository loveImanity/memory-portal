import {randomUUID} from 'node:crypto';
import {check,digest,object} from '../domain.mjs';
import {workspaceSettings,wireProjectId} from '../workspace-config.mjs';
import {normalizeTeamEndpoint} from '../team-credentials.mjs';

const scopeFields=['workspaceId','sessionId','domain','principalId','bindingFingerprint','epoch','actorTag'];

const present=value=>typeof value==='string'&&value.length>0;
const globalPolicy=c=>digest([c.enabled===true,c.writeEnabled!==false,c.confirmWrites===true,
 c.review?.enabled!==false&&c.review?.maxPerSession!==0,c.review?.agentTeams??'pause',c.dataDir??null]);
const excluded=c=>new Set((c.excludedWorkspaces??[]));
function destination(config,row){
 if(!config.teamEndpoint||!row.projectId)return null;
 try{return digest([normalizeTeamEndpoint(config.teamEndpoint),wireProjectId(row.projectId)]);}
 catch{return null;}
}

/** Called inside the winning edit only. Keep tombstones so removal cannot restore a default epoch. */
export function nextEpochs(current,accepted){
 const previous=current.reviewEpochs,rows=previous?.workspaces??{};
 const global=present(previous?.global)&&globalPolicy(current)===globalPolicy(accepted)?previous.global:randomUUID();
 const before=excluded(current),after=excluded(accepted);
 const ids=new Set([...Object.keys(rows),...Object.keys(current.workspaces??{}),...Object.keys(accepted.workspaces??{}),...before,...after]);
 const workspaces=Object.fromEntries([...ids].map(id=>{
  const old=workspaceSettings(current.workspaces,id),next=workspaceSettings(accepted.workspaces,id);
  const prior=Object.hasOwn(rows,id)?rows[id]:undefined;
  const localChanged=before.has(id)!==after.has(id)||old.autoDistill!==next.autoDistill;
  const teamChanged=old.contributeRemote!==next.contributeRemote||destination(current,old)!==destination(accepted,next);
  return [id,{local:localChanged?randomUUID():prior?.local??digest(['default',id]),team:teamChanged?randomUUID():prior?.team??randomUUID()}];
 }));
 return {global,workspaces};
}

/** Undefined is not an epoch: require a fresh Host witness, never infer a session start. */
export function epochFor(config,workspaceId,domain){
 check(domain==='personal'||domain==='team','domain_mismatch');
 const map=config.reviewEpochs;
 if(!present(map?.global)||!object(map.workspaces))return;
 const row=Object.hasOwn(map.workspaces,workspaceId)?map.workspaces[workspaceId]:undefined;
 const local=row===undefined?digest(['default',workspaceId]):row?.local;
 if(!present(local)||(domain==='team'&&!present(row?.team)))return;
 return digest([map.global,local,domain,domain==='team'?row.team:null]);
}

export function assertScope(expected,actual){
 check(scopeFields.every(key=>present(expected?.[key])&&expected[key]===actual?.[key]),'scope_changed');
}
