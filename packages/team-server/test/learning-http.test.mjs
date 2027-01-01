import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTeamServer} from './support/synthetic-server.mjs';
import {TeamClient} from '../../dsh-plugin/src/team-client.mjs';

const origin = 'http://127.0.0.1:9876';
const tokenA = 'synthetic-member-a-token-123456';
const tokenB = 'synthetic-member-b-token-123456';
const readerToken = 'synthetic-admin-reader-1234567';
const reviewerToken = 'synthetic-admin-reviewer-12345';
const scope = {teamId: 'acme', projectId: 'api'};
const unit = i => Array.from({length: 768}, (_, n) => Number(n === i));
const embedding = {
  fingerprint: 'synthetic-f3-v1',
  dimensions: 768,
  embed: async text => [text.includes('beta') ? unit(1) : unit(0)],
};

function makeCard(overrides = {}) {
  return {
    shareScope: 'shareable',
    kind: 'fact',
    title: 'Runtime Node 24',
    content: 'Use Node 24 for node:sqlite',
    applicability: 'api service',
    sourceType: 'user_assertion',
    createdAt: 1000,
    ...overrides,
  };
}

function makeEvidence(evidenceId, overrides = {}) {
  return {
    evidenceId,
    sourceKind: 'user_assertion',
    observedAt: 1000,
    excerpt: `proof ${evidenceId}`,
    ...overrides,
  };
}

function makeFeedback(feedbackId, evidenceIds, overrides = {}) {
  return {
    feedbackId,
    verdict: 'support',
    comment: `comment ${feedbackId}`,
    basis: 'analysis',
    evaluatedAt: 2000,
    evidenceIds,
    ...overrides,
  };
}

async function pair(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'team-f3-'));
  const admin = {
    origin,
    credentials: [
      {token: readerToken, principalId: 'reader-1', memberships: [{...scope, role: 'reader'}]},
      {token: reviewerToken, principalId: 'reviewer-1', memberships: [{...scope, role: 'reviewer'}]},
    ],
  };
  const app = createTeamServer({
    dataDir,
    tokens: [tokenA, tokenB],
    allowRegistration: false,
    allowAnonymous: options.allowAnonymous ?? false,
    admin,
    embedding,
  });
  t.after(async () => {
    await app.close();
    rmSync(dataDir, {recursive: true, force: true});
  });
  const {port} = await app.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  const endpoint = `${baseUrl}/v4`;
  const a = new TeamClient({endpoint, token: tokenA, ...scope});
  const b = new TeamClient({endpoint, token: tokenB, ...scope});
  const anon = username => new TeamClient({endpoint, token: '', username, ...scope});
  let seq = 0;
  const nextOp = prefix => `${prefix}-${++seq}`;

  const put = (client, cardId, overrides = {}) => client.execute({
    operationId: overrides.operationId ?? nextOp('add'),
    action: 'add',
    cardId,
    payload: {
      card: overrides.card ?? makeCard(),
      evidence: overrides.evidence ?? [makeEvidence(`ev-${cardId}-1`)],
    },
  });

  const addProof = (client, cardId, evidenceId = nextOp('proof'), overrides = {}) => client.execute({
    operationId: overrides.operationId ?? nextOp('obs'),
    action: 'observe',
    cardId,
    payload: {
      evidence: [makeEvidence(evidenceId, overrides)],
    },
  });

  async function adminLogin(token) {
    const res = await fetch(`${baseUrl}/admin/api/session`, {
      method: 'POST',
      headers: {origin, 'content-type': 'application/json'},
      body: JSON.stringify({token}),
    });
    assert.equal(res.status, 200);
    return res.headers.get('set-cookie').split(';')[0];
  }

  async function humanBlock(cardId, blocked = true) {
    const cookie = await adminLogin(reviewerToken);
    const detailRes = await fetch(`${baseUrl}/admin/api/detail`, {
      method: 'POST',
      headers: {cookie, 'content-type': 'application/json'},
      body: JSON.stringify({...scope, cardId}),
    });
    assert.equal(detailRes.status, 200);
    const {result} = await detailRes.json();
    const res = await fetch(`${baseUrl}/admin/api/visibility`, {
      method: 'POST',
      headers: {cookie, origin, 'content-type': 'application/json'},
      body: JSON.stringify({...scope, cardId, blocked, expectedStateVersion: result.stateVersion}),
    });
    assert.equal(res.status, 200);
    return (await res.json()).result;
  }

  async function rawPost(path, body, headers = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {'content-type': 'application/json', ...headers},
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return {status: res.status, body: await res.json()};
  }

  return {dataDir, baseUrl, endpoint, a, b, anon, id: 'card-alpha-1', put, addProof, adminLogin, humanBlock, rawPost};
}

test('foreign-feedback-does-not-transfer-ownership', async t => {
  const {a, b, id, put, addProof} = await pair(t);
  await put(a, id);
  await addProof(b, id);
  await b.execute({
    operationId: 'fb-by-b',
    action: 'feedback',
    cardId: id,
    entityId: 'fb-1',
    payload: {
      feedback: makeFeedback('fb-1', ['ev-b-fb']),
      evidence: [makeEvidence('ev-b-fb', {sourceKind: 'tool', observedAt: 5000})],
    },
  });
  assert.equal((await b.status([id])).items[0].isMine, false);
  assert.equal((await a.status([id])).items[0].isMine, true);
  const detailA = (await a.detail(id, {})).items[0];
  const detailB = (await b.detail(id, {})).items[0];
  assert.equal(detailA.isMine, true);
  assert.equal(detailB.isMine, false);
  // Original direct user source time is unaffected by later tool observation/feedback.
  assert.equal(detailA.firstSourceAt, 1000);
  assert.equal(detailA.lastSourceAt, 1000);
  assert.equal(detailA.sourceTime.trust, 'direct');
});

test('historical-ban', async t => {
  const {a, b, id, put, addProof, humanBlock} = await pair(t);
  await put(a, id);
  await addProof(b, id);
  const beforeFacts = (await a.facts()).revision;
  assert.equal((await a.status([id])).items[0].state, 'visible');
  assert.equal((await a.status([id])).items[0].stateVersion, 0);
  await humanBlock(id, true);
  // facts revision does not act as a ban clock.
  assert.equal((await a.facts()).revision, beforeFacts);
  const blockedStatus = (await a.status([id])).items[0];
  assert.deepEqual(blockedStatus, {cardId: id, state: 'blocked', stateVersion: 1});
  assert.deepEqual((await a.detail(id, {revision: 1})).items, []);
  assert.deepEqual((await a.detail(id, {})).items, []);
  assert.deepEqual((await a.search('Node 24', {})).items, []);
  assert.deepEqual((await a.semanticSearch({fingerprint: embedding.fingerprint, vectors: [unit(0)]})).items, []);
  await assert.rejects(() => addProof(a, id), {code: 'blocked'});
  // Unblock restores readable historical revision.
  await humanBlock(id, false);
  assert.equal((await a.status([id])).items[0].stateVersion, 2);
  const rev1 = (await a.detail(id, {revision: 1})).items[0];
  assert.equal(rev1.revision, 1);
  assert.equal(rev1.evidence.length, 1);
  assert.deepEqual((await a.detail(id, {revision: 99})).items, []);
});

test('rejects v3 routes without touching new store', async t => {
  const {dataDir, rawPost} = await pair(t);
  const before = readdirSync(dataDir).sort();
  for (const path of ['/v3', '/v3/access', '/v3/register', '/v3/projects']) {
    const res = await rawPost(path, {operation: 'facts', ...scope, input: {}}, {authorization: `Bearer ${tokenA}`});
    assert.ok([404, 410].includes(res.status), `${path} returned ${res.status}`);
    assert.equal(res.body.ok, false);
    assert.equal(typeof res.body.error?.code, 'string');
  }
  assert.deepEqual(readdirSync(dataDir).sort(), before);
});

test('same-ID conflict, no title merging, and non-author add denial', async t => {
  const {a, b, id, put} = await pair(t);
  await put(a, id);
  // Same title with a different ID stays two separate cards.
  await put(a, 'card-alpha-2', {card: makeCard({content: 'Different body same title'})});
  assert.equal((await a.search('Runtime Node 24', {})).items.length, 2);
  // Same ID with different body conflicts (409).
  await assert.rejects(() => put(a, id, {card: makeCard({content: 'Overwrite attempt'})}), {code: 'body_conflict', status: 409});
  // Another member cannot claim an existing card ID even with identical body.
  await assert.rejects(() => put(b, id), {code: 'forbidden', status: 403});
});

test('idempotency replays before mutable state checks and rejects changed payload with 409', async t => {
  const {a, id, put, humanBlock} = await pair(t);
  const command = {
    operationId: 'idem-op-1',
    action: 'add',
    cardId: id,
    payload: {card: makeCard(), evidence: [makeEvidence('ev-idem-1')]},
  };
  const first = await a.execute(command);
  const revAfterFirst = (await a.facts()).revision;
  await humanBlock(id, true);
  // Replay returns original receipt even after card is blocked, without advancing revision.
  assert.deepEqual(await a.execute(command), first);
  assert.equal((await a.facts()).revision, revAfterFirst);
  // Same operationId with modified payload returns 409 idempotency_conflict.
  await assert.rejects(
    () => a.execute({...command, payload: {card: makeCard({content: 'Tampered'}), evidence: [makeEvidence('ev-idem-1')]}}),
    {code: 'idempotency_conflict', status: 409},
  );
});

test('anonymous loopback cannot impersonate authenticated users or other declared names', async t => {
  const {a, anon, id, put} = await pair(t, {allowAnonymous: true});
  const aliceAnon = anon('alice');
  const bobAnon = anon('bob');
  await put(a, id);
  assert.equal((await aliceAnon.status([id])).items[0].isMine, false);
  await put(aliceAnon, 'anon-card-1');
  assert.equal((await aliceAnon.status(['anon-card-1'])).items[0].isMine, true);
  assert.equal((await bobAnon.status(['anon-card-1'])).items[0].isMine, false);
  assert.equal((await a.status(['anon-card-1'])).items[0].isMine, false);
});

test('ordinary token cannot block, withdraw, correct, or learn', async t => {
  const {a, id, put, rawPost} = await pair(t);
  await put(a, id);
  for (const action of ['block', 'unblock', 'withdraw', 'correct', 'learn', 'propose']) {
    const res = await rawPost('/v4', {
      ...scope,
      operation: 'execute',
      input: {operationId: `bad-${action}`, action, cardId: id, payload: {}},
    }, {authorization: `Bearer ${tokenA}`});
    assert.ok([400, 403].includes(res.status), `${action} returned ${res.status}`);
    assert.equal(res.body.ok, false);
    assert.equal(typeof res.body.error?.code, 'string');
  }
  assert.equal((await a.status([id])).items[0].state, 'visible');
});

test('admin feedback requires write role, exact origin, and audits separately from visibility', async t => {
  const {baseUrl, a, id, put, adminLogin, humanBlock} = await pair(t);
  await put(a, id);
  const readerCookie = await adminLogin(readerToken);
  const reviewerCookie = await adminLogin(reviewerToken);

  const feedbackPayload = {
    ...scope,
    cardId: id,
    verdict: 'refuted',
    basis: 'user',
    comment: 'Human verified this is outdated',
    evaluatedAt: 9000,
  };
  const deniedReader = await fetch(`${baseUrl}/admin/api/feedback`, {
    method: 'POST',
    headers: {cookie: readerCookie, origin, 'content-type': 'application/json'},
    body: JSON.stringify(feedbackPayload),
  });
  assert.equal(deniedReader.status, 403);

  const deniedOrigin = await fetch(`${baseUrl}/admin/api/feedback`, {
    method: 'POST',
    headers: {cookie: reviewerCookie, origin: 'http://127.0.0.1:1', 'content-type': 'application/json'},
    body: JSON.stringify(feedbackPayload),
  });
  assert.equal(deniedOrigin.status, 403);

  const okRes = await fetch(`${baseUrl}/admin/api/feedback`, {
    method: 'POST',
    headers: {cookie: reviewerCookie, origin, 'content-type': 'application/json'},
    body: JSON.stringify(feedbackPayload),
  });
  assert.equal(okRes.status, 200);
  const {result: fbResult} = await okRes.json();
  assert.equal(fbResult.feedback.actorType, 'human');
  assert.equal(fbResult.feedback.actorId, 'reviewer-1');
  assert.equal(fbResult.feedback.recordedBy, 'reviewer-1');
  assert.equal(fbResult.feedback.verdict, 'refuted');

  // Cannot edit card body through admin feedback.
  const badEdit = await fetch(`${baseUrl}/admin/api/feedback`, {
    method: 'POST',
    headers: {cookie: reviewerCookie, origin, 'content-type': 'application/json'},
    body: JSON.stringify({...feedbackPayload, content: 'Edited body'}),
  });
  assert.equal(badEdit.status, 400);

  await humanBlock(id, true);
  const detailRes = await fetch(`${baseUrl}/admin/api/detail`, {
    method: 'POST',
    headers: {cookie: readerCookie, 'content-type': 'application/json'},
    body: JSON.stringify({...scope, cardId: id}),
  });
  const detail = (await detailRes.json()).result;
  assert.equal(detail.audit.length, 1);
  assert.equal(detail.feedbackAudit.length, 1);
  assert.equal(detail.feedbackAudit[0].actorId, 'reviewer-1');
  assert.equal(detail.card.hasRefutation, true);
  assert.equal(detail.card.content, makeCard().content);
});

test('relations are bidirectional, exclude blocked endpoints, and keep original order', async t => {
  const {a, b, put, humanBlock} = await pair(t);
  await put(a, 'card-1', {card: makeCard({title: 'First', content: 'alpha card'})});
  await put(b, 'card-2', {card: makeCard({title: 'Second', content: 'beta card'})});
  await assert.rejects(() => a.execute({
    operationId: 'self-rel',
    action: 'link',
    cardId: 'card-1',
    entityId: 'rel-self',
    payload: {relation: {relationId: 'rel-self', fromId: 'card-1', toId: 'card-1', description: 'self'}},
  }), {code: 'invalid_ref'});
  await a.execute({
    operationId: 'rel-op-1',
    action: 'link',
    cardId: 'card-1',
    entityId: 'rel-1',
    payload: {relation: {relationId: 'rel-1', fromId: 'card-1', toId: 'card-2', description: 'alpha leads to beta'}},
  });
  const c1 = (await a.detail('card-1', {})).items[0];
  const c2 = (await b.detail('card-2', {})).items[0];
  assert.equal(c1.relations.length, 1);
  assert.equal(c2.relations.length, 1);
  assert.equal(c2.relations[0].fromId, 'card-1');
  assert.equal(c2.relations[0].toId, 'card-2');
  assert.equal(c2.relations[0].description, 'alpha leads to beta');
  await humanBlock('card-2', true);
  const c1After = (await a.detail('card-1', {})).items[0];
  assert.deepEqual(c1After.relations, []);
  const c1Rev1After = (await a.detail('card-1', {revision: 1})).items[0];
  assert.deepEqual(c1Rev1After.relations, []);
  assert.deepEqual((await a.semanticSearch({fingerprint: embedding.fingerprint, vectors: [unit(1)]})).items, []);
  assert.deepEqual((await a.search('beta', {})).items, []);
});

test('detail pagination binds cursor to visibility and sets hasRefutation null when truncated', async t => {
  const {a, id, put, humanBlock} = await pair(t);
  await put(a, id);
  // Add enough feedback rows to overflow the 12000-character page budget.
  for (let i = 0; i < 8; i++) {
    await a.execute({
      operationId: `fb-big-${i}`,
      action: 'feedback',
      cardId: id,
      entityId: `fb-big-${i}`,
      payload: {
        feedback: makeFeedback(`fb-big-${i}`, [`ev-big-${i}`], {
          verdict: i === 7 ? 'refuted' : 'support',
          comment: `c${i}-` + 'x'.repeat(1800),
        }),
        evidence: [makeEvidence(`ev-big-${i}`)],
      },
    });
  }
  const page1 = await a.detail(id, {});
  assert.equal(page1.incomplete, true);
  assert.ok(page1.nextCursor);
  assert.equal(page1.items[0].hasRefutation, null);
  const page2 = await a.detail(id, {cursor: page1.nextCursor});
  assert.equal(page2.items.length, 1);
  assert.equal(page2.items[0].hasRefutation, true);
  // Blocking between pages prevents leaking card data via the old cursor.
  await humanBlock(id, true);
  assert.deepEqual((await a.detail(id, {cursor: page1.nextCursor})).items, []);
});

test('status validates batch bounds and oversized request returns 413 too_large', async t => {
  const {a, rawPost} = await pair(t);
  assert.deepEqual((await a.status(['missing-1'])).items, [{cardId: 'missing-1', state: 'missing', stateVersion: 0}]);
  await assert.rejects(() => a.status([]), {code: 'invalid_shape'});
  await assert.rejects(() => a.status(Array.from({length: 101}, (_, i) => `c-${i}`)), {code: 'invalid_shape'});
  const oversized = await rawPost('/v4', 'x'.repeat(65537), {authorization: `Bearer ${tokenA}`});
  assert.equal(oversized.status, 413);
  assert.equal(oversized.body.error.code, 'too_large');
});

test('feedback rejects cross-card and blocked-card evidenceIds in agent and admin routes', async t => {
  const {baseUrl, a, b, put, adminLogin, humanBlock} = await pair(t);
  await put(a, 'secret-src', {
    evidence: [makeEvidence('ev-secret-only', {excerpt: 'sensitive blocked excerpt'})],
  });
  await put(b, 'target-card', {
    evidence: [makeEvidence('ev-target-own', {excerpt: 'visible own proof'})],
  });
  await humanBlock('secret-src', true);

  // Agent feedback on target-card referencing blocked card's evidenceId must fail.
  await assert.rejects(() => b.execute({
    operationId: 'fb-leak-agent',
    action: 'feedback',
    cardId: 'target-card',
    entityId: 'fb-leak-agent',
    payload: {
      feedback: makeFeedback('fb-leak-agent', ['ev-secret-only']),
      evidence: [],
    },
  }), {code: 'invalid_evidence', status: 400});

  // Admin feedback on target-card referencing blocked card's evidenceId must also fail.
  const reviewerCookie = await adminLogin(reviewerToken);
  const badAdminFb = await fetch(`${baseUrl}/admin/api/feedback`, {
    method: 'POST',
    headers: {cookie: reviewerCookie, origin, 'content-type': 'application/json'},
    body: JSON.stringify({
      ...scope,
      cardId: 'target-card',
      verdict: 'support',
      comment: 'attempt cross-card ref',
      evidenceIds: ['ev-secret-only'],
    }),
  });
  assert.equal(badAdminFb.status, 400);
  assert.equal((await badAdminFb.json()).error.code, 'invalid_evidence');

  // Reusing target-card's own attached evidenceId still succeeds.
  const ownFb = await b.execute({
    operationId: 'fb-own-ev',
    action: 'feedback',
    cardId: 'target-card',
    entityId: 'fb-own-ev',
    payload: {
      feedback: makeFeedback('fb-own-ev', ['ev-target-own']),
      evidence: [],
    },
  });
  assert.equal(ownFb.entityId, 'fb-own-ev');
  const hydrated = (await a.detail('target-card', {})).items[0];
  assert.equal(hydrated.evidence.some(ev => ev.evidenceId === 'ev-secret-only'), false);
  assert.equal(JSON.stringify(hydrated).includes('sensitive blocked excerpt'), false);
});

test('paged ReadPage stays within 12000 serialized chars even with long IDs and real signed cursors', async t => {
  const {a, put} = await pair(t);
  const longId = 'c'.repeat(128);
  await put(a, longId, {
    card: makeCard({content: 'y'.repeat(2000)}),
    evidence: [makeEvidence('e'.repeat(128))],
  });
  for (let i = 0; i < 8; i++) {
    const fbId = `f${i}-` + 'x'.repeat(120);
    const evId = `v${i}-` + 'z'.repeat(120);
    await a.execute({
      operationId: `long-fb-${i}`,
      action: 'feedback',
      cardId: longId,
      entityId: fbId,
      payload: {
        feedback: makeFeedback(fbId, [evId], {
          verdict: i === 7 ? 'refuted' : 'support',
          comment: `c${i}-` + 'm'.repeat(1900),
        }),
        evidence: [makeEvidence(evId, {excerpt: 'q'.repeat(1500)})],
      },
    });
  }
  let cursor;
  let pages = 0;
  do {
    const page = await a.detail(longId, cursor ? {cursor} : {});
    const serialized = JSON.stringify(page);
    assert.ok(serialized.length <= 12000, `page ${pages + 1} length ${serialized.length} > 12000`);
    pages++;
    cursor = page.nextCursor;
  } while (cursor);
  assert.ok(pages >= 3);
});

test('pinned detail(toId, {revision: 1}) stays identical before and after toId advances to rev 2', async t => {
  const {a, b, put, addProof} = await pair(t);
  await put(a, 'from-card', {card: makeCard({title: 'From'})});
  await put(b, 'to-card', {card: makeCard({title: 'To'})});
  await a.execute({
    operationId: 'link-1',
    action: 'link',
    cardId: 'from-card',
    entityId: 'rel-1',
    payload: {relation: {relationId: 'rel-1', fromId: 'from-card', toId: 'to-card', description: 'points to'}},
  });
  // Unpinned view sees the incoming relation.
  assert.equal((await b.detail('to-card', {})).items[0].relations.length, 1);
  // Pinned revision 1 before to-card advances to revision 2.
  const pinnedBefore = (await b.detail('to-card', {revision: 1})).items[0];
  assert.deepEqual(pinnedBefore.relations, []);
  await addProof(b, 'to-card', 'ev-to-2');
  // Pinned revision 1 after to-card advances to revision 2 must match exactly.
  const pinnedAfter = (await b.detail('to-card', {revision: 1})).items[0];
  assert.deepEqual(pinnedAfter, pinnedBefore);
  // Unpinned view still shows the incoming relation at revision 2.
  assert.equal((await b.detail('to-card', {})).items[0].relations.length, 1);
});

test('add replay and malformed add envelope do not call embedding.embed', async t => {
  let embedCalls = 0;
  const dataDir = mkdtempSync(join(tmpdir(), 'team-f3-embed-'));
  const spyEmbedding = {
    fingerprint: 'synthetic-f3-spy',
    dimensions: 768,
    embed: async () => { embedCalls++; return [unit(0)]; },
  };
  const app = createTeamServer({dataDir, tokens: [tokenA], allowRegistration: false, embedding: spyEmbedding});
  t.after(async () => {
    await app.close();
    rmSync(dataDir, {recursive: true, force: true});
  });
  const {port} = await app.listen();
  const endpoint = `http://127.0.0.1:${port}/v4`;
  const client = new TeamClient({endpoint, token: tokenA, ...scope});

  // Malformed add envelope (entityId set on add) must not trigger embedding.
  await assert.rejects(() => client.execute({
    operationId: 'bad-add',
    action: 'add',
    cardId: 'card-bad',
    entityId: 'unexpected',
    payload: {card: makeCard(), evidence: [makeEvidence('ev-bad')]},
  }), {code: 'invalid_shape', status: 400});
  assert.equal(embedCalls, 0);

  const cmd = {
    operationId: 'replay-add',
    action: 'add',
    cardId: 'card-once',
    payload: {card: makeCard(), evidence: [makeEvidence('ev-once')]},
  };
  const first = await client.execute(cmd);
  assert.equal(embedCalls, 1);

  // Idempotent replay must return original receipt without re-embedding.
  assert.deepEqual(await client.execute(cmd), first);
  assert.equal(embedCalls, 1);

  // Same operationId with changed payload must fail with 409 without re-embedding.
  await assert.rejects(
    () => client.execute({...cmd, payload: {card: makeCard({content: 'changed'}), evidence: [makeEvidence('ev-once')]}}),
    {code: 'idempotency_conflict', status: 409},
  );
  assert.equal(embedCalls, 1);
});
