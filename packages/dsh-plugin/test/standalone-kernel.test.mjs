import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, existsSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

// Catches accidental default adoption of an existing MemBridge or legacy v2/v3 library.
test('default library uses only DSH_HOME/.memory-portal-learning without creating or migrating files', async t => {
  const root = mkdtempSync(join(tmpdir(), 'memory-portal-default-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const {resolveLocalDataDir} = await import('../src/local-storage.mjs');
  assert.equal(resolveLocalDataDir(undefined, {DSH_HOME: root}), join(root, '.memory-portal-learning-04'));
  assert.equal(resolveLocalDataDir(join(root, 'explicit'), {DSH_HOME: root}), join(root, 'explicit','.memory-portal-learning-04'));
  assert.equal(existsSync(join(root, '.memory-portal-learning-04')), false);
  assert.equal(existsSync(join(root, '.memory-portal')), false);
  assert.equal(existsSync(join(root, '.mem-bridge')), false);
});

// A resolver guard makes this independent of ancestor-installed packages.
test('all live standalone business modules import with Mnemon resolution forbidden', () => {
  // DSH peer-dependent entrypoints (plugin, dsh/tools, active-learning/index, review-agent/index)
  // are verified under runInstalled in learning-foundation-native.mjs.
  const names = [
    'configuration', 'domain', 'dsh/authority', 'dsh/rpc', 'dsh/task-models',
    'extraction-context', 'history', 'history-diagnostics', 'history-workspaces',
    'learning/evidence', 'learning/format', 'learning/ledger', 'learning/operations', 'learning/recall',
    'learning/receipts', 'learning/reconcile', 'learning/schema', 'learning/sync', 'learning/tasks',
    'local-library-probe', 'local-storage', 'locator-config', 'memory-lifecycle', 'memory-service',
    'model', 'ordinary-learning', 'origin', 'retrieval',
    'review/activity', 'review/config', 'review/evidence', 'review/scope',
    'source-time', 'team-client', 'team-credentials', 'vector-index', 'workspace-config', 'workspace-identity',
  ];
  const urls = names.map(name => new URL(`../src/${name}.mjs`, import.meta.url).href);
  const script = `
    import {registerHooks} from 'node:module';
    registerHooks({resolve(specifier, context, nextResolve) {
      if (/mnemon/i.test(specifier)) throw new Error('Forbidden Mnemon resolver: ' + specifier);
      return nextResolve(specifier, context);
    }});
    for (const url of ${JSON.stringify(urls)}) await import(url);
    console.log('${names.length} standalone modules imported');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    encoding: 'utf8', env: {...process.env, NODE_OPTIONS: ''},
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`${names.length} standalone modules imported`));
});
