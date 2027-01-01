import {test} from 'node:test';
import assert from 'node:assert/strict';
import {noSecrets, validateCard} from '../src/domain.mjs';

const scope = {kind: 'personal'};
const evidence = {id: 'e1', kind: 'user-assertion', visibility: 'personal', excerpt: 'Node 24', locator: 'manual:test', observedAt: 1};
const card = {kind: 'fact', title: 'Node 24', content: 'Use Node 24', applicability: 'test', evidence: [evidence]};

test('obvious credentials are blocked in card bodies and locators, not just excerpts', () => {
  assert.throws(() => validateCard({...card, content: 'x'.repeat(2500) + 'sk-123456789012345678901'}, scope), /secret/);
  assert.throws(() => validateCard({...card, evidence: [{...evidence, locator: 'Bearer abcdefghijklmnopqrstuvwxyz'}]}, scope), /secret/);
});

test('bare token:/authorization: avoids NLP/technical false positives while blocking real credentials', () => {
  for (const benign of [
    'BERT prepends a special token: [CLS] and separates sentences with token: [SEP].',
    'The decoder stops on token: <eos> after max length 512.',
    'Tokenizer output uses token: wordpiece and token: subword-tokenization.',
    'Configure authorization: OAuth2 with authorization: role-based-access-control.',
    'Type annotation uses token: CancellationTokenSource and token: 512.',
  ]) {
    assert.doesNotThrow(() => noSecrets(benign), `should allow technical prose: ${benign}`);
    assert.doesNotThrow(() => validateCard({...card, content: benign}, scope), `card should allow: ${benign}`);
  }

  for (const secret of [
    'token: a1b2c3d4e5f6g7h8',
    'token="9f86d081884c7d659a2feaa0"',
    'token=synthetic-token-alpha-1234567890',
    'Authorization: Basic dXNlcjpwYXNz',
    'Authorization: Token 9f86d081884c7d659a2f',
    'Authorization: Bearer abcdefghijklmnop',
    'access_token: shortval',
    'api_key=shortval',
    'client_secret: shortval',
    'password: hunter2',
  ]) {
    assert.throws(() => noSecrets(secret), {code: 'secret_evidence'}, `should block secret: ${secret}`);
    assert.throws(() => validateCard({...card, content: secret}, scope), {code: 'secret_evidence'}, `card should block: ${secret}`);
  }
});
