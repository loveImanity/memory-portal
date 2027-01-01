import test from 'node:test';
import assert from 'node:assert/strict';
import {createAuthority} from '../src/dsh/authority.mjs';
import {registryFor} from './support/registry.mjs';
export function authorityFixture(config={}) {
 const path=process.cwd(),key='native',lifetime=new AbortController(),peerAbort=new AbortController();
 Object.assign(config,{enabled:true,...config});
 const rows=[{id:'native',path,title:'Synthetic',sessionIds:['session-1']}];
 const registry=registryFor(()=>rows);
 const session={id:'session-1',header:{id:'session-1',cwd:path},inheritedEventCount:0};
 const agent={session,status:'idle',inbox:{nextTurn:[],nextStep:[]},ctx:{agents:{get:id=>id===session.id?agent:undefined},sessions:{get:id=>id===session.id?session:undefined}}};
 const peer={principal:{kind:'owner'},signal:peerAbort.signal};
 const authority=createAuthority({getConfig:()=>config,workspaceRegistry:registry,signal:lifetime.signal});
 return {authority,agent,peer,path,key,config,rows,lifetime,peerAbort,registry};
}
test('Agent read is not owner management or review authority; JSON cannot forge issued contexts',()=>{
 const f=authorityFixture(),read=f.authority.forAgent(f.agent);
 assert.equal(f.authority.assertContext(read,'read','personal').workspaceId,f.key);
 for(const value of [{kind:'owner',confirmed:true},JSON.parse(JSON.stringify(read)),{...read}])assert.throws(()=>f.authority.assertContext(value,'read','personal'),/trusted_context_required/);
 assert.throws(()=>f.authority.assertContext(read,'manage','personal'),/owner_required/);
 assert.throws(()=>f.authority.assertContext(read,'distill','personal'),/review_context_required/);
 assert.throws(()=>f.authority.forAgent(JSON.parse(JSON.stringify(f.agent))),/agent_required/);
});
test('owner native peer and lifetime are checked again; no JSON peer admission',()=>{
 const f=authorityFixture();assert.throws(()=>f.authority.forOwner({principal:{kind:'owner'}}),/owner_required/);
 const owner=f.authority.forOwner(f.peer).atWorkspace(f.key,{confirmed:true,expectedRevision:'0'});
 f.authority.assertContext(owner,'manage','personal');f.peer.principal={kind:'guest'};assert.throws(()=>f.authority.assertContext(owner,'read','personal'),/owner_required/);
});
test('writeEnabled, confirmation, exclusions and config replacement revoke grants without breaking fresh reads',()=>{
 const f=authorityFixture();let read=f.authority.forAgent(f.agent);f.config.writeEnabled=false;
 assert.throws(()=>f.authority.assertContext(read,'read','personal'),/config_changed/);
 read=f.authority.forAgent(f.agent);f.authority.assertContext(read,'read','personal');
 assert.throws(()=>f.authority.forOwner(f.peer).atWorkspace(f.key,{confirmed:true}).assert('personal','write'),/write_disabled/);
 f.config.excludedWorkspaces=[f.key];assert.throws(()=>f.authority.forAgent(f.agent),/workspace_excluded/);
 assert.throws(()=>f.authority.historyAccess(f.key,'write').assert('personal-memory-v2'),/workspace_excluded/);
});
test('personal without team succeeds; team binds registered /v4 endpoint/project and invalidates on remapping',()=>{
 const f=authorityFixture();const read=f.authority.forAgent(f.agent);read.assert('personal');assert.throws(()=>read.assert('team'),/unbound_team/);
 f.config.teamEndpoint='https://team.invalid/v3';f.config.workspaces={[f.key]:{projectId:'api'}};
 assert.throws(()=>f.authority.forAgent(f.agent).assert('team'),/invalid_endpoint/);
 f.config.teamEndpoint='https://team.invalid/v4';
 const scoped=f.authority.forAgent(f.agent);scoped.assert('team');f.config.workspaces[f.key].projectId='other';assert.throws(()=>scoped.assert('team'),/config_changed|binding_changed/);
});
test('Agent and session disposal or membership move revoke context',()=>{
 const f=authorityFixture(),read=f.authority.forAgent(f.agent);f.rows[0].sessionIds=[];assert.throws(()=>read.assert('personal'),/workspace_changed/);
 const g=authorityFixture(),ctx=g.authority.forAgent(g.agent);g.agent.ctx.agents.get=()=>undefined;assert.throws(()=>ctx.assert('personal'),/agent_required/);
 const h=authorityFixture(),context=h.authority.forAgent(h.agent);h.lifetime.abort();assert.throws(()=>context.assert('personal'),{name:'AbortError'});
});
test('legacy forReview capability is removed in favor of v4 authority.authorize',()=>{
 const f=authorityFixture();
 assert.equal(Object.hasOwn(f.authority.forAgent(f.agent),'forReview'),false);
 assert.equal(typeof f.authority.authorize,'function');
 const owner=f.authority.forOwner(f.peer).atWorkspace(f.key,{confirmed:true});
 owner.assert('personal','write');
});

test('exclusion denies Agent memory and historical writes, not authenticated owner browsing',()=>{
 const f=authorityFixture();f.config.excludedWorkspaces=[f.key];
 const owner=f.authority.forOwner(f.peer).atWorkspace(f.key);owner.assert('personal','read');f.authority.historyAccess(f.key,'read').assert('personal-memory-v2');
 assert.throws(()=>owner.assert('personal','write'),/workspace_excluded/);
});

test('history grants cannot survive membership changes or revive after observed config revocation',()=>{
 const f=authorityFixture(),grant=f.authority.historyAccess(f.key,'write');grant.assert('personal-memory-v2');f.rows[0].sessionIds=[];assert.throws(()=>grant.assert('personal-memory-v2'),/workspace_changed/);
 const g=authorityFixture(),other=g.authority.historyAccess(g.key,'read');g.config.enabled=false;assert.throws(()=>other.assert('personal-memory-v2'),/config_changed/);g.config.enabled=true;assert.throws(()=>other.assert('personal-memory-v2'),/context_revoked/);
});
test('same directory is not identity; membership is live',()=>{
 const f=authorityFixture();
 f.rows.push({...f.rows[0],id:'other',sessionIds:[]});
 const grant=f.authority.forAgent(f.agent);
 assert.equal(grant.workspaceId,'native');
 f.agent.session.header.cwd='changed';delete f.rows[0].path;grant.assert();
 f.rows[0].sessionIds=[];assert.throws(()=>grant.assert());
 assert.throws(()=>f.authority.forAgent(f.agent));
 f.rows[1].sessionIds=['session-1'];const moved=f.authority.forAgent(f.agent);
 assert.equal(moved.workspaceId,'other');f.registry.archivedSessionIds.push('session-1');assert.throws(()=>moved.assert());
});
