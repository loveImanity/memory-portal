import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';

const bin = fileURLToPath(new URL('../bin/team-server.mjs', import.meta.url));
function start(t, config, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'membridge-cli-'));
  const filename = join(dir, 'server.json');
  writeFileSync(filename, JSON.stringify({...config, dataDir: join(dir, 'data')}));
  const child = spawn(process.execPath, [bin, filename], {env: {...process.env, ...env}, stdio: ['ignore', 'pipe', 'pipe']});
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    rmSync(dir, {recursive: true, force: true});
  });
  return {child, filename, config: {...config, dataDir: join(dir, 'data')}, output: () => ({stdout, stderr})};
}
async function listening(child) {
  return new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => reject(new Error('CLI startup timeout')), 10000);
    child.once('exit', code => { clearTimeout(timer); reject(new Error('CLI exited ' + code)); });
    child.stdout.on('data', chunk => {
      text += chunk;
      const line = text.split('\n').find(line => line.startsWith('{'));
      if (line) {
        try {
          const value = JSON.parse(line);
          clearTimeout(timer);
          resolve(value);
        } catch {}
      }
    });
  });
}

const token = 'cli-identity-token-1234567890';
const config = {host: '127.0.0.1', port: 0, tokenEnvs: ['MEMBRIDGE_TEST_ALICE_TOKEN']};
async function request(address, path, payload, auth) {
  const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
    method: 'POST',
    headers: {...(auth && {authorization: 'Bearer ' + auth}), 'content-type': 'application/json'},
    body: JSON.stringify(payload),
  });
  return {status: response.status, body: await response.json()};
}
const facts = (address, auth = token) => request(address, '/v4', {operation: 'facts', teamId: 'acme', projectId: 'api', input: {}}, auth);

test('preview CLI uses loopback, a dedicated v4 library, no bearer and no registration', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'portal-preview-cli-'));
  const child = spawn(process.execPath, [bin, '--preview', join(dir, 'data'), '0'], {stdio: ['ignore', 'pipe', 'ignore']});
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    rmSync(dir, {recursive: true, force: true});
  });
  const address = await listening(child);
  assert.equal(address.host, '127.0.0.1');
  assert.equal(address.path, '/v4');
  assert.equal((await facts(address, null)).body.error.code, 'invalid_username');
  assert.equal((await request(address, '/v4', {operation: 'facts', teamId: 'acme', projectId: 'api', input: {}, username: 'cli-user'})).status, 200);
  assert.equal((await request(address, '/v4/register', {})).status, 403);
  assert.equal((await request(address, '/v3', {operation: 'facts', teamId: 'acme', projectId: 'api', input: {}, username: 'cli-user'})).status, 410);
});

test('CLI starts with a preissued token without any model key', async t => {
  const env = {MEMBRIDGE_TEST_ALICE_TOKEN: token, OPENAI_API_KEY: '', DEEPSEEK_API_KEY: ''};
  const run = start(t, config, env);
  const address = await listening(run.child);
  assert.equal(address.host, '127.0.0.1');
  assert.equal(address.path, '/v4');
  assert.deepEqual(await facts(address), {status: 200, body: {ok: true, revision: '0', result: {revision: '0'}}});
  assert.equal(run.output().stdout.includes(token), false);
  assert.equal(run.output().stderr.includes(token), false);
});

test('CLI rejects non-loopback binding without explicit TLS proxy acknowledgement', async t => {
  const run = start(t, {...config, host: '0.0.0.0'}, {MEMBRIDGE_TEST_ALICE_TOKEN: token});
  const [code] = await once(run.child, 'exit');
  assert.notEqual(code, 0);
  assert.match(run.output().stderr, /tls_proxy_required/);
});

test('CLI rejects a missing explicitly configured preissued token', async t => {
  const run = start(t, config, {MEMBRIDGE_TEST_ALICE_TOKEN: ''});
  const [code] = await once(run.child, 'exit');
  assert.notEqual(code, 0);
  assert.match(run.output().stderr, /invalid_tokens/);
});

test('CLI honors a closed registration switch without disabling existing tokens', async t => {
  const run = start(t, {...config, allowRegistration: false}, {MEMBRIDGE_TEST_ALICE_TOKEN: token});
  const address = await listening(run.child);
  const denied = await request(address, '/v4/register', {});
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error.code, 'registration_disabled');
  assert.equal(denied.body.error.message, '当前已关闭自动注册，请联系team-server管理员获取访问凭证');
  assert.equal((await facts(address)).status, 200);
});

const managementToken = 'cli-management-reader-1234567890';
const managementConfig = {
  origin: 'https://memory.example',
  credentials: [{
    tokenEnv: 'MEMBRIDGE_TEST_ADMIN_TOKEN',
    principalId: 'manager',
    memberships: [{teamId: 'acme', projectId: 'api', role: 'reader'}],
  }],
};
const bothEnvs = {MEMBRIDGE_TEST_ALICE_TOKEN: token, MEMBRIDGE_TEST_ADMIN_TOKEN: managementToken};

test('CLI opts into admin with separate environment-backed credentials and v4 startup output', async t => {
  const run = start(t, {...config, admin: managementConfig}, bothEnvs);
  const address = await listening(run.child);
  assert.deepEqual(address, {status: 'listening', host: '127.0.0.1', port: address.port, protocol: 'http', path: '/v4'});
  const login = await fetch(`http://127.0.0.1:${address.port}/admin/api/session`, {
    method: 'POST',
    headers: {origin: managementConfig.origin, 'content-type': 'application/json'},
    body: JSON.stringify({token: managementToken}),
  });
  assert.equal(login.status, 200);
  assert.deepEqual(await login.json(), {ok: true, result: null});
  assert.match(login.headers.get('set-cookie'), /; Secure$/);
  assert.deepEqual(await facts(address), {status: 200, body: {ok: true, revision: '0', result: {revision: '0'}}});
  assert.deepEqual(await facts(address, managementToken), {status: 401, body: {ok: false, error: {code: 'unauthorized'}}});
  assert.equal(Object.values(run.output()).some(text => text.includes(token) || text.includes(managementToken)), false);
});

test('CLI rejects missing management secrets, plaintext config, and credentials shared through env aliases', async t => {
  for (const [credentials, env, expected] of [
    [managementConfig.credentials, {...bothEnvs, MEMBRIDGE_TEST_ADMIN_TOKEN: ''}, /weak_token/],
    [[{...managementConfig.credentials[0], token: managementToken}], bothEnvs, /invalid_shape/],
    [[{...managementConfig.credentials[0], tokenEnv: config.tokenEnvs[0]}], bothEnvs, /shared_token_env/],
    [managementConfig.credentials, {...bothEnvs, MEMBRIDGE_TEST_ADMIN_TOKEN: token}, /shared_token/],
  ]) {
    const run = start(t, {...config, admin: {...managementConfig, credentials}}, env);
    const [code] = await once(run.child, 'exit');
    assert.notEqual(code, 0);
    const {stdout, stderr} = run.output();
    assert.equal(stdout, '');
    assert.match(stderr, expected);
    assert.equal(stderr.includes(token) || stderr.includes(managementToken), false);
  }
});

test('CLI --prepare-embedding respects MEMORY_PORTAL_OFFLINE=1 without reading server config', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'portal-prepare-cli-'));
  const child = spawn(process.execPath, [bin, '--prepare-embedding', join(dir, 'cache')], {
    env: {...process.env, MEMORY_PORTAL_OFFLINE: '1'},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    rmSync(dir, {recursive: true, force: true});
  });
  const [code] = await once(child, 'exit');
  assert.notEqual(code, 0);
  assert.equal(stdout, '');
  assert.match(stderr, /offline/i);
});
