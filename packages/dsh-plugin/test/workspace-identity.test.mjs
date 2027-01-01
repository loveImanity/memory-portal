import test from 'node:test';
import assert from 'node:assert/strict';
import {registryFor} from './support/registry.mjs';
import {isWorkspaceId, workspaceForSession} from '../src/workspace-identity.mjs';

test('realistic UUIDs stay opaque, paths and object keys are not IDs',()=>{
  const id='7fda349e-c775-4de3-abef-d5cdc618c07a';
  for(const invalid of ['/tmp/ws','C:\\project','..','__proto__','constructor','',null])assert.equal(isWorkspaceId(invalid),false);
  const row={id,sessionIds:['s'],get path(){throw Error('must not inspect path');}};
  assert.equal(workspaceForSession(registryFor(()=>[row]),'s')?.id,id);
});

test('missing, conflicting or archived membership fails closed',()=>{
  const rows=[{id:'a',sessionIds:['s']},{id:'b',sessionIds:['s']}];
  const registry=registryFor(()=>rows);
  assert.equal(workspaceForSession(registry,'s'),undefined);
  rows.pop();registry.archivedSessionIds.push('s');
  assert.equal(workspaceForSession(registry,'s'),undefined);
  registry.archivedSessionIds=[];registry.resolveBySession=()=>undefined;
  assert.equal(workspaceForSession(registry,'s'),undefined);
});
