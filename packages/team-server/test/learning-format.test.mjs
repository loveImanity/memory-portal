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
import {openFormat} from '../src/format.mjs';
import {validateCard, validateEntity} from '../src/domain.mjs';

function makeTemp(t, prefix = 'mp-srv-f1-') {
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
  const walOnly = makeTemp(t, 'mp-srv-wal-');
  writeFileSync(join(walOnly, 'team.sqlite-wal'), 'synthetic wal bytes');

  const unknown = makeTemp(t, 'mp-srv-unknown-');
  writeFileSync(join(unknown, 'misc.bin'), 'unknown file');

  const corrupt = makeTemp(t, 'mp-srv-corrupt-');
  writeFileSync(join(corrupt, 'portal-format.json'), '{"kind":"team","version":');

  return [walOnly, unknown, corrupt];
}

test('refuse-foreign-dir', t => {
  for (const d of foreignDirs(t)) {
    const before = bytes(d);
    assert.throws(() => openFormat(d, 'team'), {code: 'incompatible_library'});
    assert.deepEqual(bytes(d), before);
  }
});

test('refuse-wrong-kind-version-and-non-file-markers', t => {
  const wrongKind = makeTemp(t);
  writeFileSync(join(wrongKind, 'portal-format.json'), JSON.stringify({kind: 'personal', version: 4}));

  const wrongVersion = makeTemp(t);
  writeFileSync(join(wrongVersion, 'portal-format.json'), JSON.stringify({kind: 'team', version: 3}));

  const extraField = makeTemp(t);
  writeFileSync(join(extraField, 'portal-format.json'), JSON.stringify({kind: 'team', version: 4, extra: 1}));

  const dirMarker = makeTemp(t);
  mkdirSync(join(dirMarker, 'portal-format.json'));

  const stringVersion = makeTemp(t);
  writeFileSync(join(stringVersion, 'portal-format.json'), JSON.stringify({kind: 'team', version: '4'}));

  const fileAsDir = join(makeTemp(t), 'not-a-dir');
  writeFileSync(fileAsDir, 'plain file');

  const cases = [wrongKind, wrongVersion, extraField, dirMarker, stringVersion, fileAsDir];

  const symlinkDir = makeTemp(t);
  const targetDir = makeTemp(t);
  const targetFile = join(targetDir, 'portal-format.json');
  writeFileSync(targetFile, JSON.stringify({kind: 'team', version: 4}));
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
    assert.throws(() => openFormat(d, 'team'), {code: 'incompatible_library'});
    const after = statSync(d).isDirectory() ? bytes(d) : readFileSync(d).toString('base64');
    assert.deepEqual(after, before);
  }
});

test('open-create-and-reopen-team-format', t => {
  const base = makeTemp(t);
  const missing = join(base, 'fresh-team');
  assert.equal(openFormat(missing, 'team'), undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(missing, 'portal-format.json'), 'utf8')), {kind: 'team', version: 4});

  writeFileSync(join(missing, 'team.sqlite'), 'opaque-bytes');
  const before = bytes(missing);
  assert.equal(openFormat(missing, 'team'), undefined);
  assert.deepEqual(bytes(missing), before);
  assert.throws(() => openFormat(missing, 'personal'), {code: 'incompatible_library'});
  assert.deepEqual(bytes(missing), before);
});

test('validate-entity-accepts-shareable-kinds-without-path-or-preference-filtering', () => {
  for (const kind of ['fact', 'preference', 'pitfall']) {
    const card = {
      shareScope: 'shareable',
      kind,
      title: `Card ${kind}`,
      content: 'I prefer concise diffs referencing /home/dev/repo/app.mjs (7 runs at 2026-12-27T10:00:00Z).',
      applicability: 'Shared project workflow',
      sourceType: 'agent_experience',
      createdAt: 0,
      ...(kind === 'pitfall' ? {
        pitfall: {
          symptom: 'Timeout after 60 s',
          cause: 'Lock contention',
          resolution: 'Retry cleanly',
          verification: '3/3 green',
        },
      } : {}),
    };
    const validated = validateEntity(card);
    assert.equal(validated.shareScope, 'shareable');
    assert.equal(validated.kind, kind);
    assert.equal(validated.content, card.content);
    assert.equal(validated.createdAt, 0);
  }

  for (const badScope of ['personal', undefined, 'team', 'public']) {
    assert.throws(() => validateEntity({
      shareScope: badScope,
      kind: 'fact',
      title: 'Blocked scope',
      content: 'Should not enter team server',
      applicability: 'Anywhere',
      sourceType: 'user_assertion',
    }), {code: 'invalid_share_scope'});
  }

  // Also reject personal inside execute.payload add shape.
  assert.throws(() => validateEntity({
    card: {
      shareScope: 'personal',
      kind: 'fact',
      title: 'Private',
      content: 'Stay local',
      applicability: 'Local',
      sourceType: 'user_assertion',
    },
    evidence: [{evidenceId: 'e1', sourceKind: 'user-assertion', observedAt: 0, excerpt: 'proof'}],
  }), {code: 'invalid_share_scope'});
});

test('validate-entity-evidence-feedback-relation-and-payloads', () => {
  const evZero = validateEntity({evidenceId: 'e0', sourceKind: 'user-assertion', observedAt: 0, excerpt: 'At epoch 0 in /home/dev/a.js'});
  assert.equal(evZero.observedAt, 0);
  const evNull = validateEntity({evidenceId: 'e1', sourceKind: 'tool', observedAt: null, excerpt: 'Unknown time'});
  assert.equal(evNull.observedAt, null);

  assert.throws(() => validateEntity({evidenceId: 'e2', sourceKind: 'tool', observedAt: undefined, excerpt: 'Missing time'}), {code: 'invalid_evidence'});
  assert.throws(() => validateEntity({evidenceId: 'e3', sourceKind: 'tool', observedAt: -1, excerpt: 'Negative time'}), {code: 'invalid_evidence'});
  assert.throws(() => validateEntity({evidenceId: 'e4', sourceKind: 'tool', observedAt: 0, excerpt: 'Has ref', ref: 'local-handle'}), {code: 'invalid_shape'});
  assert.throws(() => validateEntity({evidenceId: 'e5', sourceKind: 'tool', observedAt: 0, excerpt: 'Has locator', locator: 'C:\\local'}), {code: 'invalid_shape'});

  const fb = validateEntity({
    feedbackId: 'fb-1',
    verdict: 'verified',
    comment: 'Verified after 2 runs',
    evaluatedAt: 0,
    evidenceIds: ['e0'],
  });
  assert.equal(fb.basis, 'analysis');
  assert.equal(fb.evaluatedAt, 0);
  assert.throws(() => validateEntity({
    feedbackId: 'fb-2',
    verdict: 'support',
    comment: 'Spoofed actor',
    evaluatedAt: null,
    evidenceIds: ['e0'],
    actorId: 'admin',
  }), {code: 'invalid_shape'});

  const rel = validateEntity({relationId: 'r-1', fromId: 'c1', toId: 'c2', description: 'Supersedes step 2'});
  assert.equal(rel.fromId, 'c1');
  assert.throws(() => validateEntity({relationId: 'r-2', fromId: 'c1', toId: 'c1', description: 'Self'}), {code: 'invalid_ref'});

  // Duplicate evidence ID with different payload inside execute payload.
  assert.throws(() => validateEntity({
    evidence: [
      {evidenceId: 'e-dup', sourceKind: 'tool', observedAt: 1, excerpt: 'payload A'},
      {evidenceId: 'e-dup', sourceKind: 'tool', observedAt: 2, excerpt: 'payload B'},
    ],
  }), {code: 'duplicate_evidence'});

  // Secret floor enforced across text, IDs, and sourceKind.
  assert.throws(() => validateEntity({
    evidenceId: 'e-sec',
    sourceKind: 'tool',
    observedAt: 1,
    excerpt: 'password=mysecretvalue123',
  }), {code: 'secret_evidence'});
  for (const entity of [
    {evidenceId: 'sk-1234567890abcdef123456', sourceKind: 'tool', observedAt: 1, excerpt: 'ok'},
    {evidenceId: 'e-src-sk', sourceKind: 'sk-1234567890abcdef123456', observedAt: 1, excerpt: 'ok'},
    {evidenceId: 'e-src-ghp', sourceKind: 'ghp_1234567890abcdef123456', observedAt: 1, excerpt: 'ok'},
    {evidenceId: 'e-src-xoxb', sourceKind: 'xoxb-123456789012-abcdef', observedAt: 1, excerpt: 'ok'},
    {feedbackId: 'password=secret123', verdict: 'support', comment: 'ok', evaluatedAt: null, evidenceIds: ['e0']},
    {feedbackId: 'fb-sec-ev', verdict: 'support', comment: 'ok', evaluatedAt: null, evidenceIds: ['github_pat_1234567890abcdef']},
    {relationId: '密码：hunter2', fromId: 'c1', toId: 'c2', description: 'ok'},
    {relationId: 'r-sec-from', fromId: 'AKIAIOSFODNN7EXAMPLE', toId: 'c2', description: 'ok'},
    {relationId: 'r-sec-to', fromId: 'c1', toId: 'ghp_1234567890abcdef123456', description: 'ok'},
  ]) {
    assert.throws(() => validateEntity(entity), {code: 'secret_evidence'});
  }

  // Valid add and feedback (referencing existing evidence) payloads clone cleanly.
  const addInput = {
    card: {
      shareScope: 'shareable',
      kind: 'fact',
      title: 'Shared fact',
      content: 'Use port 8080 from /etc/app.conf',
      applicability: 'Service runtime',
      sourceType: 'agent_observation',
      createdAt: 1766829600000,
    },
    evidence: [{evidenceId: 'e1', sourceKind: 'tool', observedAt: 0, excerpt: 'listen 8080'}],
  };
  const validatedAdd = validateEntity(addInput);
  addInput.card.title = 'Mutated';
  assert.equal(validatedAdd.card.title, 'Shared fact');

  const fbPayload = validateEntity({
    feedback: {
      feedbackId: 'fb-reuse',
      verdict: 'support',
      comment: 'Confirmed again',
      basis: 'execution',
      evaluatedAt: 100,
      evidenceIds: ['e1'],
    },
    evidence: [],
  });
  assert.equal(fbPayload.feedback.basis, 'execution');

  // Transport 64 KiB exact accepted, 64 KiB + 1 byte rejected.
  const limit = 64 * 1024;
  const evBase = Array.from({length: 31}, (_, i) => ({
    evidenceId: `e${String(i).padStart(2, '0')}`,
    sourceKind: 'tool',
    observedAt: 1,
    excerpt: 'x'.repeat(2000),
  }));
  const emptyLast = {evidenceId: 'elast', sourceKind: 'tool', observedAt: 1, excerpt: ''};
  const needed = limit - Buffer.byteLength(JSON.stringify({evidence: [...evBase, emptyLast]}), 'utf8');
  assert.ok(needed > 0 && needed <= 2000);
  const exact64 = {evidence: [...evBase, {...emptyLast, excerpt: 'y'.repeat(needed)}]};
  assert.equal(Buffer.byteLength(JSON.stringify(exact64), 'utf8'), limit);
  assert.equal(validateEntity(exact64).evidence.length, 32);

  const over64 = {evidence: [...evBase, {...emptyLast, excerpt: 'y'.repeat(needed + 1)}]};
  assert.equal(Buffer.byteLength(JSON.stringify(over64), 'utf8'), limit + 1);
  assert.throws(() => validateEntity(over64), {code: 'too_large'});

  // Team validateCard also accepts preference without legacy kind ban.
  const card = validateCard({
    kind: 'preference',
    title: 'Team preference',
    content: 'Use structured logs',
    applicability: 'Team service',
    evidence: [{
      id: 'ev-1',
      kind: 'user-assertion',
      visibility: 'team',
      excerpt: 'Use structured logs',
      username: 'alice',
      observedAt: 0,
    }],
  }, {kind: 'team', teamId: 't1', projectId: 'p1'});
  assert.equal(card.kind, 'preference');

  // Parity with dsh-plugin: technical BERT token: [CLS] prose passes, high-entropy bare token/authorization blocks.
  const nlpCard = validateEntity({
    card: {
      shareScope: 'shareable',
      kind: 'fact',
      title: 'BERT special token note',
      content: 'BERT uses special token: [CLS] and authorization: OAuth2 in docs.',
      applicability: 'NLP notes',
      sourceType: 'user_assertion',
    },
    evidence: [{evidenceId: 'e-nlp', sourceKind: 'user_assertion', observedAt: 0, excerpt: 'token: [CLS]'}],
  });
  assert.equal(nlpCard.card.title, 'BERT special token note');
  assert.throws(() => validateEntity({
    evidenceId: 'e-tok',
    sourceKind: 'tool',
    observedAt: 1,
    excerpt: 'token: a1b2c3d4e5f6g7h8',
  }), {code: 'secret_evidence'});
  assert.throws(() => validateEntity({
    evidenceId: 'e-auth',
    sourceKind: 'tool',
    observedAt: 1,
    excerpt: 'Authorization: Basic dXNlcjpwYXNz',
  }), {code: 'secret_evidence'});
});
