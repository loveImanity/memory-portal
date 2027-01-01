import {registryFor} from './support/registry.mjs';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {MemoryError, digest} from '../src/domain.mjs';
import {createAuthority} from '../src/dsh/authority.mjs';
import {createMemoryHandler} from '../src/dsh/rpc.mjs';
import {createMemoryService} from '../src/memory-service.mjs';
import {openLedger} from '../src/learning/ledger.mjs';
import {createRecall, prioritizeRecallCandidates} from '../src/learning/recall.mjs';
import {createSync} from '../src/learning/sync.mjs';
import {mergeRetrieval} from '../src/retrieval.mjs';
import {TeamClient, TeamResponseError} from '../src/team-client.mjs';
import {createTeamServer} from '../../team-server/test/support/synthetic-server.mjs';
import {makeClock} from './support/learning-clock.mjs';
import {syntheticEmbedding} from './support/synthetic-embedding.mjs';

const WORKSPACE_ID = 'ws-recall-1';
const OTHER_WORKSPACE_ID = 'ws-recall-2';
const TEAM_ID = 'default';
const PROJECT_ID = 'proj-recall';
const ADMIN_ORIGIN = 'http://127.0.0.1:9876';
const TOKEN_A = 'synthetic-token-alpha-1234567890';
const TOKEN_B = 'synthetic-token-bravo-1234567890';
const ADMIN_TOKEN = 'admin-secret-token-1234567890';

function makeTemp(t, prefix = 'mp-f5-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (t) t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function makeOrigin(workspaceId, sessionId, turn, seq, text) {
  return {
    workspaceId,
    sessionId,
    turn,
    startSeq: turn * 10,
    throughSeq: turn * 10 + 9,
    seq,
    role: 'user',
    textDigest: digest(text),
    locator: `session:${sessionId}:${seq}`,
  };
}

function makeEvidence(evidenceId, {
  workspaceId = WORKSPACE_ID,
  sourceKind = 'user_assertion',
  observedAt = 1000,
  excerpt = `Evidence ${evidenceId}`,
  sessionId = 's1',
  turn = 1,
  seq = 11,
  withOrigin = true,
} = {}) {
  return {
    evidenceId,
    sourceKind,
    observedAt,
    excerpt,
    ...(withOrigin ? {origin: makeOrigin(workspaceId, sessionId, turn, seq, excerpt)} : {}),
  };
}

function makeGrant({
  workspaceId = WORKSPACE_ID,
  workspacePath = '/synthetic/workspace',
  sessionId = 's1',
  signal,
  onAssert,
} = {}) {
  const controller = new AbortController();
  const activeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  return {
    workspaceId,
    workspacePath,
    sessionId,
    signal: activeSignal,
    controller,
    assert(mode) {
      activeSignal.throwIfAborted();
      onAssert?.(mode);
      if (mode !== 'read' && mode !== 'write' && mode !== 'source') {
        throw new MemoryError('invalid_operation');
      }
    },
    bind() {},
  };
}

async function startTeam(dir) {
  const server = createTeamServer({
    dataDir: dir,
    tokens: [TOKEN_A, TOKEN_B],
    allowRegistration: false,
    allowAnonymous: false,
    admin: {
      origin: ADMIN_ORIGIN,
      credentials: [{
        token: ADMIN_TOKEN,
        principalId: 'reviewer-1',
        memberships: [{teamId: TEAM_ID, projectId: PROJECT_ID, role: 'reviewer'}],
      }],
    },
  });
  let addr;
  try {
    addr = await server.listen({host: '127.0.0.1', port: 0});
  } catch (error) {
    await server.close();
    throw error;
  }
  return {
    endpoint: `http://127.0.0.1:${addr.port}/v4`,
    adminUrl: `http://127.0.0.1:${addr.port}`,
    server,
    close: () => server.close(),
  };
}

async function adminVisibility(baseUrl, cardId, state, expectedStateVersion = 0) {
  const sessionRes = await fetch(`${baseUrl}/admin/api/session`, {
    method: 'POST',
    headers: {origin: ADMIN_ORIGIN, 'content-type': 'application/json'},
    body: JSON.stringify({token: ADMIN_TOKEN}),
  });
  assert.equal(sessionRes.ok, true);
  const cookie = sessionRes.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const res = await fetch(`${baseUrl}/admin/api/visibility`, {
    method: 'POST',
    headers: {origin: ADMIN_ORIGIN, cookie, 'content-type': 'application/json'},
    body: JSON.stringify({
      teamId: TEAM_ID,
      projectId: PROJECT_ID,
      cardId,
      blocked: state === 'blocked',
      expectedStateVersion,
    }),
  });
  const json = await res.json();
  assert.equal(res.ok, true, `admin visibility failed: ${JSON.stringify(json)}`);
  return json;
}

async function makeHarness(t, {
  withTeam = true,
  configOverrides = {},
  embedding = syntheticEmbedding(),
  wrapClient,
  history,
} = {}) {
  const root = makeTemp(null);
  const clock = makeClock(10000);
  let ledger = null;
  let sync = null;
  let team = null;
  let offline = false;
  let bound = withTeam;
  let contributeRemote = true;
  let writable = true;
  const wire = [];
  const turns = new Map();

  const config = {
    originalTool: true,
    semanticRetrieval: {personal: true, team: true, threshold: 0.74},
    ...configOverrides,
  };

  t.after(async () => {
    try { await sync?.close(); } finally {
      try { ledger?.close(); } catch {}
      try { await team?.close(); } finally {
        rmSync(root, {recursive: true, force: true});
      }
    }
  });

  ledger = openLedger({dir: join(root, 'local'), clock, embedding});
  if (withTeam) {
    team = await startTeam(join(root, 'team'));
  }

  function makeClient(token = TOKEN_A) {
    const raw = new TeamClient({
      endpoint: team.endpoint,
      token,
      teamId: TEAM_ID,
      projectId: PROJECT_ID,
      fetch: async (url, init) => {
        const body = init?.body ? JSON.parse(init.body) : null;
        if (body) wire.push(body);
        if (offline) throw new TypeError('offline');
        return globalThis.fetch(url, init);
      },
    });
    const delegate = {
      browse: (...args) => raw.browse(...args),
      status: (...args) => raw.status(...args),
      detail: (...args) => raw.detail(...args),
      search: (...args) => raw.search(...args),
      semanticSearch: (...args) => raw.semanticSearch(...args),
      execute: (...args) => raw.execute(...args),
      facts: (...args) => raw.facts(...args),
    };
    return wrapClient ? wrapClient(delegate, wire) : raw;
  }

  const resolveTarget = () => {
    if (!bound || !team) return null;
    return {
      client: makeClient(),
      endpoint: team.endpoint,
      teamId: TEAM_ID,
      projectId: PROJECT_ID,
      workspaceId: WORKSPACE_ID,
      actorId: 'agent:s1',
      targetKey: `${team.endpoint}\0${TEAM_ID}\0${PROJECT_ID}`,
      generation: 'gen-1',
      bindingFingerprint: 'b'.repeat(64),
      contributeRemote,
      writable,
    };
  };

  sync = createSync({clock, resolveTarget, ledger});

  const defaultHistory = {
    async readTurn(workspaceId, sessionId, selection) {
      const key = `${workspaceId}:${sessionId}:${selection.turn}`;
      const record = turns.get(key);
      if (!record) return undefined;
      if (record.onRead) await record.onRead(selection);
      return record.data;
    },
    assertMembership(workspaceId, sessionId) {
      assert.equal(workspaceId, WORKSPACE_ID);
      if (!turns.size && sessionId === 'missing') throw new Error('not member');
    },
  };

  const recallApi = createRecall({
    ledger,
    sync,
    embedding,
    history: history ?? defaultHistory,
    getConfig: () => config,
    resolveTarget,
  });

  let seq = 0;
  async function commitOps(operations, {
    workspaceId = WORKSPACE_ID,
    actorId = 'agent:s1',
    actorType = 'agent',
    syncRemote = true,
    key,
    grant = makeGrant({workspaceId}),
  } = {}) {
    seq += 1;
    const batch = {
      workspaceId,
      actorType,
      actorId,
      key: key ?? {kind: 'owner', requestId: `req-${seq}`},
      operations,
      summary: `batch ${seq}`,
    };
    const prepared = await ledger.prepare(batch, grant.signal);
    const receipt = ledger.commit(batch, {prepared});
    if (syncRemote && withTeam && bound && contributeRemote && writable) {
      await sync.afterCommit(receipt, grant);
    }
    return receipt;
  }

  function registerTurn(sessionId, turn, seqNo, text, {workspaceId = WORKSPACE_ID, extraMessages = [], onRead} = {}) {
    const data = {
      sessionId,
      turn,
      throughSeq: turn * 10 + 9,
      entries: [{seq: seqNo, time: 1000, text}],
      original: {
        messages: [
          {seq: seqNo, role: 'user', blocks: [text]},
          ...extraMessages,
        ],
      },
    };
    turns.set(`${workspaceId}:${sessionId}:${turn}`, {data, onRead});
    return data;
  }

  return {
    root,
    clock,
    ledger,
    sync,
    team,
    config,
    wire,
    resolveTarget,
    makeClient,
    commitOps,
    registerTurn,
    browse: recallApi.browse,
    recall: recallApi.recall,
    checkVisible: recallApi.checkVisible,
    setOffline(value) { offline = value; },
    setBound(value) { bound = value; },
    setContributeRemote(value) { contributeRemote = value; },
    setWritable(value) { writable = value; },
    clearWire() { wire.length = 0; },
  };
}

test('read-only shareable detail never reconciles, concurrent ordinary read still does',async t=>{
  const f=await recallCase(t);
  const calls=[];
  const api=createRecall({ledger:f.ledger,getConfig:()=>f.config,resolveTarget:f.resolveTarget,
    sync:{reconcile(card,g){calls.push(g.sessionId);return card;}}});
  const read=(sessionId,readOnly)=>api.recall({...f.grant,sessionId,readOnly},{op:'detail',domain:'personal',cardId:f.cardAId});
  const [page]=await Promise.all([read('private',true),read('ordinary',false)]);
  assert.ok(page.items.length);
  assert.ok(calls.includes('ordinary'));
  assert.ok(!calls.includes('private'));
});

async function recallCase(t, {blockMode = 'remote', shareScope = 'shareable'} = {}) {
  const h = await makeHarness(t, {withTeam: blockMode === 'remote' || shareScope === 'shareable'});
  const grant = makeGrant();
  const originText = 'Original user note confirming the deployment retry flag.';
  h.registerTurn('s1', 1, 11, originText);

  const addReceipt = await h.commitOps([
    {
      action: 'add',
      as: 'a',
      shareScope,
      kind: 'fact',
      title: 'UniqueRecallTargetToken',
      content: 'Primary fact about UniqueRecallTargetToken retry behavior.',
      applicability: 'Deployment jobs',
      sourceType: 'user_assertion',
      evidence: [makeEvidence('ev-a-1', {excerpt: originText, turn: 1, seq: 11})],
    },
    {
      action: 'add',
      as: 'b',
      shareScope,
      kind: 'fact',
      title: 'PeerCardTitle',
      content: 'Secondary card linked to primary card.',
      applicability: 'Deployment jobs',
      sourceType: 'agent_observation',
      evidence: [makeEvidence('ev-b-1', {excerpt: 'Peer evidence', turn: 1, seq: 11, withOrigin: false})],
    },
    {
      action: 'link',
      from: 'a',
      to: 'b',
      description: 'UniqueRecallTargetToken relates to PeerCardTitle',
    },
  ], {grant});

  const cardAId = addReceipt.items.find(item => item.action === 'add' && item.shareScope === shareScope).cardId;
  const cardBId = addReceipt.items.filter(item => item.action === 'add')[1].cardId;

  // Add enough feedback rows to guarantee multiple 12,000-char pages, with refutation on the LAST page.
  const fbOps = [];
  for (let i = 0; i < 18; i++) {
    const isLast = i === 17;
    fbOps.push({
      action: 'feedback',
      target: cardAId,
      verdict: isLast ? 'refuted' : 'support',
      basis: 'analysis',
      comment: `${isLast ? 'FINAL_REFUTATION' : `EVAL_${i}`} ` + 'z'.repeat(900),
      evidence: [makeEvidence(`ev-fb-${i}`, {excerpt: `Feedback excerpt ${i}`, observedAt: 2000 + i, withOrigin: false})],
    });
  }
  await h.commitOps(fbOps, {grant});

  const cardA = h.ledger.card(cardAId);
  const sourceRef = cardA.evidence.find(ev => ev.evidenceId === 'ev-a-1').ref;
  assert.ok(sourceRef);

  return {
    ...h,
    grant,
    cardAId,
    cardBId,
    cardARevision: cardA.revision,
    sourceRef,
    originText,
    read: (cursor) => h.recall(grant, {
      op: 'detail',
      domain: shareScope === 'shareable' ? 'team' : 'personal',
      cardId: cardAId,
      ...(cursor !== undefined ? {cursor} : {}),
    }),
    block: async () => {
      if (blockMode === 'remote') {
        await adminVisibility(h.team.adminUrl, cardAId, 'blocked', 0, 'harmful');
      } else {
        h.ledger.setVisibility(cardAId, {
          workspaceId: WORKSPACE_ID,
          state: 'blocked',
          expectedStateVersion: 0,
          updatedBy: 'owner',
          reason: 'harmful',
        });
      }
    },
    searchBoth: async () => (await h.recall(grant, {
      op: 'search',
      domain: 'both',
      query: 'UniqueRecallTargetToken',
      limit: 10,
    })).items,
    otherEndRelations: async () => (await h.recall(grant, {
      op: 'detail',
      domain: shareScope === 'shareable' ? 'team' : 'personal',
      cardId: cardBId,
    })).items[0]?.relations ?? [],
    source: () => h.recall(grant, {
      op: 'source',
      domain: shareScope === 'shareable' ? 'team' : 'personal',
      cardId: cardAId,
      revision: cardA.revision,
      sourceRef,
    }),
  };
}

test('blocked-between-pages (remote admin block invalidates cursor, both search, peer relations, and cached sourceRef)', async t => {
  const f = await recallCase(t, {blockMode: 'remote', shareScope: 'shareable'});
  const page = await f.read();
  assert.ok(page.nextCursor);
  assert.equal(page.items[0].hasRefutation, true);
  assert.ok(JSON.stringify(page).length <= 12000);

  await f.block();

  await assert.rejects(f.read(page.nextCursor), {code: 'blocked'});
  assert.deepEqual(await f.searchBoth(), []);
  assert.deepEqual(await f.otherEndRelations(), []);
  await assert.rejects(f.source(), {code: 'blocked'});
});

test('blocked-between-pages (local personal block never queries team)', async t => {
  const f = await recallCase(t, {blockMode: 'local', shareScope: 'personal'});
  f.clearWire();
  const page = await f.read();
  assert.ok(page.nextCursor);
  assert.equal(page.items[0].hasRefutation, true);

  await f.block();

  await assert.rejects(f.read(page.nextCursor), {code: 'blocked'});
  assert.deepEqual(await f.searchBoth(), []);
  assert.deepEqual(await f.otherEndRelations(), []);
  await assert.rejects(f.source(), {code: 'blocked'});
  assert.equal(JSON.stringify(f.wire).includes(f.cardAId), false);
});

test('incognito enforces a remote block without persisting the lookup',async t=>{
  const f=await recallCase(t);
  await f.block();
  const changes=()=>f.ledger.db.prepare('SELECT total_changes() AS n').get().n;
  const before=changes();
  const g={...f.grant,readOnly:true};
  assert.deepEqual((await f.recall(g,{op:'detail',domain:'personal',cardId:f.cardAId})).items,[]);
  assert.equal(changes(),before);
});

test('offline retains known-blocked shareable card across all read paths', async t => {
  const f = await recallCase(t, {blockMode: 'remote', shareScope: 'shareable'});
  await f.block();
  // Discover remote block while online.
  await assert.rejects(f.checkVisible(f.grant, [{domain: 'team', cardId: f.cardAId}]), {code: 'blocked'});

  f.setOffline(true);
  assert.deepEqual(await f.searchBoth(), []);
  assert.deepEqual((await f.recall(f.grant, {op: 'detail', domain: 'personal', cardId: f.cardAId})).items, []);
  assert.deepEqual(await f.otherEndRelations(), []);
  await assert.rejects(f.source(), {code: 'blocked'});
  await assert.rejects(f.checkVisible(f.grant, [{domain: 'team', cardId: f.cardAId}]), {code: 'blocked'});
});

test('unknown source time null vs epoch 0 are preserved distinctly', async t => {
  const h = await makeHarness(t, {withTeam: false});
  const grant = makeGrant();
  const receipt = await h.commitOps([
    {
      action: 'add',
      shareScope: 'personal',
      kind: 'fact',
      title: 'TimeEpochZeroCard',
      content: 'Observed at exact epoch zero.',
      applicability: 'time-check',
      sourceType: 'user_assertion',
      evidence: [makeEvidence('ev-zero', {observedAt: 0, excerpt: 'epoch zero', withOrigin: false})],
    },
    {
      action: 'add',
      shareScope: 'personal',
      kind: 'fact',
      title: 'TimeUnknownNullCard',
      content: 'Observed time truly unknown.',
      applicability: 'time-check',
      sourceType: 'user_assertion',
      evidence: [makeEvidence('ev-null', {observedAt: null, excerpt: 'unknown time', withOrigin: false})],
    },
  ], {grant});

  const zeroId = receipt.items[0].cardId;
  const nullId = receipt.items[1].cardId;

  for (const view of ['full', 'summary']) {
    const res = await h.recall(grant, {op: 'search', domain: 'personal', query: 'time-check', view});
    const zero = res.items.find(item => item.cardId === zeroId);
    const unknown = res.items.find(item => item.cardId === nullId);
    assert.strictEqual(zero.firstSourceAt, 0);
    assert.strictEqual(zero.lastSourceAt, 0);
    assert.equal(zero.sourceTime.trust, 'direct');
    assert.strictEqual(unknown.firstSourceAt, null);
    assert.strictEqual(unknown.lastSourceAt, null);
    assert.equal(unknown.sourceTime.trust, 'unknown');
    if (view === 'summary') assert.equal(zero.detailsOmitted, true);
  }

  const evZero = (await h.recall(grant, {op: 'evidence', domain: 'personal', cardId: zeroId})).items[0];
  const evNull = (await h.recall(grant, {op: 'evidence', domain: 'personal', cardId: nullId})).items[0];
  assert.strictEqual(evZero.evidence[0].observedAt, 0);
  assert.strictEqual(evNull.evidence[0].observedAt, null);
});

test('same-title cards with different cardIds are never merged in mergeRetrieval or recall', async t => {
  const c1 = {cardId: 'card-1', title: 'Duplicate Title'};
  const c2 = {cardId: 'card-2', title: 'Duplicate Title'};
  assert.deepEqual(mergeRetrieval([c1], [c2, c1], 5).map(c => c.cardId), ['card-1', 'card-2']);
  assert.deepEqual(mergeRetrieval([{id: 'old-1'}], [{id: 'old-2'}, {id: 'old-1'}], 5).map(c => c.id), ['old-1', 'old-2']);

  const h = await makeHarness(t, {withTeam: true});
  const grant = makeGrant();
  const r = await h.commitOps([
    {
      action: 'add',
      shareScope: 'personal',
      kind: 'fact',
      title: 'SharedIdenticalHeading',
      content: 'First distinct body.',
      applicability: 'merge-check',
      sourceType: 'agent_observation',
      evidence: [makeEvidence('ev-m1', {excerpt: 'one', withOrigin: false})],
    },
    {
      action: 'add',
      shareScope: 'shareable',
      kind: 'fact',
      title: 'SharedIdenticalHeading',
      content: 'Second distinct body.',
      applicability: 'merge-check',
      sourceType: 'agent_observation',
      evidence: [makeEvidence('ev-m2', {excerpt: 'two', withOrigin: false})],
    },
  ], {grant});

  const ids = r.items.map(i => i.cardId).sort();
  const res = await h.recall(grant, {op: 'search', domain: 'both', query: 'SharedIdenticalHeading', limit: 10});
  assert.deepEqual(res.items.map(i => i.cardId).sort(), ids);
});

test('multi-page feedback iteration has zero duplicates, zero drops, and reports hasRefutation=true on page 1', async t => {
  const h = await makeHarness(t, {withTeam: false});
  const grant = makeGrant();
  const add = await h.commitOps([{
    action: 'add',
    shareScope: 'personal',
    kind: 'fact',
    title: 'MultiPageFeedbackCard',
    content: 'Card with many feedbacks.',
    applicability: 'paging-check',
    sourceType: 'agent_observation',
    evidence: [makeEvidence('ev-mp-0', {excerpt: 'initial', withOrigin: false})],
  }], {grant});
  const cardId = add.items[0].cardId;
  const expectedIds = [];
  const fbOps = [];
  for (let i = 0; i < 20; i++) {
    fbOps.push({
      action: 'feedback',
      target: cardId,
      verdict: i === 19 ? 'refuted' : 'support',
      basis: 'execution',
      comment: `FB_${String(i).padStart(2, '0')} ` + 'm'.repeat(900),
      evidence: [makeEvidence(`ev-mp-fb-${i}`, {excerpt: `fb-${i}`, observedAt: 3000 + i, withOrigin: false})],
    });
  }
  const fbReceipt = await h.commitOps(fbOps, {grant});
  for (const item of fbReceipt.items) expectedIds.push(item.entityId);

  const seenIds = [];
  let cursor;
  let pages = 0;
  let firstPage;
  do {
    const page = await h.recall(grant, {
      op: 'detail',
      domain: 'personal',
      cardId,
      ...(cursor !== undefined ? {cursor} : {}),
    });
    if (pages === 0) firstPage = page;
    assert.ok(JSON.stringify(page).length <= 12000);
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0].hasRefutation, true);
    for (const fb of page.items[0].feedbacks) seenIds.push(fb.feedbackId);
    cursor = page.nextCursor;
    pages += 1;
    assert.ok(pages < 30, 'pagination loop guard');
  } while (cursor !== null);

  assert.ok(pages >= 2, `expected multi-page result, got ${pages}`);
  assert.equal(firstPage.items[0].hasRefutation, true);
  assert.equal(seenIds.length, expectedIds.length);
  assert.equal(new Set(seenIds).size, expectedIds.length);
  assert.deepEqual([...seenIds].sort(), [...expectedIds].sort());
});

test('remote truncated detail keeps hasRefutation=null when unknown and true when seen', async t => {
  const mkCard = (feedbacks, hasRefutation) => ({
    cardId: 'remote-trunc-1',
    revision: 5,
    contentRevision: 1,
    shareScope: 'shareable',
    kind: 'fact',
    title: 'Truncated Remote',
    content: 'Body',
    applicability: 'scope',
    sourceType: 'agent_observation',
    firstSourceAt: null,
    lastSourceAt: null,
    sourceTime: {trust: 'unknown', usable: 0, total: 0},
    evidence: [],
    feedbacks,
    relations: [],
    hasRefutation,
    isMine: false,
  });

  let mode = 'unknown';
  const h = await makeHarness(t, {
    withTeam: true,
    wrapClient: (raw) => ({
      ...raw,
      async status(ids) {
        return {items: ids.map(cardId => ({cardId, state: 'visible', stateVersion: 0, revision: 5, isMine: false}))};
      },
      async detail() {
        return {
          items: [mkCard(
            [{
              feedbackId: 'fb-1',
              cardId: 'remote-trunc-1',
              actorType: 'agent',
              actorId: 'other',
              recordedBy: 'other',
              evaluatedAt: null,
              recordedAt: 10,
              basis: 'analysis',
              verdict: mode === 'seen' ? 'refuted' : 'support',
              comment: 'partial',
              evidenceIds: [],
            }],
            mode === 'seen' ? true : null,
          )],
          nextCursor: null,
          incomplete: true,
        };
      },
    }),
  });
  const grant = makeGrant();

  const p1 = await h.recall(grant, {op: 'detail', domain: 'team', cardId: 'remote-trunc-1'});
  assert.equal(p1.incomplete, true);
  assert.strictEqual(p1.items[0].hasRefutation, null);

  mode = 'seen';
  const p2 = await h.recall(grant, {op: 'detail', domain: 'team', cardId: 'remote-trunc-1'});
  assert.equal(p2.incomplete, true);
  assert.strictEqual(p2.items[0].hasRefutation, true);
});

test('personal card and its relations never leak to team and never query team with personal IDs', async t => {
  const h = await makeHarness(t, {withTeam: true});
  const grant = makeGrant();
  const r = await h.commitOps([
    {
      action: 'add',
      as: 'p',
      shareScope: 'personal',
      kind: 'preference',
      title: 'PrivateSecretCard',
      content: 'Personal preference value.',
      applicability: 'leak-check',
      sourceType: 'user_assertion',
      evidence: [makeEvidence('ev-priv', {excerpt: 'private', withOrigin: false})],
    },
    {
      action: 'add',
      as: 's',
      shareScope: 'shareable',
      kind: 'fact',
      title: 'SharedPeerCard',
      content: 'Shareable team fact.',
      applicability: 'leak-check',
      sourceType: 'agent_observation',
      evidence: [makeEvidence('ev-pub', {excerpt: 'public', withOrigin: false})],
    },
    {
      action: 'link',
      from: 'p',
      to: 's',
      description: 'Personal note references team fact',
    },
  ], {grant});

  const personalId = r.items[0].cardId;
  const shareableId = r.items[1].cardId;
  h.clearWire();

  const teamSearch = await h.recall(grant, {op: 'search', domain: 'team', query: 'PrivateSecretCard'});
  assert.deepEqual(teamSearch.items, []);
  const teamDetail = await h.recall(grant, {op: 'detail', domain: 'team', cardId: personalId});
  assert.deepEqual(teamDetail.items, []);
  await h.checkVisible(grant, [{domain: 'personal', cardId: personalId}]);
  const sharedDetail = await h.recall(grant, {op: 'detail', domain: 'team', cardId: shareableId});
  assert.equal(sharedDetail.items.length, 1);
  assert.deepEqual(sharedDetail.items[0].relations, []);

  assert.equal(JSON.stringify(h.wire).includes(personalId), false);
  assert.equal(JSON.stringify(h.wire).includes('Personal note references team fact'), false);
});

test('checkVisible never triggers sync/detail/execute/backfill and rejects blocked cards', async t => {
  const h = await makeHarness(t, {withTeam: true});
  const grant = makeGrant();
  // Commit locally WITHOUT calling sync.afterCommit so remote is missing this card.
  const r = await h.commitOps([{
    action: 'add',
    shareScope: 'shareable',
    kind: 'fact',
    title: 'LocalOnlyMissingRemote',
    content: 'Not yet uploaded.',
    applicability: 'check-visible',
    sourceType: 'agent_observation',
    evidence: [makeEvidence('ev-cv-1', {excerpt: 'cv', withOrigin: false})],
  }], {grant, syncRemote: false});
  const cardId = r.items[0].cardId;
  h.clearWire();

  await h.checkVisible(grant, [{domain: 'team', cardId}]);
  await h.clock.advance(120000);
  await h.clock.advance(240000);

  const ops = h.wire.map(entry => entry.operation);
  assert.deepEqual(ops, ['status']);

  // Upload now, then block remotely and verify checkVisible throws blocked without execute/detail.
  await h.sync.afterCommit(r, grant);
  await adminVisibility(h.team.adminUrl, cardId, 'blocked', 0, 'blocked');
  h.clearWire();

  await assert.rejects(h.checkVisible(grant, [{domain: 'team', cardId}]), {code: 'blocked'});
  assert.deepEqual(h.wire.map(entry => entry.operation), ['status']);
});

test('team semantic search never falls back to plaintext; personal lexical works when embedding fails', async t => {
  const h1 = await makeHarness(t, {
    withTeam: true,
    wrapClient: (raw) => ({
      ...raw,
      async semanticSearch() {
        throw new MemoryError('invalid_operation');
      },
    }),
  });
  const grant1 = makeGrant();
  await h1.commitOps([{
    action: 'add',
    shareScope: 'personal',
    kind: 'fact',
    title: 'FallbackCheckNode',
    content: 'Personal lexical hit.',
    applicability: 'fallback',
    sourceType: 'agent_observation',
    evidence: [makeEvidence('ev-fb-ok', {excerpt: 'ok', withOrigin: false})],
  }], {grant: grant1});
  h1.clearWire();

  await assert.rejects(h1.recall(grant1, {op: 'search', domain: 'team', query: 'FallbackCheckNode'}), {code: 'semantic_unavailable'});
  assert.equal(h1.wire.filter(entry => entry.operation === 'search').length, 0);

  const bothRes = await h1.recall(grant1, {op: 'search', domain: 'both', query: 'FallbackCheckNode'});
  assert.equal(bothRes.incomplete, true);
  assert.equal(bothRes.items.length, 1);
  assert.equal(bothRes.items[0].title, 'FallbackCheckNode');
  assert.equal(h1.wire.filter(entry => entry.operation === 'search').length, 0);

  // Broken local embedding provider: personal lexical still succeeds; team fails without plaintext search.
  const brokenEmbed = {fingerprint: 'broken-v1', dimensions: 768, async embed() { throw new Error('model down'); }};
  const h2 = await makeHarness(t, {withTeam: true, embedding: brokenEmbed});
  const grant2 = makeGrant();
  await h2.commitOps([{
    action: 'add',
    shareScope: 'personal',
    kind: 'fact',
    title: 'LexicalStillWorks',
    content: 'Works without embedding.',
    applicability: 'fallback',
    sourceType: 'agent_observation',
    evidence: [makeEvidence('ev-lex-ok', {excerpt: 'lex', withOrigin: false})],
  }], {grant: grant2});
  h2.clearWire();

  const personalRes = await h2.recall(grant2, {op: 'search', domain: 'personal', query: 'LexicalStillWorks'});
  assert.equal(personalRes.items.length, 1);
  assert.equal(personalRes.items[0].title, 'LexicalStillWorks');

  await assert.rejects(h2.recall(grant2, {op: 'search', domain: 'team', query: 'LexicalStillWorks'}), {code: 'semantic_unavailable'});
  assert.equal(h2.wire.filter(entry => entry.operation === 'search').length, 0);
});

test('cursor rejects tampering, scope/op/query mismatch, and post-restore stateVersion change', async t => {
  const f = await recallCase(t, {blockMode: 'local', shareScope: 'personal'});
  const page = await f.read();
  assert.ok(page.nextCursor);

  await assert.rejects(f.read(page.nextCursor + 'x'), {code: 'invalid_cursor'});
  await assert.rejects(f.recall(makeGrant({workspaceId: OTHER_WORKSPACE_ID}), {
    op: 'detail',
    domain: 'personal',
    cardId: f.cardAId,
    cursor: page.nextCursor,
  }), {code: 'invalid_cursor'});
  await assert.rejects(f.recall(f.grant, {
    op: 'evidence',
    domain: 'personal',
    cardId: f.cardAId,
    cursor: page.nextCursor,
  }), {code: 'invalid_cursor'});
  await assert.rejects(f.recall(f.grant, {
    op: 'detail',
    domain: 'team',
    cardId: f.cardAId,
    cursor: page.nextCursor,
  }), {code: 'invalid_cursor'});

  // Block and explicitly restore -> stateVersion increases from 0 to 2, old cursor must fail.
  f.ledger.setVisibility(f.cardAId, {
    workspaceId: WORKSPACE_ID,
    state: 'blocked',
    expectedStateVersion: 0,
    updatedBy: 'owner',
    reason: 'temp',
  });
  f.ledger.setVisibility(f.cardAId, {
    workspaceId: WORKSPACE_ID,
    state: 'visible',
    expectedStateVersion: 1,
    updatedBy: 'owner',
    reason: 'restored',
  });
  await assert.rejects(f.read(page.nextCursor), {code: 'invalid_cursor'});
});

test('source origin enforces originalTool, grant, budget, surrogate safety, and mid-read remote block', async t => {
  const f = await recallCase(t, {blockMode: 'remote', shareScope: 'shareable'});
  const longReply = 'R' + '😀'.repeat(4500);
  f.registerTurn('s1', 1, 11, f.originText, {
    extraMessages: [{seq: 12, role: 'assistant', blocks: [longReply]}],
  });

  // Paginated source read respects 8000-char budget and never splits UTF-16 surrogate pairs.
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
  const first = await f.source();
  assert.ok(JSON.stringify(first).length <= 8000);
  assert.ok(first.nextCursor);
  assert.equal(lone.test(JSON.stringify(first.output)), false);

  const second = await f.recall(f.grant, {
    op: 'source',
    domain: 'team',
    cardId: f.cardAId,
    revision: f.cardARevision,
    sourceRef: f.sourceRef,
    cursor: first.nextCursor,
  });
  assert.ok(JSON.stringify(second).length <= 8000);
  assert.equal(lone.test(JSON.stringify(second.output)), false);

  // Disabled originalTool fails closed.
  f.config.originalTool = false;
  await assert.rejects(f.source(), {code: 'original_unavailable'});
  f.config.originalTool = true;

  // Missing/tampered sourceRef fails closed.
  await assert.rejects(f.recall(f.grant, {
    op: 'source',
    domain: 'team',
    cardId: f.cardAId,
    revision: f.cardARevision,
    sourceRef: 'x'.repeat(43),
  }), {code: 'original_unavailable'});

  // Block happening DURING disk read is caught by re-authorization after read.
  let blockedOnce = false;
  f.registerTurn('s1', 1, 11, f.originText, {
    onRead: async () => {
      if (!blockedOnce) {
        blockedOnce = true;
        await f.block();
      }
    },
  });
  await assert.rejects(f.source(), {code: 'blocked'});
});

test('remote-only card is returned directly without copying into local ledger', async t => {
  const h = await makeHarness(t, {withTeam: true});
  const otherClient = h.makeClient(TOKEN_B);
  const remoteCardId = 'remote-only-card-1';
  await otherClient.execute({
    operationId: 'op_remote_only_add_1',
    action: 'add',
    cardId: remoteCardId,
    payload: {
      card: {
        shareScope: 'shareable',
        kind: 'fact',
        title: 'RemotePeerContribution node',
        content: 'Contributed by another member about node.',
        applicability: 'team-only node',
        sourceType: 'agent_observation',
      },
      evidence: [{
        evidenceId: 'ev-remote-1',
        sourceKind: 'agent_observation',
        observedAt: 0,
        excerpt: 'remote excerpt',
      }],
    },
  });

  const grant = makeGrant();
  const res = await h.recall(grant, {op: 'search', domain: 'team', query: 'node'});
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].cardId, remoteCardId);
  assert.equal(res.items[0].isMine, false);
  assert.strictEqual(res.items[0].firstSourceAt, null);
  assert.equal(res.items[0].evidence[0].observedAt, 0);
  assert.strictEqual(res.items[0].evidence[0].ref, null);
  assert.equal(h.ledger.card(remoteCardId, {includeBlocked: true}), null);
});

test('owner browse confirms sharing against the bound team, preserves semantic search and hides remote blocks', async t => {
  const h = await recallCase(t);
  const owner = {...h.grant, owner: true};
  const input = {query: 'UniqueRecallTargetToken', page: 1, limit: 10, filter: 'all'};
  const find = async () => (await h.browse(owner, input)).items.find(c => c.cardId === h.cardAId);
  assert.equal((await find()).visibility.remoteSyncStatus, 'verified');
  h.setOffline(true);
  assert.equal((await find()).visibility.remoteSyncStatus, 'unverified');
  h.setOffline(false);
  await h.block();
  assert.equal(await find(), undefined);
  const blocked = h.ledger.getVisibility(h.cardAId);
  h.ledger.setVisibility(h.cardAId, {workspaceId: WORKSPACE_ID, state: 'visible', expectedStateVersion: blocked.stateVersion, updatedBy: 'owner'});
  h.setBound(false);
  assert.notEqual((await find()).visibility.remoteSyncStatus, 'verified', 'restoring visibility does not confirm sharing with a new or unbound team');
});

test('existing manual, bulk and automatic task receipts resolve to human origins on browse and detail', async t => {
  const h = await makeHarness(t, {withTeam:false});
  const g = {...makeGrant(),owner:true};
  for (const trigger of ['manual','bulk','auto']) {
    const taskId = `task-${trigger}`;
    h.ledger.db.prepare(`INSERT INTO tasks(task_id,workspace_id,session_id,trigger,fence,state,started_at,deadline_at,selection_json) VALUES (?,?,'s1',?,'f','succeeded',0,1,'[]')`).run(taskId,WORKSPACE_ID,trigger);
    const receipt=await h.commitOps([{action:'add',as:'a',shareScope:'personal',kind:'fact',title:trigger,content:'Synthetic content',applicability:'test',sourceType:'user_assertion',evidence:[makeEvidence(`ev-${trigger}`)]}],{actorType:'review_agent',key:{kind:'review',taskId}});
    const cardId=receipt.items[0].cardId;
    const list=await h.browse(g,{query:'',page:1,limit:10,filter:'all'});
    assert.equal(list.items.find(c=>c.cardId===cardId).originKind,trigger);
    assert.equal((await h.recall(g,{op:'detail',domain:'personal',cardId})).items[0].originKind,trigger);
  }
});

test('team browse paginates authorized cards, filters before paging and never sends semantic query text', async t=>{
  const h=await makeHarness(t);
  const g={...makeGrant(),owner:true};
  const input={query:'',page:2,limit:10,filter:'all'};
  const receipt=await h.commitOps(Array.from({length:12},(_,i)=>({action:'add',as:`a${i}`,shareScope:'shareable',kind:'fact',title:`Shared ${i}`,content:'Synthetic data',applicability:'test',sourceType:'user_assertion',evidence:[makeEvidence(`ev-page-${i}`)]})));
  await adminVisibility(h.team.adminUrl,receipt.items[0].cardId,'blocked',0,'harmful');
  const last=await h.browse(g,input,'team');
  assert.equal(last.total,11);assert.equal(last.matched,11);assert.equal(last.items.length,1);assert.equal(last.page,2);
  assert.equal(last.items[0].isMine,true);
  const empty=await h.browse(g,{...input,page:1,filter:'pitfall'},'team');
  assert.equal(empty.total,11);assert.equal(empty.matched,0);assert.equal(empty.items.length,0);
  h.clearWire();await h.browse(g,{...input,page:1,query:'SensitiveNeedle'},'team');
  assert.ok(h.wire.some(r=>r.operation==='browse'&&r.input.vectors));assert.doesNotMatch(JSON.stringify(h.wire),/SensitiveNeedle/);
  const localBlock = receipt.items[1].cardId;
  h.ledger.setVisibility(localBlock,{workspaceId:WORKSPACE_ID,state:'blocked',expectedStateVersion:0,updatedBy:'owner'});
  const adjusted=await h.browse(g,input,'team');
  assert.equal(adjusted.total,10);assert.equal(adjusted.matched,10);assert.equal(adjusted.page,1);
  assert.equal(adjusted.items.length,10);assert.ok(!adjusted.items.some(c=>c.cardId===localBlock));
  const personal=await h.browse(g,{...input,page:1,filter:'pitfall'});
  assert.equal(personal.total,10);assert.equal(personal.matched,0);
});

test('team browse rejects a revoked grant, preserves remote refutation and reclamps after a late block',async t=>{
  let mode='normal';
  const h=await makeHarness(t,{wrapClient:client=>({...client,
    async browse(...args){const result=await client.browse(...args);for(const row of result.items)row.hasRefutation=true;return result;},
    async status(ids,signal){
      if(mode==='deny')throw new TeamResponseError('forbidden',403);
      if(mode==='offline')throw new MemoryError('remote_unavailable');
      if(mode==='block'){mode='normal';return {items:[{cardId:ids[0],state:'blocked',stateVersion:1}]};}
      return client.status(ids,signal);
    },
  })});
  await h.commitOps(Array.from({length:11},(_,i)=>({action:'add',as:`a${i}`,shareScope:'shareable',kind:'fact',title:`Shared ${i}`,content:'Synthetic data',applicability:'test',sourceType:'user_assertion',evidence:[makeEvidence(`ev-late-${i}`)]})));
  h.setContributeRemote(false);
  const browse=()=>h.browse({...makeGrant(),owner:true},{query:'',page:2,limit:10,filter:'all'},'team');
  mode='deny';await assert.rejects(browse(),e=>['forbidden','team_credentials_unavailable'].includes(e.code));
  mode='offline';const offline=await browse();assert.equal(offline.items[0].hasRefutation,true);assert.equal(offline.items[0].verified,false);
  mode='block';const reduced=await browse();assert.equal(reduced.total,10);assert.equal(reduced.page,1);assert.equal(reduced.items.length,10);
});

test('rpc exposes blocked safely and accepts cursor/view on read', async t => {
  const owner = {principal: {kind: 'owner'}, signal: new AbortController().signal};
  const handler = createMemoryHandler({
    getRuntime: () => ({
      authority: {
        forOwner: () => ({
          atWorkspace: () => ({}),
        }),
      },
      service: {
        read: async () => { throw new MemoryError('blocked'); },
        manage: async () => ({revision: '1', value: {state: 'visible'}}),
      },
    }),
    workspaceRegistry: {list: () => []},
    getConfig: () => ({}),
  });
  const blockedReply = await handler('read', {domain: 'personal', operation: 'detail', input: {cardId: 'c1', view: 'summary'}}, undefined, owner);
  assert.equal(blockedReply.ok, false);
  assert.equal(blockedReply.error.code, 'blocked');
});

test('revocation mid-read aborts without returning stale data', async t => {
  let grant;
  const h = await makeHarness(t, {
    withTeam: true,
    wrapClient: (raw) => ({
      ...raw,
      async search(...args) {
        const res = await raw.search(...args);
        grant.controller.abort(new MemoryError('request_aborted'));
        return res;
      },
      async semanticSearch(...args) {
        const res = await raw.semanticSearch(...args);
        grant.controller.abort(new MemoryError('request_aborted'));
        return res;
      },
    }),
  });
  grant = makeGrant();
  await h.commitOps([{
    action: 'add',
    shareScope: 'shareable',
    kind: 'fact',
    title: 'RevokeMidFlightCard',
    content: 'Body',
    applicability: 'revoke',
    sourceType: 'agent_observation',
    evidence: [makeEvidence('ev-rev-1', {excerpt: 'rev', withOrigin: false})],
  }], {grant});

  await assert.rejects(h.recall(grant, {op: 'search', domain: 'team', query: 'RevokeMidFlightCard'}));
});

test('unverified and conflict syncState keep hasRefutation=null unless locally refuted', async t => {
  const h = await makeHarness(t, {withTeam: true});
  const grant = makeGrant();
  const add = await h.commitOps([{
    action: 'add',
    shareScope: 'shareable',
    kind: 'fact',
    title: 'SyncStateRefutationCard',
    content: 'Initial shareable fact.',
    applicability: 'sync-state',
    sourceType: 'agent_observation',
    evidence: [makeEvidence('ev-ss-1', {excerpt: 'ss', withOrigin: false})],
  }], {grant});
  const cardId = add.items[0].cardId;
  await h.commitOps([{
    action: 'feedback',
    target: cardId,
    verdict: 'support',
    basis: 'analysis',
    comment: 'No local refutation yet.',
    evidence: [makeEvidence('ev-ss-fb', {excerpt: 'support', withOrigin: false})],
  }], {grant});

  // 1. Offline -> syncState: 'unverified'.
  h.setOffline(true);
  for (const q of [
    {op: 'detail', domain: 'personal', cardId},
    {op: 'search', domain: 'personal', query: 'SyncStateRefutationCard'},
    {op: 'search', domain: 'both', query: 'SyncStateRefutationCard'},
  ]) {
    const res = await h.recall(grant, q);
    assert.equal(res.incomplete, true, `expected incomplete for ${JSON.stringify(q)}`);
    assert.strictEqual(res.items[0].hasRefutation, null, `expected null hasRefutation for ${JSON.stringify(q)}`);
  }

  // 2. Conflict on remote body -> syncState: 'conflict'.
  h.setOffline(false);
  const conflictH = await makeHarness(t, {
    withTeam: true,
    wrapClient: raw => ({
      ...raw,
      async status(ids) {
        return {items: ids.map(id => ({cardId: id, state: 'visible', stateVersion: 0, revision: 1, isMine: true}))};
      },
      async detail(id) {
        return {
          items: [{
            cardId: id,
            revision: 1,
            contentRevision: 1,
            shareScope: 'shareable',
            kind: 'fact',
            title: 'ConflictSyncCard',
            content: 'DIFFERENT REMOTE CONTENT',
            applicability: 'conflict',
            sourceType: 'agent_observation',
            firstSourceAt: null,
            lastSourceAt: null,
            sourceTime: {trust: 'unknown', usable: 0, total: 0},
            evidence: [],
            feedbacks: [],
            relations: [],
            hasRefutation: false,
            isMine: true,
          }],
          nextCursor: null,
          incomplete: false,
        };
      },
    }),
  });
  const cfAdd = await conflictH.commitOps([{
    action: 'add',
    shareScope: 'shareable',
    kind: 'fact',
    title: 'ConflictSyncCard',
    content: 'LOCAL CONTENT',
    applicability: 'conflict',
    sourceType: 'agent_observation',
    evidence: [makeEvidence('ev-cf-2', {excerpt: 'cf2', withOrigin: false})],
  }], {grant, syncRemote: false});
  const cfId = cfAdd.items[0].cardId;
  const cfRes = await conflictH.recall(grant, {op: 'detail', domain: 'team', cardId: cfId});
  assert.equal(cfRes.incomplete, true);
  assert.strictEqual(cfRes.items[0].hasRefutation, null);

  // 3. Adding a local refutation preserves hasRefutation=true while keeping incomplete=true offline.
  await h.commitOps([{
    action: 'feedback',
    target: cardId,
    verdict: 'refuted',
    basis: 'analysis',
    comment: 'Local refutation known.',
    evidence: [makeEvidence('ev-ss-ref', {excerpt: 'refuted', withOrigin: false})],
  }], {grant, syncRemote: false});
  h.setOffline(true);
  const refutedRes = await h.recall(grant, {op: 'detail', domain: 'personal', cardId});
  assert.equal(refutedRes.incomplete, true);
  assert.strictEqual(refutedRes.items[0].hasRefutation, true);
});

test('recallSource enforces domain and refuses personal card origins under domain=team', async t => {
  const h = await makeHarness(t, {withTeam: true});
  const grant = makeGrant();
  const originText = 'Private personal turn text that must not appear under domain=team.';
  h.registerTurn('s1', 2, 21, originText);
  const add = await h.commitOps([{
    action: 'add',
    shareScope: 'personal',
    kind: 'preference',
    title: 'PrivateSourceOnly',
    content: 'Personal content.',
    applicability: 'source-domain',
    sourceType: 'user_assertion',
    evidence: [makeEvidence('ev-ps-1', {excerpt: originText, turn: 2, seq: 21})],
  }], {grant});
  const personalId = add.items[0].cardId;
  const card = h.ledger.card(personalId);
  const sourceRef = card.evidence[0].ref;
  assert.ok(sourceRef);
  h.clearWire();

  await assert.rejects(
    h.recall(grant, {op: 'source', domain: 'team', cardId: personalId, revision: card.revision, sourceRef}),
    {code: 'original_unavailable'},
  );
  await assert.rejects(
    h.recall(grant, {op: 'source', domain: 'team', sourceRef}),
    {code: 'original_unavailable'},
  );
  assert.equal(JSON.stringify(h.wire).includes(personalId), false);

  const personalRead = await h.recall(grant, {op: 'source', domain: 'personal', cardId: personalId, revision: card.revision, sourceRef});
  assert.equal(personalRead.output.messages[0].text, originText);
});

test('cursor invalidates on remote block-then-restore for local shareable card and checks local stateVersion offline', async t => {
  const f = await recallCase(t, {blockMode: 'remote', shareScope: 'shareable'});
  const page1 = await f.read();
  assert.ok(page1.nextCursor);

  // Part A: remote block (v1) then restore (v2) while local visibility stateVersion stays 0.
  await adminVisibility(f.team.adminUrl, f.cardAId, 'blocked', 0);
  await adminVisibility(f.team.adminUrl, f.cardAId, 'visible', 1);
  assert.equal(f.ledger.getVisibility(f.cardAId).stateVersion, 0);
  await assert.rejects(f.read(page1.nextCursor), {code: 'invalid_cursor'});

  // Part B: offline still enforces local stateVersion changes (local block + restore).
  const page2 = await f.read();
  assert.ok(page2.nextCursor);
  f.setOffline(true);
  f.ledger.setVisibility(f.cardAId, {
    workspaceId: WORKSPACE_ID,
    state: 'blocked',
    expectedStateVersion: 0,
    updatedBy: 'owner',
    reason: 'temp-off',
  });
  f.ledger.setVisibility(f.cardAId, {
    workspaceId: WORKSPACE_ID,
    state: 'visible',
    expectedStateVersion: 1,
    updatedBy: 'owner',
    reason: 'restore-off',
  });
  await assert.rejects(f.read(page2.nextCursor), {code: 'invalid_cursor'});
});

test('direct recall always fits within 12000-char budget even for oversized pitfall and escaped elements', async t => {
  const h = await makeHarness(t, {withTeam: false});
  const grant = makeGrant();
  const quotes = '"'.repeat(2000);
  const add = await h.commitOps([{
    action: 'add',
    shareScope: 'personal',
    kind: 'pitfall',
    title: 'T' + '😀'.repeat(120),
    content: 'C'.repeat(6000),
    applicability: 'A'.repeat(1000),
    pitfall: {
      symptom: 'S'.repeat(2000),
      cause: 'U'.repeat(2000),
      resolution: 'R'.repeat(2000),
      verification: 'V'.repeat(2000),
    },
    sourceType: 'agent_experience',
    evidence: [makeEvidence('ev-huge-1', {excerpt: quotes, withOrigin: false})],
  }], {grant});
  const cardId = add.items[0].cardId;
  await h.commitOps([{
    action: 'feedback',
    target: cardId,
    verdict: 'refuted',
    basis: 'execution',
    comment: quotes,
    evidence: [makeEvidence('ev-huge-2', {excerpt: quotes, withOrigin: false})],
  }], {grant});

  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
  let cursor;
  let pages = 0;
  do {
    const page = await h.recall(grant, {op: 'detail', domain: 'personal', cardId, ...(cursor !== undefined ? {cursor} : {})});
    const raw = JSON.stringify(page);
    assert.ok(raw.length <= 12000, `page ${pages} exceeded budget: ${raw.length}`);
    assert.equal(page.incomplete, true);
    assert.equal(page.items[0].hasRefutation, true);
    assert.equal(lone.test(raw), false);
    cursor = page.nextCursor;
    pages += 1;
    assert.ok(pages < 10);
  } while (cursor !== null);

  const searchPage = await h.recall(grant, {op: 'search', domain: 'personal', query: '', limit: 10});
  assert.equal(searchPage.items.length, 1);
  assert.ok(JSON.stringify(searchPage).length <= 12000);
  assert.equal(searchPage.incomplete, true);
});

test('memory-service rejects domain=both source reads and reports workspace-scoped monotonic revision', async t => {
  const root = makeTemp(null, 'mp-f5-svc-');
  const ws1Path = join(root, 'ws1');
  const ws1Id = 'native';
  const ws2Id = 'ws-other-isolation';
  const ledger = openLedger({dir: join(root, 'learning'), embedding: syntheticEmbedding()});
  const config = {enabled: true, dataDir: join(root, 'legacy-data'), originalTool: true};
  const session = {id: 's1', header: {cwd: ws1Path}};
  const agent = {session, status: 'running', inbox: {nextTurn: [], nextStep: []}};
  agent.ctx = {
    agents: {
      get: id => (id === 's1' ? agent : undefined),
      currentInitiator: () => agent,
      turnBoundaryOf: () => ({openTurnStartSeq: 1}),
    },
    sessions: {get: id => (id === 's1' ? session : undefined)},
  };
  const authority = createAuthority({
    getConfig: () => config,
    workspaceRegistry: registryFor(()=>[{id:'native',sessionIds:['s1']}]),
  });
  const service = createMemoryService({
    config,
    authority,
    embedding: syntheticEmbedding(),
    ledger,
  });
  t.after(async () => {
    try { await service.close(); } finally {
      try { ledger.close(); } finally {
        rmSync(root, {recursive: true, force: true});
      }
    }
  });

  const ctxSource = authority.forAgent(agent, {original: true});
  await assert.rejects(
    service.read('both', 'source', {cardId: 'c1', revision: 1, sourceRef: 'x'.repeat(43)}, ctxSource),
    {code: 'domain_mismatch'},
  );

  const ctxRead = authority.forAgent(agent);
  const commitOne = async (wsId, reqId, ops) => {
    const batch = {workspaceId: wsId, actorType: 'agent', actorId: 'agent:s1', key: {kind: 'owner', requestId: reqId}, operations: ops, summary: reqId};
    const prepared = await ledger.prepare(batch);
    return ledger.commit(batch, {prepared});
  };

  assert.equal((await service.read('personal', 'search', {query: ''}, ctxRead)).revision, '0');
  const r1 = await commitOne(ws1Id, 'req-1', [{
    action: 'add',
    shareScope: 'personal',
    kind: 'fact',
    title: 'RevCard1',
    content: 'Body 1',
    applicability: 'rev',
    sourceType: 'agent_observation',
    evidence: [makeEvidence('ev-r1', {workspaceId: ws1Id, excerpt: 'r1', withOrigin: false})],
  }]);
  const card1 = r1.items[0].cardId;
  const revAfterAdd = Number((await service.read('personal', 'search', {query: ''}, ctxRead)).revision);
  assert.equal(revAfterAdd, 1);

  await commitOne(ws1Id, 'req-2', [{
    action: 'feedback',
    target: card1,
    verdict: 'support',
    basis: 'analysis',
    comment: 'Bumps revision',
    evidence: [makeEvidence('ev-r2', {workspaceId: ws1Id, excerpt: 'r2', withOrigin: false})],
  }]);
  const revAfterFeedback = Number((await service.read('personal', 'search', {query: ''}, ctxRead)).revision);
  assert.ok(revAfterFeedback > revAfterAdd, `expected ${revAfterFeedback} > ${revAfterAdd}`);

  // Other workspace card must not affect ws1 revision.
  await commitOne(ws2Id, 'req-3', [{
    action: 'add',
    shareScope: 'personal',
    kind: 'fact',
    title: 'OtherWsCard',
    content: 'Isolated',
    applicability: 'rev',
    sourceType: 'agent_observation',
    evidence: [makeEvidence('ev-r3', {workspaceId: ws2Id, excerpt: 'r3', withOrigin: false})],
  }]);
  const revAfterOtherWs = Number((await service.read('personal', 'search', {query: ''}, ctxRead)).revision);
  assert.equal(revAfterOtherWs, revAfterFeedback);

  // Blocking in ws1 strictly increases ws1 monotonic revision.
  ledger.setVisibility(card1, {workspaceId: ws1Id, state: 'blocked', expectedStateVersion: 0, updatedBy: 'owner', reason: 'hide'});
  const revAfterBlock = Number((await service.read('personal', 'search', {query: ''}, ctxRead)).revision);
  assert.ok(revAfterBlock > revAfterOtherWs, `expected ${revAfterBlock} > ${revAfterOtherWs}`);
});

test('sourceless pitfall cards are demoted and slot-capped so user facts/preferences stay in Top-5 recall', async t => {
  // Unit check on prioritizeRecallCandidates: 5 sourceless pitfalls ahead of 4 user facts.
  const unitInput = [
    {cardId: 'p1', kind: 'pitfall', firstSourceAt: null},
    {cardId: 'p2', kind: 'pitfall', firstSourceAt: null},
    {cardId: 'p3', kind: 'pitfall', firstSourceAt: null},
    {cardId: 'p4', kind: 'pitfall', firstSourceAt: null},
    {cardId: 'p5', kind: 'pitfall', firstSourceAt: null},
    {cardId: 'f1', kind: 'fact', firstSourceAt: 1700000000000},
    {cardId: 'f2', kind: 'preference', firstSourceAt: 1700000001000},
    {cardId: 'f3', kind: 'fact', firstSourceAt: 1700000002000},
    {cardId: 'f4', kind: 'pitfall', firstSourceAt: 1700000003000},
  ];
  const top5Unit = prioritizeRecallCandidates(unitInput, 5).slice(0, 5).map(c => c.cardId);
  assert.deepEqual(top5Unit, ['p1', 'f1', 'f2', 'f3', 'f4']);

  // End-to-end recall search with 5 sourceless pitfalls (exact title match) + 4 user facts/preferences.
  const h = await makeHarness(t, {withTeam: false, configOverrides: {semanticRetrieval: {personal: false, team: false, threshold: 0.74}}});
  const grant = makeGrant();
  const ops = [];
  for (let i = 1; i <= 5; i++) {
    ops.push({
      action: 'add',
      shareScope: 'personal',
      kind: 'pitfall',
      title: `Architectural Digest magazine review warning ${i}`,
      content: `Assistant recommended Architectural Digest magazine without calling a search tool (${i}).`,
      applicability: 'Architectural Digest magazine queries',
      sourceType: 'agent_experience',
      pitfall: {
        symptom: 'Architectural Digest recommendation unverified',
        cause: 'No search tool called for Architectural Digest',
        resolution: 'Verify Architectural Digest',
        verification: 'Check Architectural Digest',
      },
      evidence: [makeEvidence(`ev-pit-${i}`, {sourceKind: 'agent_observation', observedAt: null, excerpt: `meta pitfall ${i}`, withOrigin: false})],
    });
  }
  for (let i = 1; i <= 4; i++) {
    ops.push({
      action: 'add',
      shareScope: 'personal',
      kind: i === 2 ? 'preference' : 'fact',
      title: `User interior reading note ${i}`,
      content: `User subscribes to Architectural Digest magazine for interior design inspiration (${i}).`,
      applicability: 'User reading habits',
      sourceType: 'user_assertion',
      evidence: [makeEvidence(`ev-usr-${i}`, {sourceKind: 'user_assertion', observedAt: Date.UTC(2023, 4, 10 + i), excerpt: `user note ${i}`, withOrigin: false})],
    });
  }
  await h.commitOps(ops, {grant});

  const page = await h.recall(grant, {op: 'search', domain: 'personal', query: 'Architectural Digest magazine', limit: 5});
  assert.equal(page.items.length, 5);
  const userCards = page.items.filter(c => c.kind !== 'pitfall');
  const sourcelessPitfalls = page.items.filter(c => c.kind === 'pitfall' && c.firstSourceAt === null);
  assert.equal(userCards.length, 4, 'all 4 user fact/preference cards must survive into Top-5');
  assert.equal(sourcelessPitfalls.length, 1, 'at most 1 sourceless pitfall should occupy Top-5 when 4 user cards match');

  // When ONLY sourceless pitfalls match, they are still returned up to limit (no recall loss).
  const pitOnly = await h.recall(grant, {op: 'search', domain: 'personal', query: 'review warning unverified', limit: 5});
  assert.equal(pitOnly.items.length, 5);
  assert.ok(pitOnly.items.every(c => c.kind === 'pitfall'));
});
