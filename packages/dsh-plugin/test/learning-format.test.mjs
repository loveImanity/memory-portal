import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openFormat} from '../src/learning/format.mjs';
import {parseReport} from '../src/learning/operations.mjs';
import {validateCard, validateEvidence} from '../src/domain.mjs';
import {LOCAL_DATA_DIR_NAME, prepareLocalLibrary, resolveLocalDataDir} from '../src/local-storage.mjs';
import {inspectLocalFiles} from '../src/local-library-probe.mjs';
import {projectReviewLine, projectTeamLine} from '../src/ordinary-learning.mjs';

function makeTemp(t, prefix = 'mp-f1-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function bytes(dir) {
  return readdirSync(dir)
    .sort()
    .map(name => {
      const full = join(dir, name);
      const info = statSync(full, {throwIfNoEntry: false});
      if (!info) return [name, 'dangling-symlink'];
      if (info.isDirectory()) return [name, 'dir:' + JSON.stringify(bytes(full))];
      return [name, readFileSync(full).toString('base64')];
    });
}

function foreignDirs(t) {
  const walOnly = makeTemp(t, 'mp-f1-wal-');
  writeFileSync(join(walOnly, 'legacy.sqlite-wal'), 'synthetic wal bytes');

  const unknown = makeTemp(t, 'mp-f1-unknown-');
  writeFileSync(join(unknown, 'notes.txt'), 'not a learning store');

  const corrupt = makeTemp(t, 'mp-f1-corrupt-');
  writeFileSync(join(corrupt, 'portal-format.json'), '{not-valid-json');

  return [walOnly, unknown, corrupt];
}

function addOp({as, shareScope, kind = 'fact', title = 'Same title', content = 'Body', applicability = 'This repo', sourceType = 'agent_experience', pitfall, evidence = ['U1']} = {}) {
  const op = {action: 'add', shareScope, kind, title, content, applicability, sourceType, evidence};
  if (as !== undefined) op.as = as;
  if (pitfall !== undefined) op.pitfall = pitfall;
  return op;
}

function report(scopes) {
  return {
    operations: scopes.map((shareScope, i) => addOp({
      as: `n${i + 1}`,
      shareScope,
      title: 'Same title',
      content: `Content ${i + 1} at 2026-12-27T10:00:00Z with 42 retries`,
    })),
    summary: 'Captured both observations without merging by title.',
  };
}

test('refuse-foreign-dir', t => {
  for (const d of foreignDirs(t)) {
    const before = bytes(d);
    assert.throws(() => openFormat(d, 'personal'), {code: 'incompatible_library'});
    assert.deepEqual(bytes(d), before);
    assert.throws(() => prepareLocalLibrary(d), {code: 'incompatible_library'});
    assert.deepEqual(bytes(d), before);
    assert.throws(() => inspectLocalFiles([[join(d, 'personal.sqlite'), 'personal']]), {code: 'incompatible_library'});
    assert.deepEqual(bytes(d), before);
  }
});

test('refuse-wrong-kind-version-and-non-file-markers', t => {
  const wrongKind = makeTemp(t);
  writeFileSync(join(wrongKind, 'portal-format.json'), JSON.stringify({kind: 'team', version: 4}));

  const wrongVersion = makeTemp(t);
  writeFileSync(join(wrongVersion, 'portal-format.json'), JSON.stringify({kind: 'personal', version: 3}));

  const extraField = makeTemp(t);
  writeFileSync(join(extraField, 'portal-format.json'), JSON.stringify({kind: 'personal', version: 4, extra: true}));

  const dirMarker = makeTemp(t);
  mkdirSync(join(dirMarker, 'portal-format.json'));

  const stringVersion = makeTemp(t);
  writeFileSync(join(stringVersion, 'portal-format.json'), JSON.stringify({kind: 'personal', version: '4'}));

  const fileAsDir = join(makeTemp(t), 'not-a-dir');
  writeFileSync(fileAsDir, 'plain file');

  const cases = [wrongKind, wrongVersion, extraField, dirMarker, stringVersion, fileAsDir];

  const symlinkDir = makeTemp(t);
  const targetDir = makeTemp(t);
  const targetFile = join(targetDir, 'portal-format.json');
  writeFileSync(targetFile, JSON.stringify({kind: 'personal', version: 4}));
  let symlinkCreated = false;
  try {
    symlinkSync(targetFile, join(symlinkDir, 'portal-format.json'), 'file');
    symlinkCreated = true;
  } catch {
    // Windows without symlink privilege may reject file symlinks; dir marker still exercises non-file rejection.
  }
  if (symlinkCreated) cases.push(symlinkDir);

  for (const d of cases) {
    const before = statSync(d).isDirectory() ? bytes(d) : readFileSync(d).toString('base64');
    assert.throws(() => openFormat(d, 'personal'), {code: 'incompatible_library'});
    const after = statSync(d).isDirectory() ? bytes(d) : readFileSync(d).toString('base64');
    assert.deepEqual(after, before);
  }
});

test('open-create-and-reopen-personal-format', t => {
  const base = makeTemp(t);
  const missing = join(base, 'fresh-personal');
  assert.equal(openFormat(missing, 'personal'), undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(missing, 'portal-format.json'), 'utf8')), {kind: 'personal', version: 4});

  writeFileSync(join(missing, 'learning.sqlite'), 'opaque-data');
  const before = bytes(missing);
  assert.equal(openFormat(missing, 'personal'), undefined);
  assert.deepEqual(bytes(missing), before);
  assert.throws(() => openFormat(missing, 'team'), {code: 'incompatible_library'});
  assert.deepEqual(bytes(missing), before);

  const empty = makeTemp(t);
  openFormat(empty, 'personal');
  assert.deepEqual(JSON.parse(readFileSync(join(empty, 'portal-format.json'), 'utf8')), {kind: 'personal', version: 4});
});

test('default-local-data-dir-uses-learning-suffix', t => {
  const home = makeTemp(t);
  assert.equal(LOCAL_DATA_DIR_NAME, '.memory-portal-learning-04');
  assert.equal(resolveLocalDataDir(undefined, {DSH_HOME: home}), join(home, '.memory-portal-learning-04'));
});

test('scope-is-not-a-toggle', () => {
  const parsed = parseReport(report(['personal', 'shareable']));
  assert.equal(parsed.operations.length, 2);
  assert.deepEqual(parsed.operations.map(o => o.shareScope), ['personal', 'shareable']);
  assert.equal(parsed.operations[0].title, parsed.operations[1].title);

  assert.throws(() => parseReport(report([undefined])), {code: 'invalid_share_scope'});
  assert.throws(() => parseReport(report(['team'])), {code: 'invalid_share_scope'});
  assert.throws(() => parseReport({operations: [{action: 'correct'}], summary: 'bad'}), {code: 'invalid_shape'});

  for (const op of [
    {action: 'observe', target: 'M1', evidence: ['U1'], shareScope: 'shareable'},
    {action: 'feedback', target: 'M1', verdict: 'support', comment: 'ok', evidence: ['U1'], shareScope: 'personal'},
    {action: 'link', from: 'M1', to: 'M2', description: 'rel', shareScope: 'shareable'},
  ]) {
    assert.throws(() => parseReport({operations: [op], summary: 'no toggle'}), {code: 'invalid_shape'});
  }
});

test('validates-four-actions-empty-report-and-defaults', () => {
  const empty = parseReport({operations: [], summary: 'Nothing new to record.'});
  assert.deepEqual(empty.operations, []);
  assert.throws(() => parseReport({operations: [], summary: '   '}), {code: 'invalid_shape'});
  assert.throws(() => parseReport({operations: []}), {code: 'invalid_shape'});

  const parsed = parseReport({
    operations: [
      addOp({
        as: 'pit1',
        shareScope: 'shareable',
        kind: 'pitfall',
        title: 'Retry mismatch',
        content: 'Path C:\\Users\\dev\\repo\\a.mjs failed 3 times at 1766829600000.',
        pitfall: {
          symptom: 'Exit 1',
          cause: 'Stale cache',
          resolution: 'Clear cache',
          verification: 'Passed 5/5 runs',
        },
        evidence: [{kind: 'user', quote: 'Run it again'}, {kind: 'tool', ordinal: 1, quote: 'Exit 1'}],
      }),
      {action: 'observe', target: 'pit1', evidence: [{kind: 'known', ref: 'M9'}]},
      {action: 'feedback', target: {domain: 'team', cardId: 'card-1'}, verdict: 'verified', comment: 'Confirmed on retry 2', evidence: ['T4']},
      {action: 'link', from: 'pit1', to: {domain: 'personal', cardId: 'card-2'}, description: 'Same root cause with 0 delay.'},
    ],
    summary: 'Recorded pitfall, observation, feedback, and relation.',
  });
  assert.equal(parsed.operations[0].content, 'Path C:\\Users\\dev\\repo\\a.mjs failed 3 times at 1766829600000.');
  assert.equal(parsed.operations[2].basis, 'analysis');

  for (const forbidden of ['learn', 'withdraw', 'block']) {
    assert.throws(() => parseReport({operations: [{action: forbidden}], summary: 'no'}), {code: 'invalid_shape'});
  }
  assert.throws(() => parseReport({operations: [{...addOp({shareScope: 'personal'}), cardId: 'custom'}], summary: 'no'}), {code: 'invalid_shape'});
  assert.throws(() => parseReport({operations: [{...addOp({shareScope: 'personal'}), confirmed: true}], summary: 'no'}), {code: 'invalid_shape'});
});

test('rejects-same-id-different-payload-alias-cycles-and-self-links', () => {
  // Duplicate alias ID with different payload.
  assert.throws(() => parseReport({
    operations: [
      addOp({as: 'dup', shareScope: 'personal', title: 'First', content: 'Payload A'}),
      addOp({as: 'dup', shareScope: 'shareable', title: 'Second', content: 'Payload B'}),
    ],
    summary: 'dup',
  }), {code: 'invalid_ref'});

  // Alias collides with caller-supplied knownRefs.
  assert.throws(() => parseReport({
    operations: [addOp({as: 'M99', shareScope: 'personal'})],
    summary: 'known collide',
  }, {knownRefs: ['M99']}), {code: 'invalid_ref'});

  // Ordinal 0 / non-integer rejected for tool evidence selector.
  assert.throws(() => parseReport({
    operations: [addOp({shareScope: 'personal', evidence: [{kind: 'tool', ordinal: 0, quote: 'out'}]})],
    summary: 'bad ordinal',
  }), {code: 'invalid_evidence'});

  // Alias collides with existing ref used earlier in the same batch.
  assert.throws(() => parseReport({
    operations: [
      {action: 'observe', target: 'M1', evidence: ['U1']},
      addOp({as: 'M1', shareScope: 'personal'}),
    ],
    summary: 'collide',
  }), {code: 'invalid_ref'});

  // Forward reference and mutual alias cycle.
  assert.throws(() => parseReport({
    operations: [
      {action: 'link', from: 'a', to: 'b', description: 'forward'},
      addOp({as: 'a', shareScope: 'personal', evidence: ['b']}),
      addOp({as: 'b', shareScope: 'personal', evidence: ['a']}),
    ],
    summary: 'cycle',
  }), {code: 'invalid_ref'});

  // Self-referencing add evidence.
  assert.throws(() => parseReport({
    operations: [addOp({as: 'self', shareScope: 'personal', evidence: [{kind: 'known', ref: 'self'}]})],
    summary: 'self-ev',
  }), {code: 'invalid_ref'});

  // Self-links (alias, temp ref, and structured ref).
  assert.throws(() => parseReport({
    operations: [
      addOp({as: 'x', shareScope: 'personal'}),
      {action: 'link', from: 'x', to: 'x', description: 'self'},
    ],
    summary: 'self-link',
  }), {code: 'invalid_ref'});
  assert.throws(() => parseReport({
    operations: [{action: 'link', from: 'M1', to: 'M1', description: 'self'}],
    summary: 'self-link',
  }), {code: 'invalid_ref'});
  assert.throws(() => parseReport({
    operations: [{action: 'link', from: {domain: 'personal', cardId: 'c1'}, to: {domain: 'team', cardId: 'c1'}, description: 'self'}],
    summary: 'self-link',
  }), {code: 'invalid_ref'});
});

test('enforces-batch-count-and-128KiB-utf8-byte-limit', () => {
  const limit = 128 * 1024;
  // Build a valid report whose JSON UTF-8 size is exactly 131072 bytes.
  const ops = Array.from({length: 25}, (_, i) => addOp({
    as: `c${String(i).padStart(2, '0')}`,
    shareScope: 'shareable',
    title: `Card ${i}`,
    content: 'a'.repeat(5000),
  }));
  const padEmpty = addOp({as: 'pad', shareScope: 'personal', title: 'Pad', content: ''});
  const baseWithEmptyPad = {operations: [...ops, padEmpty], summary: 's'};
  const padNeeded = limit - Buffer.byteLength(JSON.stringify(baseWithEmptyPad), 'utf8');
  assert.ok(padNeeded > 0 && padNeeded <= 6000);
  const exactReport = {
    operations: [...ops, addOp({as: 'pad', shareScope: 'personal', title: 'Pad', content: 'x'.repeat(padNeeded)})],
    summary: 's',
  };
  assert.equal(Buffer.byteLength(JSON.stringify(exactReport), 'utf8'), limit);
  assert.equal(parseReport(exactReport).operations.length, 26);

  const overByOne = {
    ...exactReport,
    summary: 'ss',
  };
  assert.equal(Buffer.byteLength(JSON.stringify(overByOne), 'utf8'), limit + 1);
  assert.throws(() => parseReport(overByOne), {code: 'too_large'});

  // Multibyte UTF-8 characters can exceed 128 KiB while staying under per-field character limits.
  const cjkOps = Array.from({length: 10}, (_, i) => addOp({
    as: `k${i}`,
    shareScope: 'shareable',
    title: `卡 ${i}`,
    content: '中'.repeat(5000),
  }));
  const cjkReport = {operations: cjkOps, summary: '超出字节上限'};
  assert.ok(Buffer.byteLength(JSON.stringify(cjkReport), 'utf8') > limit);
  assert.throws(() => parseReport(cjkReport), {code: 'too_large'});

  // Batch count > 64 rejected.
  const tooMany = {
    operations: Array.from({length: 65}, (_, i) => addOp({as: `m${i}`, shareScope: 'personal'})),
    summary: 'too many',
  };
  assert.throws(() => parseReport(tooMany), {code: 'too_large'});
});

test('blocks-secrets-while-preserving-paths-numbers-and-preferences', () => {
  assert.throws(() => parseReport({
    operations: [addOp({shareScope: 'personal', content: 'api_key=supersecretvalue123'})],
    summary: 'secret',
  }), {code: 'secret_evidence'});
  assert.throws(() => parseReport({
    operations: [addOp({shareScope: 'shareable', content: 'sk-1234567890abcdef123456'})],
    summary: 'secret',
  }), {code: 'secret_evidence'});
  assert.throws(() => parseReport({
    operations: [addOp({shareScope: 'shareable', content: '密码：hunter2'})],
    summary: 'secret',
  }), {code: 'secret_evidence'});

  // Credentials must also be rejected in alias, target, and evidence IDs.
  for (const op of [
    addOp({as: 'sk-1234567890abcdef123456', shareScope: 'personal'}),
    {action: 'observe', target: 'ghp_1234567890abcdef123456', evidence: ['U1']},
    {action: 'observe', target: {domain: 'team', cardId: 'password=secret123'}, evidence: ['U1']},
    addOp({shareScope: 'personal', evidence: ['xoxb-123456789012-abcdef']}),
    addOp({shareScope: 'personal', evidence: [{kind: 'known', ref: 'github_pat_1234567890abcdef'}]}),
    {action: 'link', from: 'AKIAIOSFODNN7EXAMPLE', to: 'M1', description: 'ref secret'},
    {action: 'link', from: 'M1', to: '密码：hunter2', description: 'ref secret'},
  ]) {
    assert.throws(() => parseReport({operations: [op], summary: 'secret id'}), {code: 'secret_evidence'});
  }

  // Team domain accepts preference and evidence without domain visibility split.
  const teamScope = {kind: 'team', teamId: 't1', projectId: 'p1'};
  const card = validateCard({
    kind: 'preference',
    title: 'Concise answers',
    content: 'Prefer concise diffs with C:\\Users\\dev\\repo paths and 0 ms offsets.',
    applicability: 'Team reviews',
    evidence: [{
      id: 'ev-1',
      kind: 'user-assertion',
      visibility: 'personal',
      excerpt: 'Keep C:\\Users\\dev\\repo intact',
      locator: 'turn:1',
      observedAt: 0,
    }],
  }, teamScope);
  assert.equal(card.kind, 'preference');
  assert.equal(card.content.includes('[local-path]'), false);
  const ev = validateEvidence({
    id: 'ev-2',
    kind: 'user-assertion',
    excerpt: 'No visibility required',
    locator: 'turn:2',
    observedAt: 0,
  }, teamScope);
  assert.equal(ev.observedAt, 0);

  // ordinary-learning keeps high-confidence secret floor without path redaction or preference filtering.
  const pathLine = 'I prefer concise answers using C:\\Users\\dev\\project\\index.mjs (3 retries at 2026-12-27T10:00:00Z).';
  assert.equal(projectTeamLine(pathLine), pathLine);
  assert.equal(projectReviewLine(pathLine, 'team', false), pathLine);
  assert.equal(projectTeamLine('github_pat_1234567890abcdef123456'), undefined);
  assert.equal(projectReviewLine('password=plaintextsecret', 'personal', false), undefined);
});

test('rejects meaningless short placeholder cards with invalid_text while keeping real short cards', () => {
  for (const [title, content] of [
    ['test', 'test'],
    ['Test', 'testing'],
    ['placeholder', 'dummy'],
    ['测试', '测试'],
    ['todo', 'tbd'],
  ]) {
    assert.throws(() => parseReport({
      operations: [addOp({shareScope: 'personal', title, content})],
      summary: 'placeholder check',
    }), {code: 'invalid_text'}, `expected placeholder rejection for ${title}/${content}`);
  }

  // Legitimate short title with substantive content must pass.
  const ok = parseReport({
    operations: [addOp({
      shareScope: 'personal',
      title: 'Test',
      content: 'Run npm test --workspace memory-portal before committing.',
    })],
    summary: 'real test instruction',
  });
  assert.equal(ok.operations.length, 1);
});
