import {registryFor} from './support/registry.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMemoryHandler} from '../src/dsh/rpc.mjs';
import {createAuthority} from '../src/dsh/authority.mjs';
import {openLedger} from '../src/learning/ledger.mjs';
import {createMemoryService} from '../src/memory-service.mjs';
import {syntheticEmbedding} from './support/synthetic-embedding.mjs';

const owner = {principal: {kind: 'owner'}, signal: new AbortController().signal};

function fixture(t, {reviewHandle} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'portal-rpc-'));
  const path = join(root, 'project');
  const key = 'native';
  const config = {enabled: true, dataDir: join(root, 'data'), confirmWrites: true, writeEnabled: true};
  const registry=registryFor(()=>[{id:'native',title:'Synthetic',sessionIds:[]}]);
  const lifetime = new AbortController();
  const authority = createAuthority({getConfig: () => config, workspaceRegistry: registry, signal: lifetime.signal});
  const ledger = openLedger({dir: config.dataDir, embedding: syntheticEmbedding()});
  const service = createMemoryService({config, authority, signal: lifetime.signal, embedding: syntheticEmbedding(), ledger});
  const calls = [];
  const runtime = {
    service,
    authority,
    signal: lifetime.signal,
    reviewHandle: reviewHandle ?? {
      available: false,
      close: async () => {},
      history: async () => ({ok: false, error: {code: 'feature_unavailable', message: 'off', details: {}}}),
      status: async () => ({ok: false, error: {code: 'feature_unavailable', message: 'off', details: {}}}),
    },
    async manageOwner(args) {
      calls.push(args);
      if (args.command.action === 'visibility') {
        if (!Number.isSafeInteger(args.command.expectedStateVersion) || args.command.expectedStateVersion < 0) {
          throw Object.assign(new Error('revision_conflict'), {code: 'revision_conflict'});
        }
        const updated = ledger.setVisibility(args.command.cardId, {
          workspaceId: args.workspaceId,
          state: args.command.state,
          updatedBy: 'owner',
          expectedStateVersion: args.command.expectedStateVersion,
        });
        return {visibility: updated};
      }
      const row = ledger.db.prepare('SELECT COALESCE(SUM(c.revision), 0) + COALESCE((SELECT SUM(v.state_version) FROM visibility v WHERE v.workspace_id = ?), 0) AS rev FROM cards c WHERE c.workspace_id = ?').get(args.workspaceId, args.workspaceId);
      if (String(row?.rev ?? 0) !== args.expectedRevision) {
        throw Object.assign(new Error('revision_conflict'), {code: 'revision_conflict'});
      }
      return {feedback: 'ok'};
    },
  };
  const handler = createMemoryHandler({
    getRuntime: () => runtime,
    workspaceRegistry: registry,
    getConfig: () => config,
    signal: lifetime.signal,
    activation: () => ({state: 'active'}),
  });
  t.after(async () => {
    await service.close();
    ledger.close();
    rmSync(root, {recursive: true, force: true});
  });
  return {handler, config, key, service, ledger, calls, lifetime};
}

test('guest is rejected before runtime, registry, config or payload inspection', async () => {
  const crash = () => assert.fail('lookup before owner');
  const handler = createMemoryHandler({getRuntime: crash, workspaceRegistry: {list: crash}, getConfig: crash});
  for (const endpoint of ['catalog', 'read', 'manage', 'review-status']) {
    assert.equal((await handler(endpoint, {}, undefined, {principal: {kind: 'guest'}})).error.code, 'forbidden');
  }
});

test('review-status validates payload bounds, forwards to reviewHandle.status, and rechecks owner and runtime', async () => {
  let reads = 0;
  const empty = createMemoryHandler({getRuntime: () => { reads++; return undefined; }});
  for (const payload of [
    {workspaceId: ['a'.repeat(64)]},
    {workspaceId: {toString: () => 'a'.repeat(64)}},
    {limit: null},
    {limit: 201},
    {beforeOrder: 5},
    {beforeAttemptOrder: 5},
    {status: 'committed'},
    {state: 'committed'},
    {before: -1},
    {cursor: ''},
  ]) {
    const result = await empty('review-status', payload, undefined, owner);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'invalid_request');
  }
  assert.equal(reads, 0);

  // Disabled / missing handle returns feature_unavailable cleanly without throwing.
  assert.deepEqual(await empty('review-status', {}, undefined, owner), {
    ok: false,
    error: {code: 'feature_unavailable', message: 'feature_unavailable', details: {}},
  });

  // Forwards positional (filter, signal, peer) and rechecks owner/runtime after async status call.
  const seen = [];
  const runtime = {
    signal: new AbortController().signal,
    reviewHandle: {
      async status(filter, signal, peer) {
        seen.push({filter, signal, peer});
        return {ok: true, value: {forwarded: true, limit: filter.limit}};
      },
    },
  };
  const handler = createMemoryHandler({getRuntime: () => runtime, activation: () => ({state: 'active'})});
  const filter = {limit: 5, workspaceId: 'a'.repeat(64), sessionId: 's-1', state: 'succeeded', before: 1_700_000_000_000, cursor: 'cur-1'};
  const res = await handler('review-status', filter, undefined, owner);
  assert.deepEqual(res, {ok: true, value: {forwarded: true, limit: 5}});
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].filter, filter);
  assert.equal(seen[0].signal instanceof AbortSignal, true);
  assert.equal(seen[0].peer, owner);

  // safeFailure preserves all L1 §5 and history error codes instead of masking them as memory_unavailable.
  for (const code of [
    'invalid_scope', 'stale_fence', 'already_claimed', 'scope_changed', 'timeout',
    'budget_exhausted', 'model_output_incomplete', 'unsupported_tools', 'too_large',
    'ambiguous_source', 'invalid_source', 'remote_unavailable', 'model_unavailable',
    'model_changed', 'invalid_max_tokens', 'idempotency_conflict',
    'history_workspace_unavailable', 'history_session_unavailable',
    'history_session_changed', 'history_turn_not_found',
  ]) {
    const errHandler = createMemoryHandler({
      getRuntime: () => ({
        signal: new AbortController().signal,
        reviewHandle: {async status() { throw Object.assign(new Error(code), {code}); }},
      }),
    });
    const r = await errHandler('review-status', {}, undefined, owner);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, code);
  }

  for (const change of ['owner', 'runtime', 'abort']) {
    const peer = {principal: {kind: 'owner'}};
    const runtimeAbort = new AbortController();
    let current = {
      signal: runtimeAbort.signal,
      reviewHandle: {
        async status() {
          if (change === 'owner') peer.principal.kind = 'guest';
          else if (change === 'abort') runtimeAbort.abort();
          else current = {};
          return {ok: true, value: {}};
        },
      },
    };
    const r = await createMemoryHandler({getRuntime: () => current})('review-status', {}, undefined, peer);
    assert.equal(r.error.code, change === 'owner' ? 'forbidden' : change === 'abort' ? 'request_aborted' : 'runtime_unavailable');
  }
});

test('read serves v4 ledger and manage accepts strictly feedback or visibility', async t => {
  const f = fixture(t);
  const call = (e, p) => f.handler(e, p, undefined, owner);

  // Invalid read inputs rejected.
  for (const p of [
    {domain: 'personal-memory-v2', operation: 'search', input: {query: ''}},
    {domain: 'personal', operation: 'verify', input: {}},
    {domain: 'personal', operation: 'search', input: {query: '', workspacePath: 'x'}},
    {domain: 'personal', operation: 'search', input: {query: '', limit: 11}},
    {domain: 'personal', operation: 'search', input: {query: ''}, actor: 'owner'},
  ]) assert.equal((await call('read', p)).ok, false);

  // Legacy manage commands rejected with invalid_operation.
  for (const legacyCmd of [
    {op: 'learn', card: {}},
    {op: 'correct', cardId: 'c1', card: {}},
    {op: 'observe', cardId: 'c1'},
    {action: 'add'},
    {action: 'observe', target: 'c1'},
    {action: 'link', from: 'c1', to: 'c2'},
  ]) {
    const res = await call('manage', {domain: 'personal', workspaceId: f.key, command: legacyCmd, confirmed: true, expectedRevision: '0'});
    assert.equal(res.error?.code, 'invalid_operation', JSON.stringify(legacyCmd));
  }
  assert.equal(f.calls.length, 0);

  // Confirmation required for manage.
  assert.equal((await call('manage', {domain: 'personal', workspaceId: f.key, command: {action: 'visibility', cardId: 'c1', state: 'blocked'}, expectedRevision: '0'})).error.code, 'confirmation_required');

  // Seed one v4 card directly in ledger to test read + visibility.
  const batch = {
    workspaceId: f.key,
    actorType: 'owner',
    actorId: 'owner',
    key: {kind: 'owner', requestId: 'seed-1'},
    operations: [{
      action: 'add',
      shareScope: 'personal',
      kind: 'fact',
      title: 'Node',
      content: 'Use Node 24.',
      applicability: 'project',
      sourceType: 'user_assertion',
      evidence: [{evidenceId: 'ev-1', sourceKind: 'user_assertion', observedAt: 1, excerpt: 'Use Node 24.'}],
    }],
    summary: 'seed',
  };
  const prepared = await f.ledger.prepare(batch);
  const committed = f.ledger.commit(batch, {prepared});
  const cardId = committed.items[0].cardId;

  const r = await call('read', {domain: 'personal', workspaceId: f.key, operation: 'search', input: {query: ''}});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.value.value[0].title, 'Node');

  // Visibility action enforces expectedStateVersion CAS and hides card from normal search.
  const staleVis = await call('manage', {domain: 'personal', workspaceId: f.key, command: {action: 'visibility', cardId, state: 'blocked'}, confirmed: true, expectedRevision: '1'});
  assert.equal(staleVis.error?.code, 'revision_conflict');
  const vis = await call('manage', {domain: 'personal', workspaceId: f.key, command: {action: 'visibility', cardId, state: 'blocked', expectedStateVersion: 0}, confirmed: true, expectedRevision: '1'});
  assert.equal(vis.ok, true, JSON.stringify(vis));
  const after = await call('read', {domain: 'personal', workspaceId: f.key, operation: 'search', input: {query: ''}});
  assert.equal(after.ok, true);
  assert.equal(after.value.value.length, 0);

  // Feedback action enforces expectedRevision CAS (card rev 1 + visibility stateVersion 1 = workspace rev '2').
  const staleFb = await call('manage', {domain: 'personal', workspaceId: f.key, command: {action: 'feedback', target: cardId, verdict: 'support', comment: 'ok', evidence: []}, confirmed: true, expectedRevision: '0'});
  assert.equal(staleFb.error?.code, 'revision_conflict');
  const fb = await call('manage', {domain: 'personal', workspaceId: f.key, command: {action: 'feedback', target: cardId, verdict: 'support', comment: 'ok', evidence: []}, confirmed: true, expectedRevision: '2'});
  assert.equal(fb.ok, true, JSON.stringify(fb));
  assert.equal(f.calls.length, 4);
});

test('unknown workspace and source RPC cannot access arbitrary paths or originals', async t => {
  const f = fixture(t);
  for (const payload of [
    {domain: 'personal', workspaceId: 'unknown', operation: 'search', input: {query: ''}},
    {domain: 'personal', workspacePath: process.cwd(), operation: 'search', input: {query: ''}},
    {domain: 'personal', operation: 'source', input: {cardId: 'c', revision: 1, sourceRef: 'x'.repeat(43)}},
  ]) assert.equal((await f.handler('read', payload, undefined, owner)).ok, false);
});

test('disabled catalog remains queryable without opening stores; unknown errors sanitized', async () => {
  const handler = createMemoryHandler({getRuntime: () => undefined, activation: () => ({state: 'disabled'}), workspaceRegistry: {list: () => []}});
  assert.equal((await handler('catalog', {}, undefined, owner)).ok, true);
  const failing = createMemoryHandler({getRuntime: () => { throw Error('secret-token transcript'); }});
  const r = await failing('read', {domain: 'personal', operation: 'search', input: {query: ''}}, undefined, owner);
  assert.equal(r.ok, false);
  assert.doesNotMatch(JSON.stringify(r), /secret-token|transcript/);
});
