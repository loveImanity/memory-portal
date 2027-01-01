import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createConfigurationHandler} from '../src/configuration.mjs';
import {teamBindingFor, resolveSyncTarget} from '../src/memory-lifecycle.mjs';
import {TeamClient} from '../src/team-client.mjs';

function fixture(t) {
  const path = mkdtempSync(join(tmpdir(), 'review-scope-'));
  const id = 'native';
  t.after(() => rmSync(path, {recursive: true, force: true}));
  return {
    path,
    id,
    config: {
      enabled: true,
      dataDir: path,
      teamEndpoint: 'https://example.invalid/v4',
      username: 'alice',
      workspaces: {[id]: {projectId: 'demo'}},
    },
  };
}

test('actual dispatch checks the fetched credential before transport', async () => {
  let sent = 0;
  const client = new TeamClient({
    endpoint: 'https://example.invalid/v4',
    projectId: 'demo',
    teamId: 'default',
    token: async () => 'b'.repeat(24),
    assertActor: ({token}) => {
      if (token !== 'a'.repeat(24)) throw Error('actor_changed');
    },
    fetch: () => {
      sent++;
      return Response.json({ok: true, revision: '1', result: {revision: '1'}});
    },
  });
  await assert.rejects(client.facts(), /actor_changed/);
  assert.equal(sent, 0);
});

test('toggle vs reload: private epochs follow successful Host CAS only', async t => {
  const {path, id, config} = fixture(t);
  const entry = {options: {config}};
  const handler = createConfigurationHandler({
    entry,
    environment: {DSH_HOME: path},
    workspaceRegistry: {list: () => [{path, id: 'native', title: 'test'}]},
    configEditor: {async edit(_, change) { entry.options.config = change(entry.options.config); }},
  });
  const call = (op, payload = {}) => handler(op, payload, undefined, {principal: {kind: 'owner'}});
  const save = async patch => {
    const {revision, config: currentCfg} = (await call('bootstrap')).value;
    return call('save', {revision, config: {...currentCfg, ...patch}});
  };
  const stale = (await call('bootstrap')).value.revision;
  assert.equal(config.reviewEpochs, undefined);
  const saved = await save({});
  assert.equal(saved.ok, true);
  assert.ok(entry.options.config.reviewEpochs);
  const {epochFor} = await import('../src/review/scope.mjs');
  assert.equal(epochFor(config, id, 'personal'), undefined);
  const current = () => entry.options.config;
  const epoch = (domain = 'personal', key = id) => epochFor(current(), key, domain);
  const first = epoch();
  assert.ok(first);
  assert.equal(epochFor(structuredClone(current()), id, 'personal'), first);
  assert.equal(JSON.stringify([saved, await call('bootstrap')]).includes('reviewEpochs'), false);
  assert.equal((await save({reviewEpochs: {}})).error.code, 'invalid_configuration');
  assert.equal((await call('save', {revision: stale, config: {enabled: false}})).error.code, 'config_conflict');
  assert.equal(epoch(), first);
  await save({originalTool: true});
  assert.equal(epoch(), first);
  const team = epoch('team');
  const other = epoch('personal', 'other');
  await save({workspaces: {[id]: {projectId: 'new'}}});
  assert.notEqual(epoch('team'), team);
  assert.equal(epoch(), first);
  await save({excludedWorkspaces: [id]});
  await save({excludedWorkspaces: []});
  assert.notEqual(epoch(), first);
  assert.equal(epoch('personal', 'other'), other);
  const prior = epoch();
  await save({enabled: false});
  await save({enabled: true});
  assert.notEqual(epoch(), prior);
});

test('v4 teamBindingFor, resolveSyncTarget, and assertScope reject remapping and legacy /v3 endpoints', async t => {
  const {path, id, config} = fixture(t);
  let token = 'a'.repeat(24);
  const enriched = {
    ...config,
    lookupWorkspace: key => (key === id ? {id} : undefined),
    teamCredentials: {existing: async () => token},
  };
  const {bindingFingerprint, mapping} = teamBindingFor(enriched, id);
  assert.equal(mapping.endpoint, 'https://example.invalid/v4');
  assert.throws(() => teamBindingFor({...enriched, teamEndpoint: 'https://example.invalid/v3'}, id), /invalid_endpoint/);
  assert.throws(() => teamBindingFor({...enriched, workspaces: {[id]: {projectId: 'other'}}}, id, bindingFingerprint), /binding_changed/);

  const target = resolveSyncTarget(enriched, id, {generation: 'g1', bindingFingerprint});
  assert.ok(target);
  assert.equal(target.endpoint, 'https://example.invalid/v4');
  assert.equal(resolveSyncTarget({...enriched, workspaces: {[id]: {projectId: 'other'}}}, id, {bindingFingerprint}), null);

  const {assertScope} = await import('../src/review/scope.mjs');
  const scopeA = {workspaceId: id, sessionId: 's1', domain: 'team', epoch: 'e1', bindingFingerprint, principalId: 'p1', actorTag: 't1'};
  assertScope(scopeA, {...scopeA});
  assert.throws(() => assertScope(scopeA, {...scopeA, actorTag: 't2'}));
  assert.throws(() => assertScope(scopeA, {...scopeA, bindingFingerprint: 'changed'}));

  token = 'b'.repeat(24);
  let sent = 0;
  const client = new TeamClient({
    ...mapping,
    username: config.username,
    token: async () => token,
    assertActor: ({token: currentToken}) => {
      if (currentToken !== 'a'.repeat(24)) throw Error('actor_changed');
    },
    fetch: () => {
      sent++;
      return Response.json({ok: true, revision: '1', result: {revision: '1'}});
    },
  });
  await assert.rejects(client.facts(), /actor_changed/);
  assert.equal(sent, 0);
});
