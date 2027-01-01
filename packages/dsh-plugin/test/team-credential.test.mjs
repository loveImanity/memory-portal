import {test} from 'node:test';
import assert from 'node:assert/strict';
import {userInfo} from 'node:os';
import {resolve} from 'node:path';
import {createTeamAccess, createTeamCredentials, normalizeTeamEndpoint, resolveUsername} from '../src/team-credentials.mjs';
import {TeamClient} from '../src/team-client.mjs';
import {createConfigurationHandler} from '../src/configuration.mjs';
import {teamOriginCandidates} from '../src/origin.mjs';

const endpoint = 'https://team.example/v4';
const other = 'https://other.example/v4';
const token = 'synthetic-registration-token-123456';
function storage() {
  let item;
  return {
    readRecord: async key => { assert.equal(key, 'memory-portal/team-access'); return item; },
    modifyRecord: async (key, change) => { assert.equal(key, 'memory-portal/team-access'); const next = await change(item); if (next !== undefined) item = next; },
  };
}
function registerResult() {
  return Response.json({ok: true, token}, {status: 201});
}

test('a mismatched username never reaches the origin lookup and a matching name is only a candidate', () => {
  const input = {evidence: [{id: 'remote', username: 'other'}, {id: 'local', username: 'sy'}, {id: 'absent'}]};
  assert.deepEqual(teamOriginCandidates(input, 'sy'), ['local']);
  assert.deepEqual(teamOriginCandidates(input, 'absent'), []);
});

test('endpoint normalization accepts /v4 and rejects /v3', () => {
  assert.equal(normalizeTeamEndpoint(endpoint), endpoint);
  assert.throws(() => normalizeTeamEndpoint('https://team.example/v3'), {code: 'invalid_endpoint'});
  assert.throws(() => normalizeTeamEndpoint('http://team.example/v4'), {code: 'insecure_endpoint'});
});

test('owner settings report automatic registration status and disabled guidance for the saved address only', async () => {
  const owner = {principal: {kind: 'owner'}};
  const guest = {principal: {kind: 'guest'}};
  const credentials = storage();
  let responses = 0;
  const teamCredentials = createTeamCredentials({
    credentials,
    fetch: async () => ++responses === 1
      ? Response.json({ok: false, error: {code: 'registration_disabled'}}, {status: 403})
      : registerResult(),
  });
  const entry = {options: {config: {enabled: true, teamEndpoint: endpoint}}};
  const rpc = createConfigurationHandler({entry, teamCredentials, environment: {DSH_HOME: resolve('synthetic-home')}});
  const boot = await rpc('bootstrap', {}, undefined, owner);
  assert.equal(boot.value.defaults.username, userInfo().username);
  assert.equal(boot.value.config.teamEndpoint, endpoint);
  assert.equal(await rpc('team-access', {}, undefined, guest).then(r => r.error.code), 'forbidden');
  assert.equal(await rpc('team-access', {endpoint: other}, undefined, owner).then(r => r.error.code), 'invalid_request');
  const denied = await rpc('team-access', {}, undefined, owner);
  assert.deepEqual(denied.error, {code: 'registration_disabled', message: '当前已关闭自动注册，请联系team-server管理员获取访问凭证', details: {}});
  const saved = await rpc('save-team-token', {token}, undefined, owner);
  assert.deepEqual(saved, {ok: true, value: {configured: true}});
  assert.equal(JSON.stringify(saved).includes(token), false);
  assert.deepEqual(await rpc('team-access', {}, undefined, owner), {ok: true, value: {configured: true}});
  assert.equal(responses, 1);
});

test('team transport sends the global credential without a principal and does not retry authentication failures', async () => {
  let calls = 0;
  const client = new TeamClient({
    endpoint,
    teamId: 'team',
    projectId: 'web',
    token: async () => token,
    fetch: async (url, init) => {
      calls++;
      assert.equal(url, endpoint);
      assert.equal(init.headers.authorization, `Bearer ${token}`);
      assert.deepEqual(JSON.parse(init.body), {teamId: 'team', projectId: 'web', operation: 'facts', input: {}});
      return Response.json({ok: false, error: {code: 'unauthorized'}}, {status: 401});
    },
  });
  await assert.rejects(client.facts(), {code: 'unauthorized', status: 401});
  assert.equal(calls, 1);
  await assert.rejects(client.execute({operationId: 'old', action: 'correct', cardId: 'c1', payload: {}}), {code: 'invalid_operation'});
  await assert.rejects(client.execute({operationId: 'old', action: 'block', cardId: 'c1', payload: {}}), {code: 'invalid_operation'});
  assert.equal(calls, 1);
});

test('defaults username to the Host OS account and retains an explicit value', () => {
  assert.equal(resolveUsername(), userInfo().username);
  assert.equal(resolveUsername('other-local'), 'other-local');
});

test('parallel requests use one registration and store one endpoint-bound credential', async () => {
  const credentials = storage();
  let calls = 0;
  const team = createTeamCredentials({
    credentials,
    fetch: async (url, init) => {
      calls++;
      assert.equal(url, 'https://team.example/v4/register');
      assert.equal(init.headers.authorization, undefined);
      assert.equal(init.redirect, 'error');
      return registerResult();
    },
  });
  assert.deepEqual(await Promise.all([team.ensure(endpoint), team.ensure(endpoint)]), [token, token]);
  assert.equal(await createTeamCredentials({credentials, fetch: () => assert.fail('must not register again')}).ensure(endpoint), token);
  assert.deepEqual(await team.status(endpoint), {configured: true});
  assert.deepEqual(await team.status(other), {configured: false});
  assert.equal(calls, 1);
});

test('disabled registration returns safe exact user guidance without storing a token', async () => {
  const credentials = storage();
  const team = createTeamCredentials({
    credentials,
    fetch: async () => Response.json({ok: false, error: {code: 'registration_disabled', message: 'arbitrary network input'}}, {status: 403}),
  });
  await assert.rejects(team.ensure(endpoint), {code: 'registration_disabled', message: '当前已关闭自动注册，请联系team-server管理员获取访问凭证'});
  assert.deepEqual(await team.status(endpoint), {configured: false});
  await team.save(endpoint, token);
  assert.equal(await team.ensure(endpoint), token);
});

test('saving a token clears anonymous endpoint cache and never gives it to another endpoint', async () => {
  const credentials = storage();
  const access = createTeamAccess({
    credentials,
    fetch: async url => {
      if (url === `${endpoint}/access`) return Response.json({ok: true, anonymous: true});
      if (url === `${other}/access`) return Response.json({ok: true, anonymous: false});
      if (url === `${other}/register`) return Response.json({ok: true, token: 'different-host-generated-token'}, {status: 201});
      return Response.json({ok: false, error: {code: 'not_found'}}, {status: 404});
    },
  });
  assert.equal(await access.ensure(endpoint), '');
  assert.equal(await access.existing(endpoint), '');
  await access.save(endpoint, token);
  assert.equal(await access.existing(endpoint, {localOnly: true}), token);
  assert.equal(await access.ensure(other), 'different-host-generated-token');
  assert.deepEqual(await access.status(endpoint), {configured: false});
});

test('createTeamAccess rejects non-200 /v4/access responses instead of falling back to older v3', async () => {
  const credentials = storage();
  const access = createTeamAccess({
    credentials,
    fetch: async () => new Response('missing', {status: 404}),
  });
  await assert.rejects(access.ensure(endpoint), {code: 'connection_failed'});
});
