import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {MemoryError, digest} from '../src/domain.mjs';
import {openLedger} from '../src/learning/ledger.mjs';
import {BACKOFF_DELAYS_MS, projectEvidence} from '../src/learning/reconcile.mjs';
import {createSync} from '../src/learning/sync.mjs';
import {resolveSyncTarget, teamClientFor} from '../src/memory-lifecycle.mjs';
import {TeamClient, TeamResponseError} from '../src/team-client.mjs';
import {createTeamServer} from '../../team-server/test/support/synthetic-server.mjs';
import {makeClock} from './support/learning-clock.mjs';

const WORKSPACE_ID = 'ws-sync-1';
const ACTOR_ID = 'agent:s1';
const TEAM_ID = 'default';
const PROJECT_ID = 'proj-sync';
const ADMIN_ORIGIN = 'http://127.0.0.1:9876';
const TOKEN_A = 'synthetic-token-alpha-1234567890';
const TOKEN_B = 'synthetic-token-bravo-1234567890';

function makeTemp(t, prefix = 'mp-f4-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (t) t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function makeOrigin(sessionId, turn, seq, text, overrides = {}) {
  return {
    workspaceId: WORKSPACE_ID,
    sessionId,
    turn,
    startSeq: turn * 10,
    throughSeq: turn * 10 + 9,
    seq,
    role: 'user',
    textDigest: digest(text),
    locator: `session:${sessionId}:${seq}`,
    ...overrides,
  };
}

function makeEvidence(evidenceId, {
  sourceKind = 'user_assertion',
  observedAt = 1000,
  excerpt = `Evidence ${evidenceId}`,
  sessionId = 's1',
  turn = 1,
  seq = 11,
} = {}) {
  return {
    evidenceId,
    sourceKind,
    observedAt,
    excerpt,
    origin: makeOrigin(sessionId, turn, seq, excerpt),
  };
}

async function startTeam(dir, {tokens = [TOKEN_A, TOKEN_B], adminToken = 'admin-secret-token-1234567890'} = {}) {
  const server = createTeamServer({
    dataDir: dir,
    tokens,
    allowRegistration: false,
    allowAnonymous: false,
    admin: {
      origin: ADMIN_ORIGIN,
      credentials: [{
        token: adminToken,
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
    adminOrigin: ADMIN_ORIGIN,
    adminToken,
    server,
    close: () => server.close(),
  };
}

async function adminRequest(baseUrl, path, {method = 'POST', token, origin = ADMIN_ORIGIN, body} = {}) {
  const sessionRes = await fetch(`${baseUrl}/admin/api/session`, {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'application/json',
    },
    body: JSON.stringify({token}),
  });
  const sessionJson = await sessionRes.json();
  assert.equal(sessionRes.ok, true, `admin login failed: ${JSON.stringify(sessionJson)}`);
  const cookie = sessionRes.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie, 'expected admin session cookie');

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      origin,
      cookie,
      'content-type': 'application/json',
    },
    ...(body !== undefined ? {body: JSON.stringify(body)} : {}),
  });
  const json = await res.json();
  assert.equal(res.ok, true, `admin ${path} failed: ${JSON.stringify(json)}`);
  return json;
}

async function syncCase(t, {
  useRealServer = false,
  contributeRemote = true,
  writable = true,
  now = 10000,
} = {}) {
  const root = makeTemp(null);
  const localDir = join(root, 'local');
  const clock = makeClock(now);
  let ledger = null;
  let sync = null;
  let realA = null;
  let realB = null;
  const cleanup = async () => {
    try {
      await sync?.close();
    } finally {
      try { ledger?.close(); } catch {}
      try { await realA?.close(); } finally {
        try { await realB?.close(); } finally {
          rmSync(root, {recursive: true, force: true});
        }
      }
    }
  };
  t.after(cleanup);
  ledger = openLedger({dir: localDir, clock});

  let callSeq = 0;
  let currentContribute = contributeRemote;
  let currentWritable = writable;
  let bound = true;
  let activeEndpointName = 'A';
  let offline = false;
  let failWritesRemaining = 0;
  let failWriteErrorFactory = () => new MemoryError('remote_unavailable');
  let dropNextReply = false;
  let failNextStatus = 0;
  let statusErrorFactory = () => new MemoryError('transport_unknown');
  let customDetailHandler = null;
  let customExecuteHandler = null;

  const writes = [];
  const reads = [];
  const wireBodies = [];
  const servers = new Map();

  // In-memory simulated server state per endpoint when useRealServer is false.
  const simStateFor = name => {
    if (!servers.has(name)) {
      servers.set(name, {
        cards: new Map(), // cardId -> {card, evidence: Map, feedbacks: Map, relations: Map, blocked, stateVersion, revision}
        receipts: new Map(), // operationId -> receipt
      });
    }
    return servers.get(name);
  };

  if (useRealServer) {
    realA = await startTeam(join(root, 'team-a'));
    realB = await startTeam(join(root, 'team-b'));
  }

  function makeEndpointClient(name) {
    if (useRealServer) {
      const target = name === 'A' ? realA : realB;
      const baseClient = new TeamClient({
        endpoint: target.endpoint,
        token: TOKEN_A,
        teamId: TEAM_ID,
        projectId: PROJECT_ID,
        fetch: async (url, init) => {
          const parsed = init?.body ? JSON.parse(init.body) : null;
          if (parsed?.operation === 'execute') {
            wireBodies.push(parsed.input);
            writes.push({endpoint: name, command: parsed.input});
          } else if (parsed?.operation === 'status' || parsed?.operation === 'detail') {
            reads.push({endpoint: name, operation: parsed.operation, input: parsed.input});
          }
          if (offline) throw new TypeError('offline');
          if (parsed?.operation === 'status' && failNextStatus > 0) {
            failNextStatus--;
            throw statusErrorFactory();
          }
          if (parsed?.operation === 'execute' && failWritesRemaining > 0) {
            failWritesRemaining--;
            const err = failWriteErrorFactory();
            if (err instanceof TeamResponseError) {
              return new Response(JSON.stringify({ok: false, error: {code: err.code}}), {
                status: err.status,
                headers: {'content-type': 'application/json'},
              });
            }
            throw err;
          }
          const shouldDrop = parsed?.operation === 'execute' && dropNextReply;
          if (shouldDrop) dropNextReply = false;
          const res = await globalThis.fetch(url, init);
          if (shouldDrop) {
            await res.arrayBuffer();
            throw new TypeError('dropped reply');
          }
          return res;
        },
      });
      return {
        status: (cardIds, signal) => baseClient.status(cardIds, signal),
        detail: (cardId, opts, signal) => customDetailHandler
          ? customDetailHandler({name, cardId, opts, signal, base: baseClient})
          : baseClient.detail(cardId, opts, signal),
        execute: (cmd, signal) => customExecuteHandler
          ? customExecuteHandler({name, cmd, signal, base: baseClient})
          : baseClient.execute(cmd, signal),
      };
    }

    const db = simStateFor(name);
    return {
      async status(cardIds, signal) {
        signal?.throwIfAborted();
        reads.push({endpoint: name, operation: 'status', cardIds: [...cardIds]});
        if (offline) throw new MemoryError('transport_unknown');
        if (failNextStatus > 0) {
          failNextStatus--;
          throw statusErrorFactory();
        }
        const items = cardIds.map(cardId => {
          const row = db.cards.get(cardId);
          if (!row) return {cardId, state: 'missing', stateVersion: 0};
          if (row.blocked) return {cardId, state: 'blocked', stateVersion: row.stateVersion};
          return {cardId, state: 'visible', stateVersion: row.stateVersion, revision: row.revision, isMine: true};
        });
        return {items};
      },
      async detail(cardId, options = {}, signal) {
        signal?.throwIfAborted();
        reads.push({endpoint: name, operation: 'detail', cardId, ...options});
        if (offline) throw new MemoryError('transport_unknown');
        if (customDetailHandler) return customDetailHandler({name, cardId, options, signal, db});
        const row = db.cards.get(cardId);
        if (!row || row.blocked) return {items: [], nextCursor: null, incomplete: false};
        return {
          items: [{
            ...structuredClone(row.card),
            cardId,
            revision: row.revision,
            contentRevision: 1,
            evidence: [...row.evidence.values()].map(v => structuredClone(v)),
            feedbacks: [...row.feedbacks.values()].map(v => structuredClone(v)),
            relations: [...row.relations.values()].map(v => structuredClone(v)),
            hasRefutation: [...row.feedbacks.values()].some(fb => fb.verdict === 'refuted'),
            isMine: true,
          }],
          nextCursor: null,
          incomplete: false,
        };
      },
      async execute(command, signal) {
        signal?.throwIfAborted();
        wireBodies.push(structuredClone(command));
        writes.push({endpoint: name, command: structuredClone(command)});
        if (offline) throw new MemoryError('transport_unknown');
        if (customExecuteHandler) return customExecuteHandler({name, command, signal, db});
        if (failWritesRemaining > 0) {
          failWritesRemaining--;
          throw failWriteErrorFactory();
        }
        const existingReceipt = db.receipts.get(command.operationId);
        if (existingReceipt) {
          if (existingReceipt.payloadHash !== digest(command)) throw new TeamResponseError('idempotency_conflict', 409);
          if (dropNextReply) {
            dropNextReply = false;
            throw new MemoryError('transport_unknown');
          }
          return structuredClone(existingReceipt.receipt);
        }
        let receipt;
        if (command.action === 'add') {
          const evMap = new Map();
          for (const ev of command.payload.evidence) evMap.set(ev.evidenceId, structuredClone(ev));
          db.cards.set(command.cardId, {
            card: structuredClone(command.payload.card),
            evidence: evMap,
            feedbacks: new Map(),
            relations: new Map(),
            blocked: false,
            stateVersion: 0,
            revision: 1,
          });
          receipt = {operationId: command.operationId, cardId: command.cardId, revision: 1};
        } else if (command.action === 'observe') {
          const row = db.cards.get(command.cardId);
          if (!row) throw new TeamResponseError('not_found', 404);
          if (row.blocked) throw new TeamResponseError('blocked', 403);
          for (const ev of command.payload.evidence) row.evidence.set(ev.evidenceId, structuredClone(ev));
          row.revision++;
          receipt = {operationId: command.operationId, cardId: command.cardId, revision: row.revision};
        } else if (command.action === 'feedback') {
          const row = db.cards.get(command.cardId);
          if (!row) throw new TeamResponseError('not_found', 404);
          if (row.blocked) throw new TeamResponseError('blocked', 403);
          for (const ev of command.payload.evidence) row.evidence.set(ev.evidenceId, structuredClone(ev));
          const fb = command.payload.feedback;
          row.feedbacks.set(fb.feedbackId, {
            ...structuredClone(fb),
            cardId: command.cardId,
            actorType: 'member',
            actorId: 'member-1',
            recordedBy: 'member-1',
            recordedAt: clock.now(),
          });
          row.revision++;
          receipt = {operationId: command.operationId, cardId: command.cardId, revision: row.revision, entityId: fb.feedbackId};
        } else {
          const rel = command.payload.relation;
          const fromRow = db.cards.get(rel.fromId);
          const toRow = db.cards.get(rel.toId);
          if (!fromRow || !toRow) throw new TeamResponseError('not_found', 404);
          if (fromRow.blocked || toRow.blocked) throw new TeamResponseError('blocked', 403);
          const storedRel = {
            ...structuredClone(rel),
            actorId: 'member-1',
            recordedAt: clock.now(),
          };
          fromRow.relations.set(rel.relationId, storedRel);
          toRow.relations.set(rel.relationId, storedRel);
          fromRow.revision++;
          receipt = {operationId: command.operationId, cardId: rel.fromId, revision: fromRow.revision, entityId: rel.relationId};
        }
        db.receipts.set(command.operationId, {payloadHash: digest(command), receipt});
        if (dropNextReply) {
          dropNextReply = false;
          throw new MemoryError('transport_unknown');
        }
        return structuredClone(receipt);
      },
    };
  }

  let clients = new Map([['A', makeEndpointClient('A')], ['B', makeEndpointClient('B')]]);
  let resolveGeneration = 1;
  const endpointUrl = name => useRealServer
    ? (name === 'A' ? realA.endpoint : realB.endpoint)
    : `https://team-${name.toLowerCase()}.invalid/v4`;

  const grant = {workspaceId: WORKSPACE_ID, signal: new AbortController().signal};

  function resolveTarget() {
    if (!bound) return null;
    const ep = endpointUrl(activeEndpointName);
    return {
      client: clients.get(activeEndpointName),
      endpoint: ep,
      teamId: TEAM_ID,
      projectId: PROJECT_ID,
      workspaceId: WORKSPACE_ID,
      actorId: ACTOR_ID,
      targetKey: `${ep}\0${TEAM_ID}\0${PROJECT_ID}`,
      generation: `${activeEndpointName}:${resolveGeneration}`,
      contributeRemote: currentContribute,
      writable: currentWritable,
    };
  }

  sync = createSync({clock, resolveTarget, ledger});

  let lastCard = null;

  async function add(shareScope = 'shareable', overrides = {}) {
    callSeq++;
    const ev = overrides.evidence ?? [makeEvidence(`ev-add-${callSeq}`, {excerpt: `Add evidence ${callSeq}`})];
    const receipt = ledger.commit({
      workspaceId: WORKSPACE_ID,
      actorType: 'agent',
      actorId: ACTOR_ID,
      key: {kind: 'foreground', sessionId: 's1', startSeq: 10, rootCallId: `root-${callSeq}`, callId: `call-${callSeq}`},
      operations: [{
        action: 'add',
        shareScope,
        kind: overrides.kind ?? 'fact',
        title: overrides.title ?? `Title ${callSeq}`,
        content: overrides.content ?? `Content ${callSeq}`,
        applicability: overrides.applicability ?? 'Current workspace',
        sourceType: overrides.sourceType ?? 'agent_observation',
        ...(overrides.pitfall ? {pitfall: overrides.pitfall} : {}),
        evidence: ev,
      }],
      summary: `Add ${callSeq}`,
    });
    const synced = await sync.afterCommit(receipt, grant);
    lastCard = ledger.card(receipt.items[0].cardId, {includeBlocked: true});
    return {receipt: synced, card: lastCard};
  }

  async function readMissing(card = lastCard) {
    assert.ok(card, 'expected a card to read');
    return sync.reconcile(card, grant);
  }

  return {
    root,
    localDir,
    clock,
    get ledger() { return ledger; },
    get sync() { return sync; },
    grant,
    writes,
    reads,
    wireBodies,
    realA,
    realB,
    simStateFor,
    add,
    readMissing,
    lastCard: () => lastCard,
    toggle(on) {
      currentContribute = Boolean(on);
      sync.invalidate();
    },
    setWritable(on) {
      currentWritable = Boolean(on);
      sync.invalidate();
    },
    setBound(on) {
      bound = Boolean(on);
      sync.invalidate();
    },
    rebind(name) {
      activeEndpointName = name;
      resolveGeneration++;
      sync.invalidate();
    },
    offline(on) {
      offline = Boolean(on);
    },
    failNextWrites(n, errorFactory) {
      failWritesRemaining = n;
      if (errorFactory) failWriteErrorFactory = errorFactory;
    },
    failNextStatus(n, errorFactory) {
      failNextStatus = n;
      if (errorFactory) statusErrorFactory = errorFactory;
    },
    dropReplyOnce() {
      dropNextReply = true;
    },
    setDetailHandler(fn) {
      customDetailHandler = fn;
    },
    setExecuteHandler(fn) {
      customExecuteHandler = fn;
    },
    async reopen() {
      await sync.close();
      ledger.close();
      ledger = openLedger({dir: localDir, clock});
      sync = createSync({clock, resolveTarget, ledger});
    },
  };
}

test('off-add-on-read and A-B-A-fences-old-job', async t => {
  const s = await syncCase(t);
  s.toggle(false);
  await s.add('shareable');
  s.toggle(true);
  assert.equal(s.writes.length, 0);

  s.failNextWrites(1);
  await s.readMissing();
  await s.readMissing();
  assert.equal(s.writes.length, 0);

  await s.clock.advance(60000);
  assert.equal(s.writes.length, 1);
  assert.equal(s.clock.pending, 1);

  s.rebind('B');
  assert.equal(s.clock.pending, 0);
  s.rebind('A');
  await s.clock.advance(1800000);
  assert.equal(s.writes.length, 1);

  // Fresh read after rebinding back to A may trigger a brand-new job in the new epoch.
  await s.readMissing();
  assert.equal(s.writes.length, 1);
  await s.clock.advance(60000);
  assert.equal(s.writes.length, 2);
});

test('A-B-A also fences old retry scheduled after dropped reply', async t => {
  const s = await syncCase(t, {useRealServer: true});
  s.toggle(false);
  await s.add('shareable');
  s.toggle(true);
  assert.equal(s.writes.length, 0);

  s.dropReplyOnce();
  await s.readMissing();
  assert.equal(s.writes.length, 0);

  await s.clock.advance(60000);
  assert.equal(s.writes.length, 1);
  assert.equal(s.clock.pending, 1);

  // Even though reply dropped with an active retry queued, A -> B -> A must kill it forever.
  s.rebind('B');
  assert.equal(s.clock.pending, 0);
  s.rebind('A');
  await s.clock.advance(1800000);
  assert.equal(s.writes.length, 1);
});

test('write path retries 1 + 5 times with exact [60,120,240,480,960]s backoff and preserves local commit', async t => {
  assert.deepEqual(BACKOFF_DELAYS_MS, [60000, 120000, 240000, 480000, 960000]);
  const s = await syncCase(t);
  s.failNextWrites(10);
  const {receipt, card} = await s.add('shareable');
  assert.equal(receipt.items[0].local, 'committed');
  assert.equal(receipt.items[0].remote, 'pending');
  assert.equal(s.writes.length, 1);
  assert.ok(s.ledger.card(card.cardId));

  let expected = 1;
  for (const delay of BACKOFF_DELAYS_MS) {
    await s.clock.advance(delay - 1);
    assert.equal(s.writes.length, expected);
    await s.clock.advance(1);
    expected++;
    assert.equal(s.writes.length, expected);
  }
  assert.equal(s.writes.length, 6);
  await s.clock.advance(10_000_000);
  assert.equal(s.writes.length, 6);
  assert.equal(s.ledger.db.prepare('SELECT remote_state FROM receipt_items WHERE operation_id = ?').get(receipt.items[0].operationId).remote_state, 'pending');
});

test('read backfill retries 0 + 5 times and duplicate reads do not reset budget', async t => {
  const s = await syncCase(t);
  s.toggle(false);
  await s.add('shareable');
  s.toggle(true);
  s.failNextWrites(10);

  await s.readMissing();
  assert.equal(s.writes.length, 0);
  await s.clock.advance(30000);
  await s.readMissing();
  assert.equal(s.writes.length, 0);
  await s.clock.advance(30000);
  assert.equal(s.writes.length, 1);

  for (const delay of BACKOFF_DELAYS_MS.slice(1)) {
    await s.readMissing();
    await s.clock.advance(delay - 1);
    assert.equal(s.writes.length, BACKOFF_DELAYS_MS.indexOf(delay));
    await s.clock.advance(1);
    assert.equal(s.writes.length, BACKOFF_DELAYS_MS.indexOf(delay) + 1);
  }
  assert.equal(s.writes.length, 5);
  await s.readMissing();
  await s.clock.advance(10_000_000);
  assert.equal(s.writes.length, 5);
});

test('close and restart drop all timers with 0 retries and no persisted queue table', async t => {
  const s = await syncCase(t);
  s.failNextWrites(10);
  await s.add('shareable');
  assert.equal(s.writes.length, 1);

  const tables = s.ledger.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
  assert.equal(tables.some(n => /retry|sync_queue|outbox/i.test(n)), false);

  await s.sync.close();
  assert.equal(s.clock.pending, 0);
  await s.clock.advance(10_000_000);
  assert.equal(s.writes.length, 1);

  await s.reopen();
  await s.clock.advance(10_000_000);
  assert.equal(s.writes.length, 1);
});

test('dropped reply on real v4 team server replays same operationId/cardId once and strips local refs', async t => {
  const s = await syncCase(t, {useRealServer: true});
  s.dropReplyOnce();
  const {receipt, card} = await s.add('shareable', {
    title: 'Idempotent card',
    content: 'Use receipt-first replay.',
    evidence: [makeEvidence('ev-idem-1', {excerpt: 'Confirmed once'})],
  });
  assert.equal(receipt.items[0].local, 'committed');
  assert.equal(receipt.items[0].remote, 'unknown');
  assert.equal(receipt.items[0].code, 'transport_unknown');
  assert.equal(s.writes.length, 1);
  assert.equal(Object.hasOwn(s.wireBodies[0].payload.evidence[0], 'ref'), false);
  assert.equal(Object.hasOwn(s.wireBodies[0].payload.evidence[0], 'origin'), false);
  assert.equal(Object.hasOwn(s.wireBodies[0].payload.evidence[0], 'locator'), false);

  await s.clock.advance(60000);
  assert.equal(s.writes.length, 2);
  assert.equal(s.writes[1].command.operationId, s.writes[0].command.operationId);
  assert.equal(s.writes[1].command.cardId, card.cardId);

  const dbRow = s.ledger.db.prepare('SELECT remote_state, code FROM receipt_items WHERE operation_id = ?').get(receipt.items[0].operationId);
  assert.equal(dbRow.remote_state, 'committed');
  assert.equal(dbRow.code, null);

  const search = await new TeamClient({
    endpoint: s.realA.endpoint,
    token: TOKEN_A,
    teamId: TEAM_ID,
    projectId: PROJECT_ID,
  }).search('Idempotent card');
  assert.equal(search.items.length, 1);
  assert.equal(search.items[0].cardId, card.cardId);
});

test('ABC + ABD -> ABCD merges across multi-page detail and backfills only C', async t => {
  const s = await syncCase(t, {useRealServer: true});
  const longA = `evA-${'a'.repeat(1800)}`;
  const longB = `evB-${'b'.repeat(1800)}`;
  const longC = `evC-${'c'.repeat(1800)}`;
  const longD = `evD-${'d'.repeat(1800)}`;

  // Create card locally with A, then offline observe B and C.
  s.toggle(false);
  const {card} = await s.add('shareable', {
    title: 'Merge card',
    content: 'Shared body',
    evidence: [makeEvidence('ev-A', {excerpt: longA})],
  });
  const obsB = s.ledger.commit({
    workspaceId: WORKSPACE_ID,
    actorType: 'agent',
    actorId: ACTOR_ID,
    key: {kind: 'foreground', sessionId: 's1', startSeq: 10, rootCallId: 'r-b', callId: 'c-b'},
    operations: [{action: 'observe', target: card.cardId, evidence: [makeEvidence('ev-B', {excerpt: longB})]}],
    summary: 'obs B',
  });
  const obsC = s.ledger.commit({
    workspaceId: WORKSPACE_ID,
    actorType: 'agent',
    actorId: ACTOR_ID,
    key: {kind: 'foreground', sessionId: 's1', startSeq: 10, rootCallId: 'r-c', callId: 'c-c'},
    operations: [{action: 'observe', target: card.cardId, evidence: [makeEvidence('ev-C', {excerpt: longC})]}],
    summary: 'obs C',
  });

  // Seed remote with same cardId + A + B + D (using long excerpts to force multi-page detail!).
  const remoteClient = new TeamClient({
    endpoint: s.realA.endpoint,
    token: TOKEN_B,
    teamId: TEAM_ID,
    projectId: PROJECT_ID,
  });
  await remoteClient.execute({
    operationId: 'op_seed_a',
    action: 'add',
    cardId: card.cardId,
    payload: {
      card: {
        shareScope: 'shareable',
        kind: 'fact',
        title: 'Merge card',
        content: 'Shared body',
        applicability: 'Current workspace',
        sourceType: 'agent_observation',
        createdAt: card.createdAt,
      },
      evidence: [{evidenceId: 'ev-A', sourceKind: 'user_assertion', observedAt: 1000, excerpt: longA}],
    },
  });
  await remoteClient.execute({
    operationId: 'op_seed_b',
    action: 'observe',
    cardId: card.cardId,
    payload: {
      evidence: [{evidenceId: 'ev-B', sourceKind: 'user_assertion', observedAt: 1000, excerpt: longB}],
    },
  });
  // Add 6 more large remote evidence entries (D1..D6) + D feedback refuted so detail paginates over multiple pages.
  for (let i = 1; i <= 6; i++) {
    await remoteClient.execute({
      operationId: `op_seed_d_${i}`,
      action: 'observe',
      cardId: card.cardId,
      payload: {
        evidence: [{evidenceId: `ev-D${i}`, sourceKind: 'user_assertion', observedAt: 1000, excerpt: `${longD}-${i}`}],
      },
    });
  }
  await remoteClient.execute({
    operationId: 'op_seed_fb_d',
    action: 'feedback',
    cardId: card.cardId,
    entityId: 'fb_remote_d',
    payload: {
      feedback: {
        feedbackId: 'fb_remote_d',
        verdict: 'refuted',
        comment: 'Remote refutation D',
        basis: 'execution',
        evaluatedAt: 2000,
        evidenceIds: ['ev-D1'],
      },
      evidence: [],
    },
  });

  s.toggle(true);
  s.reads.length = 0;
  s.writes.length = 0;

  const localNow = s.ledger.card(card.cardId);
  const merged = await s.sync.reconcile(localNow, s.grant);
  assert.ok(merged);
  const detailCalls = s.reads.filter(r => r.operation === 'detail');
  assert.ok(detailCalls.length >= 2, `expected multi-page detail fetch, got ${detailCalls.length}`);
  assert.equal(s.writes.length, 0);

  const mergedEvIds = new Set(merged.evidence.map(e => e.evidenceId));
  for (const id of ['ev-A', 'ev-B', 'ev-C', 'ev-D1', 'ev-D6']) {
    assert.ok(mergedEvIds.has(id), `expected merged evidence ${id}`);
  }
  assert.ok(merged.evidence.find(e => e.evidenceId === 'ev-A')?.ref, 'preserve local ref on A');
  assert.equal(merged.evidence.find(e => e.evidenceId === 'ev-D1')?.ref ?? null, null);
  assert.equal(merged.hasRefutation, true);
  assert.ok(merged.feedbacks.some(fb => fb.feedbackId === 'fb_remote_d'));

  await s.clock.advance(60000);
  assert.equal(s.writes.length, 1);
  assert.equal(s.writes[0].command.operationId, obsC.items[0].operationId);
  assert.equal(s.writes[0].command.action, 'observe');
  assert.deepEqual(s.writes[0].command.payload.evidence.map(e => e.evidenceId), ['ev-C']);
  assert.notEqual(obsB.items[0].operationId, s.writes[0].command.operationId);

  // Re-reading after C is on remote must issue zero further writes.
  s.writes.length = 0;
  await s.sync.reconcile(s.ledger.card(card.cardId), s.grant);
  await s.clock.advance(10_000_000);
  assert.equal(s.writes.length, 0);
});

test('body conflict stops merge and backfill without overwriting either side', async t => {
  const s = await syncCase(t);
  s.toggle(false);
  const {card} = await s.add('shareable', {title: 'Local title', content: 'Local body'});
  s.simStateFor('A').cards.set(card.cardId, {
    card: {
      shareScope: 'shareable',
      kind: 'fact',
      title: 'Different title',
      content: 'Remote body',
      applicability: 'Current workspace',
      sourceType: 'agent_observation',
    },
    evidence: new Map([['ev-remote', {evidenceId: 'ev-remote', sourceKind: 'user_assertion', observedAt: 1000, excerpt: 'Remote ev'}]]),
    feedbacks: new Map(),
    relations: new Map(),
    blocked: false,
    stateVersion: 0,
    revision: 1,
  });

  s.toggle(true);
  const res = await s.sync.reconcile(card, s.grant);
  assert.equal(res.title, 'Local title');
  assert.equal(res.content, 'Local body');
  assert.equal(res.syncState, 'conflict');
  assert.equal(res.syncCode, 'body_conflict');
  assert.equal(res.evidence.some(e => e.evidenceId === 'ev-remote'), false);

  await s.clock.advance(10_000_000);
  assert.equal(s.writes.length, 0);
  assert.equal(s.simStateFor('A').cards.get(card.cardId).card.title, 'Different title');
});

test('contributeRemote off still reads team status and enforces remote blocking', async t => {
  const s = await syncCase(t, {useRealServer: true});
  const {card} = await s.add('shareable', {title: 'Initially shared'});
  assert.equal(s.writes.length, 1);

  await adminRequest(s.realA.adminUrl, '/admin/api/visibility', {
    token: s.realA.adminToken,
    body: {
      teamId: TEAM_ID,
      projectId: PROJECT_ID,
      cardId: card.cardId,
      blocked: true,
      expectedStateVersion: 0,
    },
  });

  s.toggle(false);
  s.writes.length = 0;
  s.reads.length = 0;
  const view = await s.sync.reconcile(card, s.grant);
  assert.equal(view, null);
  assert.equal(s.reads.filter(r => r.operation === 'status').length, 1);
  assert.equal(s.writes.length, 0);
  assert.equal(s.ledger.getVisibility(card.cardId)?.state, 'blocked');
});

test('known blocked card gets 0 writes, returns null, and toggling share never recovers it', async t => {
  const s = await syncCase(t);
  s.failNextWrites(1);
  const {card} = await s.add('shareable');
  assert.equal(s.writes.length, 1);

  // Remote blocks card before retry fires.
  s.simStateFor('A').cards.set(card.cardId, {
    card: {
      shareScope: 'shareable',
      kind: card.kind,
      title: card.title,
      content: card.content,
      applicability: card.applicability,
      sourceType: card.sourceType,
    },
    evidence: new Map(),
    feedbacks: new Map(),
    relations: new Map(),
    blocked: true,
    stateVersion: 2,
    revision: 1,
  });

  assert.equal(await s.sync.reconcile(card, s.grant), null);
  assert.equal(s.ledger.getVisibility(card.cardId)?.state, 'blocked');
  s.writes.length = 0;

  s.toggle(false);
  s.toggle(true);
  assert.equal(await s.sync.reconcile(card, s.grant), null);
  await s.clock.advance(10_000_000);
  assert.equal(s.writes.length, 0);

  // afterCommit must NOT throw; it reports remote: 'failed', code: 'blocked' with 0 writes.
  const fbRes = await s.sync.afterCommit({
    items: [{
      operationId: 'op_fb_blocked_2',
      action: 'feedback',
      cardId: card.cardId,
      revision: 2,
      entityId: 'fb_blocked_2',
      shareScope: 'shareable',
      local: 'not_applicable',
      remote: 'pending',
      payload: {
        feedback: {
          feedbackId: 'fb_blocked_2',
          verdict: 'support',
          comment: 'should not send',
          basis: 'analysis',
          evaluatedAt: null,
          evidenceIds: ['ev-x'],
        },
        evidence: [{evidenceId: 'ev-x', sourceKind: 'user_assertion', observedAt: 1000, excerpt: 'x'}],
      },
    }],
  }, s.grant);
  assert.equal(fbRes.items[0].remote, 'failed');
  assert.equal(fbRes.items[0].code, 'blocked');
  assert.equal(s.writes.length, 0);
});

test('detail returning empty page mid-pagination is treated as blocked', async t => {
  const s = await syncCase(t);
  s.toggle(false);
  const {card} = await s.add('shareable', {title: 'Vanishes mid-page'});
  s.simStateFor('A').cards.set(card.cardId, {
    card: {
      shareScope: 'shareable',
      kind: card.kind,
      title: card.title,
      content: card.content,
      applicability: card.applicability,
      sourceType: card.sourceType,
    },
    evidence: new Map(),
    feedbacks: new Map(),
    relations: new Map(),
    blocked: false,
    stateVersion: 0,
    revision: 1,
  });
  let pageNo = 0;
  s.setDetailHandler(async ({cardId, options}) => {
    pageNo++;
    if (pageNo === 1 && !options.cursor) {
      return {
        items: [{
          cardId,
          revision: 1,
          contentRevision: 1,
          shareScope: 'shareable',
          kind: card.kind,
          title: card.title,
          content: card.content,
          applicability: card.applicability,
          sourceType: card.sourceType,
          evidence: [],
          feedbacks: [],
          relations: [],
          hasRefutation: false,
          isMine: true,
        }],
        nextCursor: 'cursor-page-2',
        incomplete: true,
      };
    }
    return {items: [], nextCursor: null, incomplete: false};
  });
  s.toggle(true);
  assert.equal(await s.sync.reconcile(card, s.grant), null);
  assert.equal(s.ledger.getVisibility(card.cardId)?.state, 'blocked');
  await s.clock.advance(10_000_000);
  assert.equal(s.writes.length, 0);
});

test('personal card gets zero team queries and cross-personal links do not sync', async t => {
  const s = await syncCase(t);
  const {card: personal} = await s.add('personal', {title: 'My secret preference'});
  const {card: shareable} = await s.add('shareable', {title: 'Team fact'});
  s.writes.length = 0;
  s.reads.length = 0;

  assert.equal(await s.sync.reconcile(personal, s.grant), personal);
  assert.equal(s.reads.length, 0);
  assert.equal(s.writes.length, 0);

  const linkReceipt = s.ledger.commit({
    workspaceId: WORKSPACE_ID,
    actorType: 'agent',
    actorId: ACTOR_ID,
    key: {kind: 'foreground', sessionId: 's1', startSeq: 10, rootCallId: 'r-link', callId: 'c-link'},
    operations: [
      {action: 'link', from: shareable.cardId, to: personal.cardId, description: 'cross link'},
    ],
    summary: 'cross-personal link',
  });
  const synced = await s.sync.afterCommit(linkReceipt, s.grant);
  assert.equal(synced.items[0].remote, 'not_applicable');
  assert.equal(s.writes.length, 0);

  await s.sync.reconcile(s.ledger.card(shareable.cardId), s.grant);
  await s.clock.advance(10_000_000);
  assert.equal(s.writes.length, 0);
});

test('remote-only card append (local not_applicable) writes remotely without creating local card', async t => {
  const s = await syncCase(t, {useRealServer: true});
  const remoteClient = new TeamClient({
    endpoint: s.realA.endpoint,
    token: TOKEN_B,
    teamId: TEAM_ID,
    projectId: PROJECT_ID,
  });
  await remoteClient.execute({
    operationId: 'op_other_add',
    action: 'add',
    cardId: 'card-remote-only',
    payload: {
      card: {
        shareScope: 'shareable',
        kind: 'fact',
        title: 'Other device card',
        content: 'Only lives on team server.',
        applicability: 'Team',
        sourceType: 'agent_observation',
        createdAt: 1000,
      },
      evidence: [{evidenceId: 'ev-ro-1', sourceKind: 'user_assertion', observedAt: 1000, excerpt: 'remote evidence'}],
    },
  });

  const out = await s.sync.afterCommit({
    items: [{
      operationId: 'op_fb_remote_only',
      action: 'feedback',
      cardId: 'card-remote-only',
      revision: 1,
      entityId: 'fb_ro_1',
      shareScope: 'shareable',
      local: 'not_applicable',
      remote: 'pending',
      payload: {
        feedback: {
          feedbackId: 'fb_ro_1',
          verdict: 'verified',
          comment: 'Worked here too',
          basis: 'execution',
          evaluatedAt: 2000,
          evidenceIds: ['ev-ro-2'],
        },
        evidence: [{
          evidenceId: 'ev-ro-2',
          sourceKind: 'tool_result',
          observedAt: 2000,
          excerpt: 'exit 0',
          ref: 'local-secret-ref',
        }],
      },
    }],
  }, s.grant);
  assert.equal(out.items[0].local, 'not_applicable');
  assert.equal(out.items[0].remote, 'committed');
  assert.equal(s.ledger.card('card-remote-only', {includeBlocked: true}), null);
  assert.equal(Object.hasOwn(s.wireBodies[0].payload.evidence[0], 'ref'), false);
});

test('offline/unavailable is not treated as missing; background re-checks status before backfilling', async t => {
  const s = await syncCase(t);
  s.toggle(false);
  const {card} = await s.add('shareable', {title: 'Offline card'});
  s.toggle(true);
  s.offline(true);

  const view = await s.sync.reconcile(card, s.grant);
  assert.equal(view.cardId, card.cardId);
  assert.equal(view.syncState, 'unverified');
  assert.equal(s.writes.length, 0);

  // First retry at 60s still offline -> must NOT call execute!
  await s.clock.advance(60000);
  assert.equal(s.writes.length, 0);

  // Come back online -> second retry at 120s checks status, sees missing, THEN backfills!
  s.offline(false);
  await s.clock.advance(120000);
  assert.equal(s.writes.length, 1);
  assert.equal(s.writes[0].command.action, 'add');
  assert.equal(s.writes[0].command.cardId, card.cardId);
});

test('unconfirmed add verifies before append; link waits for endpoints without uploading unread cards', async t => {
  const s = await syncCase(t);
  s.toggle(false);
  const {card: unread} = await s.add('shareable', {title: 'Unread card'});
  s.toggle(true);
  s.writes.length = 0;

  s.failNextWrites(1);
  const batchReceipt = s.ledger.commit({
    workspaceId: WORKSPACE_ID,
    actorType: 'agent',
    actorId: ACTOR_ID,
    key: {kind: 'foreground', sessionId: 's1', startSeq: 10, rootCallId: 'r-batch', callId: 'c-batch'},
    operations: [
      {
        action: 'add',
        as: 'n1',
        shareScope: 'shareable',
        kind: 'fact',
        title: 'New card',
        content: 'New content',
        applicability: 'App',
        sourceType: 'agent_observation',
        evidence: [makeEvidence('ev-n1')],
      },
      {action: 'observe', target: 'n1', evidence: [makeEvidence('ev-n2')]},
      {action: 'link', from: 'n1', to: unread.cardId, description: 'links to unread'},
    ],
    summary: 'batch with unconfirmed add',
  });

  const out = await s.sync.afterCommit(batchReceipt, s.grant);
  // Only the add attempted immediately; observe and link must wait until add is confirmed.
  assert.equal(s.writes.length, 1);
  assert.equal(s.writes[0].command.action, 'add');
  assert.equal(out.items[0].remote, 'pending');
  assert.equal(out.items[1].remote, 'pending');
  assert.equal(out.items[2].remote, 'pending');

  await s.clock.advance(60000);
  // add succeeded, observe verified & succeeded, link checked status([n1, unread]), saw unread missing -> did NOT upload unread!
  assert.equal(s.writes.some(w => w.command.cardId === unread.cardId), false);
  assert.equal(s.simStateFor('A').cards.has(unread.cardId), false);
  assert.equal(s.writes.filter(w => w.command.action === 'observe').length, 1);
  assert.equal(s.writes.filter(w => w.command.action === 'link').length, 0);
});

test('permanent write errors do not retry', async t => {
  for (const [code, status] of [
    ['blocked', 403],
    ['forbidden', 403],
    ['idempotency_conflict', 409],
    ['body_conflict', 409],
    ['invalid_share_scope', 400],
    ['invalid_shape', 400],
  ]) {
    const s = await syncCase(t);
    s.failNextWrites(10, () => new TeamResponseError(code, status));
    const {receipt} = await s.add('shareable');
    assert.equal(receipt.items[0].remote, 'failed', code);
    assert.equal(receipt.items[0].code, code);
    assert.equal(s.writes.length, 1, code);
    await s.clock.advance(10_000_000);
    assert.equal(s.writes.length, 1, code);
  }
});

test('verifyLinkEndpoints permanent errors stop afterCommit, enqueueWriteRetry, and sendDiffCommands without execute', async t => {
  // 1. afterCommit: forbidden and blocked on link endpoint status check
  for (const code of ['forbidden', 'blocked']) {
    const s = await syncCase(t);
    const {card: c1} = await s.add('shareable', {title: 'Link A'});
    const {card: c2} = await s.add('shareable', {title: 'Link B'});
    s.writes.length = 0;

    const linkReceipt = s.ledger.commit({
      workspaceId: WORKSPACE_ID,
      actorType: 'agent',
      actorId: ACTOR_ID,
      key: {kind: 'foreground', sessionId: 's1', startSeq: 10, rootCallId: `r-lp-${code}`, callId: `c-lp-${code}`},
      operations: [{action: 'link', from: c1.cardId, to: c2.cardId, description: `perm ${code}`}],
      summary: `perm link ${code}`,
    });
    s.failNextStatus(1, () => new TeamResponseError(code, 403));
    const out = await s.sync.afterCommit(linkReceipt, s.grant);
    assert.equal(out.items[0].remote, 'failed', code);
    assert.equal(out.items[0].code, code, code);
    assert.equal(s.writes.length, 0, code);
    const row = s.ledger.db.prepare('SELECT remote_state, code FROM receipt_items WHERE operation_id = ?').get(out.items[0].operationId);
    assert.equal(row.remote_state, 'failed', code);
    assert.equal(row.code, code, code);
    await s.clock.advance(10_000_000);
    assert.equal(s.writes.length, 0, code);
    assert.equal(s.clock.pending, 0, code);
  }

  // 2. enqueueWriteRetry: unconfirmed add succeeds at 60s, link status throws forbidden -> no link execute
  {
    const s = await syncCase(t);
    const {card: existing} = await s.add('shareable', {title: 'Existing endpoint'});
    s.writes.length = 0;

    s.failNextWrites(1);
    const batch = s.ledger.commit({
      workspaceId: WORKSPACE_ID,
      actorType: 'agent',
      actorId: ACTOR_ID,
      key: {kind: 'foreground', sessionId: 's1', startSeq: 10, rootCallId: 'r-lp-retry', callId: 'c-lp-retry'},
      operations: [
        {
          action: 'add',
          as: 'n1',
          shareScope: 'shareable',
          kind: 'fact',
          title: 'Retry link card',
          content: 'Body',
          applicability: 'App',
          sourceType: 'agent_observation',
          evidence: [makeEvidence('ev-lp-1')],
        },
        {action: 'link', from: 'n1', to: existing.cardId, description: 'retry perm link'},
      ],
      summary: 'retry perm link',
    });
    const out = await s.sync.afterCommit(batch, s.grant);
    assert.equal(out.items[1].remote, 'pending');
    s.failNextStatus(1, () => new TeamResponseError('forbidden', 403));

    await s.clock.advance(60000);
    assert.equal(s.writes.filter(w => w.command.action === 'add').length, 2);
    assert.equal(s.writes.filter(w => w.command.action === 'link').length, 0);
    const linkRow = s.ledger.db.prepare('SELECT remote_state, code FROM receipt_items WHERE operation_id = ?').get(out.items[1].operationId);
    assert.equal(linkRow.remote_state, 'failed');
    assert.equal(linkRow.code, 'forbidden');
    await s.clock.advance(10_000_000);
    assert.equal(s.writes.filter(w => w.command.action === 'link').length, 0);
  }

  // 3. sendDiffCommands: reconcile queues link diff; background link endpoint status throws forbidden -> no link execute
  {
    const s = await syncCase(t);
    const {card: c1} = await s.add('shareable', {title: 'Diff A'});
    const {card: c2} = await s.add('shareable', {title: 'Diff B'});
    s.writes.length = 0;

    s.toggle(false);
    const linkReceipt = s.ledger.commit({
      workspaceId: WORKSPACE_ID,
      actorType: 'agent',
      actorId: ACTOR_ID,
      key: {kind: 'foreground', sessionId: 's1', startSeq: 10, rootCallId: 'r-lp-diff', callId: 'c-lp-diff'},
      operations: [{action: 'link', from: c1.cardId, to: c2.cardId, description: 'diff perm link'}],
      summary: 'diff perm link',
    });
    s.toggle(true);

    await s.sync.reconcile(s.ledger.card(c1.cardId), s.grant);
    assert.equal(s.writes.length, 0);
    assert.equal(s.clock.pending, 1);

    // First status([c1]) succeeds inside enqueueReconcileJob; second status([c1, c2]) in verifyLinkEndpoints throws forbidden.
    let statusCalls = 0;
    s.setDetailHandler(async ({cardId, db}) => {
      const row = db.cards.get(cardId);
      if (!row || row.blocked) return {items: [], nextCursor: null, incomplete: false};
      // Arm forbidden right before sendDiffCommands calls verifyLinkEndpoints.
      statusCalls++;
      if (statusCalls === 1) {
        s.failNextStatus(1, () => new TeamResponseError('forbidden', 403));
      }
      return {
        items: [{
          ...structuredClone(row.card),
          cardId,
          revision: row.revision,
          contentRevision: 1,
          evidence: [...row.evidence.values()].map(v => structuredClone(v)),
          feedbacks: [...row.feedbacks.values()].map(v => structuredClone(v)),
          relations: [...row.relations.values()].map(v => structuredClone(v)),
          hasRefutation: false,
          isMine: true,
        }],
        nextCursor: null,
        incomplete: false,
      };
    });

    await s.clock.advance(60000);
    assert.equal(s.writes.length, 0);
    const diffRow = s.ledger.db.prepare('SELECT remote_state, code FROM receipt_items WHERE operation_id = ?').get(linkReceipt.items[0].operationId);
    assert.equal(diffRow.remote_state, 'failed');
    assert.equal(diffRow.code, 'forbidden');
    await s.clock.advance(10_000_000);
    assert.equal(s.writes.length, 0);
  }
});

test('thrown blocked errors on background read checks persist blocked and cancel sibling card jobs', async t => {
  // 1. enqueueReconcileJob status catch
  {
    const s = await syncCase(t);
    s.toggle(false);
    const {card} = await s.add('shareable', {title: 'Bg status blocked'});
    s.toggle(true);
    s.offline(true);
    await s.sync.reconcile(card, s.grant);
    assert.equal(s.clock.pending, 1);

    // Enqueue a sibling observe retry job on the same card so cancelCardJobs must kill it.
    s.failNextWrites(1);
    const obsReceipt = s.ledger.commit({
      workspaceId: WORKSPACE_ID,
      actorType: 'agent',
      actorId: ACTOR_ID,
      key: {kind: 'foreground', sessionId: 's1', startSeq: 10, rootCallId: 'r-bg-sb-1', callId: 'c-bg-sb-1'},
      operations: [{action: 'observe', target: card.cardId, evidence: [makeEvidence('ev-bg-sb-1')]}],
      summary: 'sibling obs',
    });
    await s.sync.afterCommit(obsReceipt, s.grant);
    assert.equal(s.clock.pending, 2);

    s.offline(false);
    s.writes.length = 0;
    s.failNextStatus(1, () => new TeamResponseError('blocked', 403));
    await s.clock.advance(60000);
    assert.equal(s.ledger.getVisibility(card.cardId)?.state, 'blocked');
    assert.equal(s.clock.pending, 0);
    assert.equal(s.writes.length, 0);
    assert.equal(await s.sync.reconcile(card, s.grant), null);
    await s.clock.advance(10_000_000);
    assert.equal(s.writes.length, 0);
  }

  // 2. enqueueReconcileJob detail catch
  {
    const s = await syncCase(t);
    const {card} = await s.add('shareable', {title: 'Bg detail blocked'});
    s.writes.length = 0;
    s.setDetailHandler(async () => {
      throw new MemoryError('transport_unknown');
    });
    await s.sync.reconcile(card, s.grant);
    assert.equal(s.clock.pending, 1);

    // Queue a sibling observe retry on the same card.
    s.failNextWrites(1);
    const obsReceipt = s.ledger.commit({
      workspaceId: WORKSPACE_ID,
      actorType: 'agent',
      actorId: ACTOR_ID,
      key: {kind: 'foreground', sessionId: 's1', startSeq: 10, rootCallId: 'r-bg-db-1', callId: 'c-bg-db-1'},
      operations: [{action: 'observe', target: card.cardId, evidence: [makeEvidence('ev-bg-db-1')]}],
      summary: 'sibling obs detail',
    });
    await s.sync.afterCommit(obsReceipt, s.grant);
    assert.equal(s.clock.pending, 2);

    s.writes.length = 0;
    s.setDetailHandler(async () => {
      throw new TeamResponseError('blocked', 403);
    });
    await s.clock.advance(60000);
    assert.equal(s.ledger.getVisibility(card.cardId)?.state, 'blocked');
    assert.equal(s.clock.pending, 0);
    assert.equal(s.writes.length, 0);
    await s.clock.advance(10_000_000);
    assert.equal(s.writes.length, 0);
  }

  // 3. enqueueWriteRetry status catch (verifyCardIds after unconfirmed add)
  {
    const s = await syncCase(t);
    s.failNextWrites(1);
    const batch = s.ledger.commit({
      workspaceId: WORKSPACE_ID,
      actorType: 'agent',
      actorId: ACTOR_ID,
      key: {kind: 'foreground', sessionId: 's1', startSeq: 10, rootCallId: 'r-bg-wr-1', callId: 'c-bg-wr-1'},
      operations: [
        {
          action: 'add',
          as: 'n1',
          shareScope: 'shareable',
          kind: 'fact',
          title: 'Write retry blocked',
          content: 'Body',
          applicability: 'App',
          sourceType: 'agent_observation',
          evidence: [makeEvidence('ev-bg-wr-1')],
        },
        {action: 'observe', target: 'n1', evidence: [makeEvidence('ev-bg-wr-2')]},
      ],
      summary: 'write retry status blocked',
    });
    const out = await s.sync.afterCommit(batch, s.grant);
    const cardId = out.items[0].cardId;
    assert.equal(s.clock.pending, 2);

    // Queue a sibling reconcile job on the same card so cancelCardJobs must clear it too.
    s.offline(true);
    await s.sync.reconcile(s.ledger.card(cardId), s.grant);
    assert.equal(s.clock.pending, 3);
    s.offline(false);

    s.failNextStatus(1, () => new TeamResponseError('blocked', 403));
    await s.clock.advance(60000);
    assert.equal(s.ledger.getVisibility(cardId)?.state, 'blocked');
    assert.equal(s.clock.pending, 0);
    assert.equal(s.writes.filter(w => w.command.action === 'observe').length, 0);
    const obsRow = s.ledger.db.prepare('SELECT remote_state, code FROM receipt_items WHERE operation_id = ?').get(out.items[1].operationId);
    assert.equal(obsRow.remote_state, 'failed');
    assert.equal(obsRow.code, 'blocked');
    await s.clock.advance(10_000_000);
    assert.equal(s.writes.filter(w => w.command.action === 'observe').length, 0);
  }
});

test('projectEvidence strips ref/origin/locator and memory-lifecycle never auto-registers', async t => {
  const projected = projectEvidence({
    evidenceId: 'ev-1',
    sourceKind: 'user_assertion',
    observedAt: 0,
    excerpt: 'hello',
    ref: 'local-ref',
    origin: {sessionId: 's1'},
    locator: 'session:s1:1',
  });
  assert.deepEqual(projected, {
    evidenceId: 'ev-1',
    sourceKind: 'user_assertion',
    observedAt: 0,
    excerpt: 'hello',
  });

  const dir = makeTemp(t);
  let ensured = 0;
  let existing = 0;
  const config = {
    dataDir: dir,
    enabled: true,
    teamEndpoint: 'http://127.0.0.1:1/v4',
    workspaces: {[WORKSPACE_ID]: {projectId: PROJECT_ID, contributeRemote: true}},
    lookupWorkspace: id => (id === WORKSPACE_ID ? {id:WORKSPACE_ID} : undefined),
    teamCredentials: {
      ensure: async () => { ensured++; return TOKEN_A; },
      existing: async () => { existing++; return TOKEN_A; },
    },
  };
  const client = teamClientFor(config, {
    endpoint: config.teamEndpoint,
    teamId: TEAM_ID,
    projectId: PROJECT_ID,
  });
  assert.ok(client instanceof TeamClient);
  // Trigger token lookup through client method (expected network failure after existing() lookup).
  await assert.rejects(() => client.facts());
  assert.equal(ensured, 0);
  assert.equal(existing, 1);

  assert.equal(resolveSyncTarget({...config, teamEndpoint: undefined}, WORKSPACE_ID), null);
  const resolved = resolveSyncTarget(config, WORKSPACE_ID, {actorId: ACTOR_ID, generation: 'g1'});
  assert.equal(resolved.contributeRemote, true);
  assert.equal(resolved.writable, true);
  assert.equal(resolved.generation, 'g1');
  assert.equal(ensured, 0);
});
