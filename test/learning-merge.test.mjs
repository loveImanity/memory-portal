import assert from 'node:assert/strict';
import test from 'node:test';

const P = 'packages/dsh-plugin';
const bundle = `${P}/client/bundle.js`;
const reviewLoop = `${P}/src/review-agent/loop.mjs`;
const activeInput = `${P}/src/active-learning/input.mjs`;
const reviewSource = `${P}/src/review-agent/`;
const activeSource = `${P}/src/active-learning/`;
const client = `${P}/client/`;
const tests = `${P}/test/`;
const support = `${P}/test/support/`;
const reviewClients = new Set(['history.mjs', 'bulk-report.mjs', 'review-status.mjs'].map(name => `${client}${name}`));

function canonical(path) {
  return typeof path === 'string'
    && path.length > 0
    && !path.startsWith('/')
    && !path.includes('\\')
    && !path.includes('\0')
    && path.split('/').every(part => part && part !== '.' && part !== '..');
}

function below(path, directory) {
  return path.startsWith(directory) && path.length > directory.length;
}

function directChild(path, directory, accept) {
  if (!path.startsWith(directory)) return false;
  const name = path.slice(directory.length);
  return name.length > 0 && !name.includes('/') && accept(name);
}

function reviewOwned(path) {
  return canonical(path) && (
    path === bundle
    || reviewClients.has(path)
    || below(path, reviewSource)
    || directChild(path, tests, name => name.startsWith('loop-') && name.endsWith('.test.mjs'))
    || directChild(path, support, name => name.startsWith('loop-') && name.length > 'loop-'.length)
  );
}

function activeOwned(path) {
  return canonical(path) && (
    below(path, activeSource)
    || directChild(path, tests, name => name.startsWith('active-') && name.endsWith('.test.mjs'))
    || directChild(path, support, name => name.startsWith('active-') && name.length > 'active-'.length)
  );
}

function checkPaths(a, b) {
  const violations = new Set();
  for (const path of a) if (!reviewOwned(path)) violations.add(path);
  for (const path of b) if (!activeOwned(path)) violations.add(path);
  const active = new Set(b);
  for (const path of a) if (active.has(path)) violations.add(path);
  return [...violations];
}

test('reject-overlapping-entry', t => {
  assert.deepEqual(checkPaths([bundle], [bundle]), [bundle]);
  assert.deepEqual(checkPaths([reviewLoop], [activeInput]), []);
  assert.deepEqual(checkPaths([], [`${P}/src/plugin.mjs`]), [`${P}/src/plugin.mjs`]);

  const reviewPaths = [
    reviewLoop,
    `${P}/src/review-agent/nested/context.mjs`,
    `${P}/client/history.mjs`,
    `${P}/client/bulk-report.mjs`,
    `${P}/client/review-status.mjs`,
    bundle,
    `${P}/test/loop-budget.test.mjs`,
    `${P}/test/support/loop-case.mjs`,
  ];
  const activePaths = [
    activeInput,
    `${P}/src/active-learning/nested/execute.mjs`,
    `${P}/test/active-input.test.mjs`,
    `${P}/test/support/active-case.mjs`,
  ];
  assert.deepEqual(checkPaths(reviewPaths, activePaths), []);

  const wrongForReview = [
    `${P}/src/plugin.mjs`,
    `${P}/src/review-agent.mjs`,
    `${P}/src/review-agent/../active-learning/input.mjs`,
    `${P}/client/other.mjs`,
    `${P}/test/loop-budget.mjs`,
    `${P}/test/support/active-case.mjs`,
  ];
  const wrongForActive = [
    `${P}/src/plugin.mjs`,
    `${P}/src/active-learning.mjs`,
    `${P}/src/active-learning/../review-agent/loop.mjs`,
    bundle,
    `${P}/test/active-input.mjs`,
    `${P}/test/support/not-active-case.mjs`,
    `${P}/test/support/loop-case.mjs`,
  ];
  assert.deepEqual(checkPaths(wrongForReview, []), wrongForReview);
  assert.deepEqual(checkPaths([], wrongForActive), wrongForActive);
  assert.deepEqual(checkPaths([`${P}/src/plugin.mjs`], [`${P}/src/plugin.mjs`]), [`${P}/src/plugin.mjs`]);

  const actualReview = process.env.LEARNING_MERGE_A_PATHS;
  const actualActive = process.env.LEARNING_MERGE_B_PATHS;
  if (actualReview !== undefined || actualActive !== undefined) {
    assert.notEqual(actualReview, undefined, 'LEARNING_MERGE_A_PATHS is required with LEARNING_MERGE_B_PATHS');
    assert.notEqual(actualActive, undefined, 'LEARNING_MERGE_B_PATHS is required with LEARNING_MERGE_A_PATHS');
    const lines = value => value.split(/\r?\n/).filter(line => line.length > 0);
    const a = lines(actualReview);
    const b = lines(actualActive);
    assert.ok(a.length > 0, 'the actual review path list must not be empty');
    assert.ok(b.length > 0, 'the actual active-learning path list must not be empty');
    assert.deepEqual(checkPaths(a, b), []);
    t.diagnostic(`actual git diff ownership check passed: A=${a.length}, B=${b.length}`);
  }
});
