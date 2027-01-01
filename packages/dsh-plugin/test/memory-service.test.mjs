import {registryFor} from './support/registry.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAuthority} from '../src/dsh/authority.mjs';
import {openLedger} from '../src/learning/ledger.mjs';
import {createMemoryService} from '../src/memory-service.mjs';
import {syntheticEmbedding} from './support/synthetic-embedding.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'portal-service-v4-'));
  const path = join(root, 'workspace');
  const key = 'native';
  const controller = new AbortController();
  const config = {enabled: true, dataDir: join(root, 'personal'), originalTool: false, excludedWorkspaces: []};
  const rows = [{id: 'native', title: 'Synthetic', path, sessionIds: ['session-1']}];
  const registry = registryFor(()=>rows);
  const agent = {session: {id: 'session-1', header: {cwd: path}, inheritedEventCount: 0}, status: 'idle', inbox: {nextTurn: [], nextStep: []}};
  agent.ctx = {agents: {get: id => (id === 'session-1' ? agent : undefined)}, sessions: {get: id => (id === 'session-1' ? agent.session : undefined)}};
  const authority = createAuthority({getConfig: () => config, workspaceRegistry: registry, signal: controller.signal});
  const embedding = syntheticEmbedding();
  const ledger = openLedger({dir: config.dataDir, embedding, clock: () => 1000});
  const service = createMemoryService({config, authority, ledger, embedding, signal: controller.signal});
  t.after(async () => {
    await service.close();
    ledger.close();
    rmSync(root, {recursive: true, force: true});
  });
  return {service, authority, ledger, agent, config, path, key, controller};
}

test('v4 createMemoryService reads from learning ledger and rejects retired manage/distill and non-public domains', async t => {
  const f = fixture(t);
  const readCtx = f.authority.forAgent(f.agent);
  assert.deepEqual(await f.service.read('personal', 'search', {query: ''}, readCtx), {
    revision: '0',
    items: [],
    nextCursor: null,
    incomplete: false,
    truncated: false,
  });
  await assert.rejects(f.service.manage('personal', 'execute', {}), {code: 'legacy_review_disabled'});
  await assert.rejects(f.service.distill({}, readCtx), {code: 'legacy_review_disabled'});
  for (const domain of ['personal-memory-v2', 'team-memory-v2', 'other', null, {}]) {
    await assert.rejects(f.service.read(domain, 'search', {query: ''}, readCtx), {code: 'domain_mismatch'});
  }
  const batch = {
    workspaceId: f.key,
    actorType: 'owner',
    actorId: 'owner',
    key: {kind: 'owner', requestId: 'svc-1'},
    operations: [{
      action: 'add',
      shareScope: 'personal',
      kind: 'fact',
      title: 'v4 facade fact',
      content: 'Served through openLedger.',
      applicability: 'unit test',
      sourceType: 'user_assertion',
      evidence: [{evidenceId: 'ev-svc-1', sourceKind: 'user_assertion', observedAt: 1000, excerpt: 'Served through openLedger.'}],
    }],
    summary: 'seed',
  };
  const prepared = await f.ledger.prepare(batch);
  f.ledger.commit(batch, {prepared});
  const found = await f.service.read('personal', 'search', {query: 'facade'}, readCtx);
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].title, 'v4 facade fact');
  assert.equal(found.items[0].shareScope, 'personal');
  assert.equal(found.revision, '1');
});

test('v4 createMemoryService rejects mismatched dataDir and disposes cleanly', async t => {
  const f = fixture(t);
  assert.throws(() => createMemoryService({config: {dataDir: join(f.config.dataDir, 'other')}, authority: f.authority, ledger: f.ledger}), {code: 'config_changed'});
  await f.service.close();
  await assert.rejects(f.service.read('personal', 'search', {query: ''}, f.authority.forAgent(f.agent)), {code: 'disposed'});
});
