import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir, userInfo} from 'node:os';
import {mkdtempSync, rmSync} from 'node:fs';
import {createTeamServer} from '../../team-server/test/support/synthetic-server.mjs';
import {TeamClient} from '../src/team-client.mjs';
import * as credentials from '../src/team-credentials.mjs';
import {createConfigurationHandler} from '../src/configuration.mjs';
import {wireProjectId} from '../src/workspace-config.mjs';

const owner = {principal: {kind: 'owner'}};
const guest = {principal: {kind: 'guest'}};
const credential = 'synthetic-credential-registered-001';

async function setup(t, allowAnonymous) {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-preview-test-'));
  const app = createTeamServer({dataDir, tokens: [credential], allowAnonymous, allowRegistration: false});
  t.after(async () => {
    await app.close();
    rmSync(dataDir, {recursive: true, force: true});
  });
  const endpoint = `http://127.0.0.1:${(await app.listen()).port}/v4`;
  const wire = [];
  let stored;
  const transport = (url, init) => {
    wire.push([new URL(url).pathname, init.headers.authorization !== undefined]);
    return fetch(url, init);
  };
  const access = credentials.createTeamAccess({
    credentials: {
      readRecord: async () => stored,
      modifyRecord: async (_, change) => {
        const next = await change(stored);
        if (next) stored = next;
      },
    },
    fetch: transport,
  });
  const entry = {options: {config: {enabled: true, teamEndpoint: endpoint, username: '配置名'}}};
  const configRequests = [];
  const rpc = createConfigurationHandler({
    entry,
    teamCredentials: access,
    teamClientFactory: options => new TeamClient({
      ...options,
      fetch: (url, init) => {
        configRequests.push(JSON.parse(init.body));
        return transport(url, init);
      },
    }),
    workspaceRegistry: {list: () => [{id: 'ws', path: dataDir, title: 'test'}]},
  });
  return {
    wire,
    access,
    endpoint,
    entry,
    configRequests,
    stored: () => stored,
    call: (op, p = {}, peer = owner) => rpc(op, p, undefined, peer),
    client: (projectId, username = 'demo') => new TeamClient({
      endpoint,
      username,
      teamId: 'default',
      projectId: wireProjectId(projectId),
      token: signal => access.ensure(endpoint, {signal}),
      fetch: transport,
    }),
  };
}

test('anonymous discovery, test, v4 upload and project listing never register, save, or transmit credentials', async t => {
  const f = await setup(t, true);
  assert.equal((await f.call('team-projects', {}, guest)).error.code, 'forbidden');
  assert.deepEqual(f.wire, []);
  assert.equal((await f.call('team-access')).value.anonymous, true);
  assert.equal((await f.call('test-team', {workspaceId: 'ws', projectId: '小组甲'})).value.configured, true);
  const client = f.client('小组甲');
  const command = {
    operationId: 'one',
    action: 'add',
    cardId: 'card-preview-1',
    payload: {
      card: {
        shareScope: 'shareable',
        kind: 'fact',
        title: 'Node 24',
        content: 'Fixture only',
        applicability: 'Testing',
        sourceType: 'user_assertion',
        createdAt: 1,
      },
      evidence: [{evidenceId: 'ev-test', sourceKind: 'user_assertion', observedAt: 1, excerpt: 'Synthetic result'}],
    },
  };
  const receipt = await client.execute(command);
  assert.equal(receipt.cardId, 'card-preview-1');
  assert.equal((await client.detail(receipt.cardId, {revision: 1})).items[0].title, 'Node 24');
  assert.equal((await client.search('', {})).items[0].isMine, true);
  assert.equal((await f.client('小组甲', '其他人').detail(receipt.cardId, {})).items[0].isMine, false);
  await f.client('second').facts();
  const opaque = wireProjectId('小组甲');
  assert.deepEqual((await f.call('team-projects')).value.projects, [opaque, 'second']);
  assert.equal(wireProjectId(opaque), opaque);
  f.entry.options.config.workspaces = {ws: {projectId: '小组甲'}};
  const projects = await f.call('team-projects');
  assert.deepEqual(projects.value.projects.sort(), ['second', '小组甲']);
  assert.deepEqual(f.configRequests.map(body => body.username), ['配置名', '配置名', '配置名']);
  assert.equal(f.stored(), undefined);
  assert(!f.wire.some(([path, bearer]) => bearer || path.endsWith('/register')));
  const n = f.wire.length;
  await f.access.existing(f.endpoint, {localOnly: true});
  assert.equal(f.wire.length, n);
});

test('credentials required: no anonymous fallback; project listing never self-registers or accepts a caller URL', async t => {
  const f = await setup(t, false);
  assert.equal((await f.call('team-projects', {endpoint: 'https://other.invalid/v4'})).error.code, 'invalid_request');
  assert.equal((await f.call('team-projects')).ok, false);
  assert(!f.wire.some(([p]) => p.endsWith('/register')));
  assert.equal((await f.call('team-access')).error.code, 'registration_disabled');
  await f.call('save-team-token', {token: credential});
  await f.client('internal').facts();
  assert.deepEqual((await f.call('team-projects')).value.projects, ['internal']);
  await f.call('save-team-token', {token: 'synthetic-credential-invalid-001'});
  const n = f.wire.length;
  await assert.rejects(f.client('internal').facts(), {code: 'unauthorized'});
  assert.deepEqual(f.wire.slice(n).filter(([p]) => p === '/v4'), [['/v4', true]]);
});

test('preview preserves the request snapshot across asynchronous access discovery', async () => {
  let sent;
  const command = {
    operationId: 'original',
    action: 'observe',
    cardId: 'first',
    payload: {evidence: [{evidenceId: 'ev-1', sourceKind: 'user_assertion', observedAt: 1, excerpt: 'x'}]},
  };
  const client = new TeamClient({
    endpoint: 'https://fixture.invalid/v4',
    teamId: 'default',
    projectId: 'test',
    username: '甲',
    token: async () => '',
    fetch: async (_, options) => {
      sent = JSON.parse(options.body);
      return Response.json({ok: true, result: {}, revision: '2'});
    },
  });
  const pending = client.execute(command);
  command.cardId = 'second';
  await pending;
  assert.equal(sent.input.cardId, 'first');
  assert.equal(sent.username, '甲');
});

test('an empty token omits the Authorization header, not a blank Bearer', async () => {
  let request;
  const c = new TeamClient({
    endpoint: 'https://fixture.invalid/v4',
    teamId: 'default',
    projectId: 'test',
    token: '',
    fetch: async (_, options) => {
      request = options;
      return Response.json({ok: true, result: {revision: '0'}, revision: '0'});
    },
  });
  assert.deepEqual(await c.facts(), {revision: '0'});
  assert.equal(Object.hasOwn(request.headers, 'authorization'), false);
  assert.equal(JSON.parse(request.body).username, userInfo().username);
});
