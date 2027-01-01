import {test} from 'node:test';
import assert from 'node:assert/strict';
import {TeamClient} from '../src/team-client.mjs';

const token = 'synthetic-testing-token-12345';

test('client forbids insecure remote HTTP, credentials in URL, legacy /v3 endpoints, and redirects', async () => {
  assert.throws(() => new TeamClient({endpoint: 'http://example.org/v4', token, teamId: 'a', projectId: 'b'}), /insecure_endpoint/);
  assert.throws(() => new TeamClient({endpoint: 'https://user:pw@example.org/v4', token, teamId: 'a', projectId: 'b'}), /invalid_endpoint/);
  assert.throws(() => new TeamClient({endpoint: 'http://127.0.0.1:43127/v3', token, teamId: 'a', projectId: 'b'}), /invalid_endpoint/);
  const endpoint = 'http://127.0.0.1:43127/v4';
  const c = new TeamClient({
    endpoint,
    token,
    teamId: 'a',
    projectId: 'b',
    fetch: async (_url, init) => {
      assert.equal(init.redirect, 'error');
      return new Response('', {status: 302, headers: {location: 'https://example.invalid'}});
    },
  });
  await assert.rejects(() => c.search(''), /remote_http_302/);
});
