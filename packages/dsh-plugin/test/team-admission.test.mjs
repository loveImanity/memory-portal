import test from 'node:test';
import assert from 'node:assert/strict';
import {parseReport} from '../src/learning/operations.mjs';
import {validateEntity} from '../../team-server/src/domain.mjs';

test('v4 shareScope classification replaces legacy private-preference/local-path pre-filtering', () => {
  const parsed = parseReport({
    operations: [
      {
        action: 'add',
        shareScope: 'shareable',
        kind: 'fact',
        title: 'Build cache workaround',
        content: 'Clearing C:\\Users\\dev\\cache fixed the Windows build; root cause unknown.',
        applicability: 'Windows CI',
        sourceType: 'user_assertion',
        evidence: [{kind: 'user', quote: 'Clearing C:\\Users\\dev\\cache fixed the build.'}],
      },
      {
        action: 'add',
        shareScope: 'personal',
        kind: 'preference',
        title: 'Concise replies',
        content: 'I prefer concise answers.',
        applicability: 'All chats',
        sourceType: 'user_assertion',
        evidence: [{kind: 'user', quote: 'I prefer concise answers.'}],
      },
    ],
    summary: 'classify by shareScope',
  });
  assert.deepEqual(parsed.operations.map(op => op.shareScope), ['shareable', 'personal']);
});

test('team v4 store accepts shareable facts/preferences/pitfalls without path filtering and rejects personal scope or secrets', () => {
  const shareableCard = {
    shareScope: 'shareable',
    kind: 'preference',
    title: 'Prefer focused tests',
    content: 'Run focused tests before the full suite under /srv/build-cache.',
    applicability: 'Repository CI',
    sourceType: 'user_assertion',
    createdAt: 1000,
  };
  const valid = validateEntity({
    card: shareableCard,
    evidence: [{evidenceId: 'ev-1', sourceKind: 'user_assertion', observedAt: 1000, excerpt: shareableCard.content}],
  });
  assert.equal(valid.card.shareScope, 'shareable');

  assert.throws(() => validateEntity({
    card: {...shareableCard, shareScope: 'personal'},
    evidence: [{evidenceId: 'ev-2', sourceKind: 'user_assertion', observedAt: 1000, excerpt: 'private preference'}],
  }), {code: 'invalid_share_scope'});

  assert.throws(() => validateEntity({
    card: {...shareableCard, content: 'API key sk-123456789012345678901234'},
    evidence: [{evidenceId: 'ev-3', sourceKind: 'user_assertion', observedAt: 1000, excerpt: 'secret'}],
  }), /secret/);
});
