import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as lifecycle from '../src/memory-lifecycle.mjs';

test('legacy createMemoryLifecycle is retired; v4 sync helpers remain active', () => {
  assert.equal(Object.hasOwn(lifecycle, 'createMemoryLifecycle'), false);
  assert.equal(typeof lifecycle.teamBindingFor, 'function');
  assert.equal(typeof lifecycle.teamClientFor, 'function');
  assert.equal(typeof lifecycle.resolveSyncTarget, 'function');
});

test('teamBindingFor and resolveSyncTarget enforce /v4 endpoints and contributeRemote policy', async t => {
  const path = mkdtempSync(join(tmpdir(), 'portal-lifecycle-v4-'));
  t.after(() => rmSync(path, {recursive: true, force: true}));
  const wsId = 'native';
  const config = {
    enabled: true,
    teamEndpoint: 'https://team.example.invalid/v4',
    username: 'alice',
    lookupWorkspace: key => (key === wsId ? {id:wsId} : undefined),
    teamCredentials: {existing: async () => 'synthetic-token-1234567890'},
    workspaces: {[wsId]: {projectId: 'api', contributeRemote: false}},
  };
  const binding = lifecycle.teamBindingFor(config, wsId);
  assert.equal(binding.mapping.endpoint, 'https://team.example.invalid/v4');
  assert.equal(binding.mapping.teamId, 'default');
  assert.throws(() => lifecycle.teamBindingFor({...config, teamEndpoint: 'https://team.example.invalid/v3'}, wsId), {code: 'invalid_endpoint'});
  const target = lifecycle.resolveSyncTarget(config, wsId, {actorId: 's1'});
  assert.ok(target);
  assert.equal(target.contributeRemote, false);
  assert.equal(target.writable, true);
  assert.equal(lifecycle.resolveSyncTarget({...config, teamEndpoint: 'https://team.example.invalid/v3'}, wsId), null);
});
