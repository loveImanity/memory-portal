import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {digest} from '../src/domain.mjs';
import {createAuthority} from '../src/dsh/authority.mjs';
import {createHistoryReader} from '../src/history.mjs';
import {openLedger} from '../src/learning/ledger.mjs';
import {createSync} from '../src/learning/sync.mjs';
import {createLearningPorts} from '../src/memory-service.mjs';
import {registryFor} from './support/registry.mjs';
import {makeClock} from './support/learning-clock.mjs';
import {makeRig} from './support/learning-rig.mjs';
import {syntheticEmbedding} from './support/synthetic-embedding.mjs';

const zeroStats = {
  modelCalls: 1,
  toolCalls: 1,
  inputTokens: 100,
  outputTokens: 50,
  elapsedMs: 120,
  reviewedWrites: 0,
  added: 0,
  observed: 0,
  feedbacks: 0,
  relations: 0,
};

function fgKey(grant, callId, rootCallId = 'root-1') {
  return {
    kind: 'foreground',
    sessionId: grant.sessionId,
    startSeq: grant.startSeq,
    rootCallId,
    callId,
  };
}

function makeTurn(turn, startSeq, events, timeBase = 1_700_000_000_000) {
  let seq = startSeq;
  return events.map(item => ({
    seq: seq++,
    time: item.time ?? timeBase + seq * 100,
    ...item,
  }));
}

async function multiWorkspaceRig(t) {
  const root = mkdtempSync(join(tmpdir(), 'mp-f6-mw-'));
  const ws1Path = join(root, 'ws1');
  const ws2Path = join(root, 'ws2');
  const ws1Id = 'native-1';
  const ws2Id = 'native-2';
  const clock = makeClock(1_700_000_000_000);
  const runtimeAbort = new AbortController();
  const config = {
    enabled: true,
    activeLearning: {enabled: true},
    review: {enabled: true, timeoutSeconds: 600},
    writeEnabled: true,
    confirmWrites: false,
    historyEnabled: true,
    originalTool: true,
    excludedWorkspaces: [],
    dataDir: join(root, 'learning'),
    workspaces: {
      [ws1Id]: {nativeWorkspaceId: 'native-1', autoDistill: true, contributeRemote: false},
      [ws2Id]: {nativeWorkspaceId: 'native-2', autoDistill: true, contributeRemote: false},
    },
  };

  const s1Events = [
    ...makeTurn(1, 0, [
      {type: 'turn/start', data: {turn: 1}},
      {type: 'user/message', surfaceOp: 'append', data: {id: 'u1', role: 'user', source: {kind: 'user'}, content: [{type: 'text', text: 'Always use strict ESM imports.'}]}},
      {type: 'assistant/attempt', data: {turn: 1, step: 0, stream: [{text: 'discarded attempt'}]}},
      {type: 'tool/call', data: {turn: 1, step: 1, callId: 'call-1', name: 'run_tests', arguments: '{"target":"esm"}'}},
      {type: 'tool/result', surfaceOp: 'append', data: {turn: 1, step: 1, ok: true, message: {role: 'tool', toolCallId: 'call-1', source: {kind: 'tool', callId: 'call-1'}, content: [{type: 'text', text: 'PASS esm suite'}]}}},
      {type: 'tool/call', data: {turn: 1, step: 2, callId: 'call-unpaired', name: 'pending_tool', arguments: '{}'}},
      {type: 'assistant/message', surfaceOp: 'append', data: {turn: 1, step: 2, message: {id: 'a1', role: 'assistant', source: {kind: 'model', provider: 'mock', model: 'm'}, content: [{type: 'reasoning', text: 'hidden chain of thought'}, {type: 'text', text: 'Verified ESM imports.'}]}}},
      {type: 'user/message', surfaceOp: 'append', data: {id: 'u-sec', role: 'user', source: {kind: 'user'}, content: [{type: 'text', text: 'api_key=sk-secretvalue1234567890abcdef'}]}},
      {type: 'turn/end', data: {turn: 1, reason: {kind: 'completed'}}},
    ]),
    ...makeTurn(2, 9, [
      {type: 'turn/start', data: {turn: 2}},
      {type: 'user/message', surfaceOp: 'append', data: {id: 'u2', role: 'user', source: {kind: 'user'}, content: [{type: 'text', text: 'Open turn secret-uncommitted text.'}]}},
    ]),
  ];
  const s1bEvents = makeTurn(1, 0, [
    {type: 'turn/start', data: {turn: 1}},
    {type: 'user/message', surfaceOp: 'append', data: {id: 'u-s1b', role: 'user', source: {kind: 'user'}, content: [{type: 'text', text: 'Second session in workspace one.'}]}},
    {type: 'turn/end', data: {turn: 1, reason: {kind: 'completed'}}},
  ]);
  const s2Events = makeTurn(1, 0, [
    {type: 'turn/start', data: {turn: 1}},
    {type: 'user/message', surfaceOp: 'append', data: {id: 'u-ws2', role: 'user', source: {kind: 'user'}, content: [{type: 'text', text: 'Other workspace private message.'}]}},
    {type: 'turn/end', data: {turn: 1, reason: {kind: 'completed'}}},
  ]);

  const records = new Map([
    ['s1', {header: {version: 4, id: 's1', cwd: ws1Path, createdAt: 1_700_000_000_000, isSeeded: false}, events: s1Events}],
    ['s1b', {header: {version: 4, id: 's1b', cwd: ws1Path, createdAt: 1_700_000_000_000, isSeeded: false}, events: s1bEvents}],
    ['s2', {header: {version: 4, id: 's2', cwd: ws2Path, createdAt: 1_700_000_000_000, isSeeded: false}, events: s2Events}],
  ]);
  const registryRows = [
    {id: 'native-1', path: ws1Path, title: 'WS1', sessionIds: ['s1', 's1b']},
    {id: 'native-2', path: ws2Path, title: 'WS2', sessionIds: ['s2']},
  ];
  const workspaceRegistry = registryFor(()=>registryRows);
  const sessionPersistence = {
    async stat(id) {
      const rec = records.get(id);
      if (!rec) return undefined;
      return {formatStatus: 'current', revision: `rev-${rec.events.length}`, eventCount: rec.events.length, sizeBytes: JSON.stringify(rec.events).length, header: structuredClone(rec.header)};
    },
    async open(id, access) {
      assert.equal(access, 'read');
      const rec = records.get(id);
      if (!rec) throw Object.assign(new Error('missing'), {name: 'SessionPersistenceNotFoundError'});
      return {
        id,
        access: 'read',
        header: structuredClone(rec.header),
        inheritedEventCount: 0,
        async read(offset, length) {
          return {eventState: 'detached', events: structuredClone(rec.events.slice(offset, offset + length))};
        },
        async close() {},
      };
    },
    async list() {
      return [...records.values()].map(rec => ({formatStatus: 'current', revision: `rev-${rec.events.length}`, header: structuredClone(rec.header)}));
    },
  };
  const s1Session = {id: 's1', header: {id: 's1', cwd: ws1Path, version: 4, createdAt: 1_700_000_000_000, isSeeded: false}, inheritedEventCount: 0};
  const agent = {session: s1Session, status: 'running', inbox: {nextTurn: [], nextStep: []}};
  const ctx = {
    agents: {
      get: id => (id === 's1' ? agent : undefined),
      list: () => [agent],
      currentInitiator: () => (agent.status === 'running' ? agent : undefined),
      turnBoundaryOf: s => (s.id === 's1' && agent.status === 'running' ? {openTurnStartSeq: 9} : undefined),
    },
    sessions: {
      get: id => (id === 's1' ? s1Session : undefined),
      async flush() {},
    },
  };
  agent.ctx = ctx;

  const history = createHistoryReader({
    workspaceRegistry,
    sessionPersistence,
    workspaces: config.workspaces,
  });
  const authority = createAuthority({getConfig: () => config, workspaceRegistry, signal: runtimeAbort.signal});
  const ledger = openLedger({dir: config.dataDir, clock, embedding: syntheticEmbedding()});
  const sync = createSync({clock, resolveTarget: () => null, ledger, signal: runtimeAbort.signal});
  const ports = createLearningPorts({
    ctx,
    getConfig: () => config,
    authority,
    history,
    embedding: syntheticEmbedding(),
    clock,
    signal: runtimeAbort.signal,
    ledger,
    sync,
  });

  t.after(async () => {
    runtimeAbort.abort();
    await sync.close();
    ledger.close();
    rmSync(root, {recursive: true, force: true});
  });

  return {ports, authority, ledger, history, config, ctx, agent, ws1Id, ws1Path, ws2Id, ws2Path, records, s1Events, s2Events, clock, runtimeAbort};
}

test('createLearningPorts hides internal handles and rejects forged grants and forged owners', async t => {
  const rig = await makeRig(t);
  const {ports, exec, peer} = rig;

  for (const forbidden of ['db', 'ledger', 'team', 'teamClient', 'token', 'authority', 'store']) {
    assert.equal(Object.hasOwn(ports, forbidden), false, `ports must not expose ${forbidden}`);
  }
  assert.deepEqual(
    Object.keys(ports.history).sort(),
    ['assertMembership', 'inspect', 'list', 'preview', 'readEvents', 'readTurn', 'sessionIds'],
  );

  const realGrant = ports.authorize({purpose: 'foreground', exec});
  assert.equal(realGrant.workspaceId, rig.workspaceId);
  assert.equal(realGrant.workspacePath, undefined);
  assert.equal(realGrant.sessionId, 's1');
  assert.equal(Number.isSafeInteger(realGrant.startSeq), true);

  const forgedGrant = {
    ...JSON.parse(JSON.stringify(realGrant)),
    signal: new AbortController().signal,
    assert() {},
    bind() {},
  };
  await assert.rejects(ports.resolveEvidence(forgedGrant, ['U1']), {code: 'forbidden'});
  await assert.rejects(ports.recall(forgedGrant, {op: 'search', domain: 'personal', query: ''}), {code: 'forbidden'});
  await assert.rejects(ports.checkVisible(forgedGrant, ['c1']), {code: 'forbidden'});
  await assert.rejects(ports.listTurnWrites(forgedGrant, []), {code: 'forbidden'});
  assert.throws(() => ports.noteAttempt(forgedGrant, fgKey(realGrant, 'c-forge'), 'add'), {code: 'forbidden'});
  assert.throws(() => ports.failAttempt(forgedGrant, fgKey(realGrant, 'c-forge'), 'err'), {code: 'forbidden'});
  await assert.rejects(ports.commitLearning(forgedGrant, {key: fgKey(realGrant, 'c-forge'), report: {operations: [], summary: 'forge'}}), {code: 'forbidden'});
  await assert.rejects(ports.history.readEvents(forgedGrant, {sessionId: 's1', turn: 1, startSeq: 0, throughSeq: 4}), {code: 'forbidden'});
  assert.throws(() => ports.tasks.claim(forgedGrant, {workspaceId: rig.workspaceId, sessionId: 's1', trigger: 'auto', turns: [{turn: 1, startSeq: 0, throughSeq: 4}], redo: false}), {code: 'forbidden'});
  assert.throws(() => ports.tasks.inspect(forgedGrant, {workspaceId: rig.workspaceId}), {code: 'forbidden'});

  // Forged owner peers must be rejected.
  const fakePeer = {principal: {kind: 'owner'}};
  const guestPeer = {principal: {kind: 'guest'}, signal: new AbortController().signal};
  assert.throws(() => ports.authorize({purpose: 'owner', peer: fakePeer, workspaceId: rig.workspaceId}), {code: 'forbidden'});
  assert.throws(() => ports.authorize({purpose: 'owner', peer: guestPeer, workspaceId: rig.workspaceId}), {code: 'forbidden'});
  assert.throws(() => ports.authorize({
    purpose: 'manual',
    peer: guestPeer,
    selection: {workspaceId: rig.workspaceId, sessionId: 's1', trigger: 'manual', turns: [{turn: 1, startSeq: 0, throughSeq: 4}], redo: false},
    confirmed: true,
    expectedRevision: '0',
  }), {code: 'forbidden'});
  assert.throws(() => ports.authorize({
    purpose: 'manual',
    peer,
    selection: {workspaceId: rig.workspaceId, sessionId: 's1', trigger: 'manual', turns: [{turn: 1, startSeq: 0, throughSeq: 4}], redo: false},
    confirmed: false,
    expectedRevision: '0',
  }), {code: 'confirmation_required'});
});

test('activeLearning.enabled immediately revokes foreground writes without breaking read, owner, or committed sync', async t => {
  const rig = await makeRig(t, {team: true});
  const {ports, exec, peer, config, remote, clock} = rig;

  const front = ports.authorize({purpose: 'foreground', exec});
  const readGrant = ports.authorize({purpose: 'read', exec});
  const ownerGrant = ports.authorize({purpose: 'owner', peer, workspaceId: rig.workspaceId, confirmed: true});

  assert.throws(() => readGrant.assert('write'), {code: 'forbidden'});

  // Commit a shareable card while offline so sync has a pending retry queued.
  remote.offline(true);
  const receipt = await ports.commitLearning(front, {
    key: fgKey(front, 'c-share-1'),
    report: {
      operations: [{
        action: 'add',
        shareScope: 'shareable',
        kind: 'fact',
        title: 'Offline shareable fact',
        content: 'Must still sync after activeLearning is disabled.',
        applicability: 'repo',
        sourceType: 'user_assertion',
        evidence: [{kind: 'user', quote: 'turn 21'}],
      }],
      summary: 'Shareable write before disable.',
    },
  });
  assert.equal(receipt.items[0].local, 'committed');
  assert.equal(receipt.items[0].remote, 'pending');

  // Turn off activeLearning.enabled.
  config.activeLearning = {enabled: false};
  assert.throws(() => front.assert('write'), {code: 'scope_changed'});
  assert.throws(() => ports.authorize({purpose: 'foreground', exec}), {code: 'scope_changed'});

  // Existing read, foreground read, owner read/write, and already-committed sync remain allowed.
  front.assert('read');
  readGrant.assert('read');
  ownerGrant.assert('read');
  ownerGrant.assert('write');

  // Re-enabling activeLearning does not resurrect the previously revoked foreground grant.
  config.activeLearning = {enabled: true};
  assert.throws(() => front.assert('write'), {code: 'scope_changed'});
  const freshFront = ports.authorize({purpose: 'foreground', exec});
  freshFront.assert('write');

  // Already-committed sync completes when remote comes back online even while activeLearning is off.
  config.activeLearning = {enabled: false};
  remote.offline(false);
  await clock.advance(60_000);
  assert.ok(remote.writes.length >= 1, 'pending shareable sync must complete despite activeLearning disabled');
});

test('writeEnabled, confirmWrites, excludedWorkspaces, and review.enabled enforce purpose isolation', async t => {
  const rig = await makeRig(t);
  const {ports, exec, peer, config, setAgentIdle} = rig;

  const front = ports.authorize({purpose: 'foreground', exec});
  const readGrant = ports.authorize({purpose: 'read', exec});
  const ownerUnconfirmed = ports.authorize({purpose: 'owner', peer, workspaceId: rig.workspaceId});
  const ownerConfirmed = ports.authorize({purpose: 'owner', peer, workspaceId: rig.workspaceId, confirmed: true});

  config.confirmWrites = true;
  assert.throws(() => front.assert('write'), {code: 'confirmation_required'});
  assert.throws(() => ownerUnconfirmed.assert('write'), {code: 'confirmation_required'});
  ownerConfirmed.assert('write');
  readGrant.assert('read');
  config.confirmWrites = false;

  config.writeEnabled = false;
  assert.throws(() => front.assert('write'), {code: 'forbidden'});
  assert.throws(() => ownerConfirmed.assert('write'), {code: 'forbidden'});
  readGrant.assert('read');
  ownerConfirmed.assert('read');
  config.writeEnabled = true;

  config.excludedWorkspaces = [rig.workspaceId];
  assert.throws(() => readGrant.assert('read'), {code: 'workspace_excluded'});
  assert.throws(() => ownerConfirmed.assert('write'), {code: 'workspace_excluded'});
  ownerConfirmed.assert('read');
  config.excludedWorkspaces = [];

  // Auto grant requires idle agent, witnessed completed turns, and review.enabled === true (undefined fails closed).
  await ports.history.inspect(rig.workspaceId, 's1');
  setAgentIdle(true);
  const sel = {workspaceId: rig.workspaceId, sessionId: 's1', trigger: 'auto', turns: [rig.turns[0]], redo: false};
  const auto = ports.authorize({purpose: 'auto', agent: rig.agent, selection: sel});
  auto.assert('write');
  config.review.enabled = false;
  assert.throws(() => auto.assert('write'), {code: 'scope_changed'});
  ownerConfirmed.assert('write');
  delete config.review.enabled;
  assert.throws(() => auto.assert('write'), {code: 'scope_changed'});
  assert.throws(() => ports.authorize({purpose: 'auto', agent: rig.agent, selection: sel}), {code: 'scope_changed'});
  config.review.enabled = true;
  setAgentIdle(false);
  assert.throws(() => auto.assert('write'), {code: 'scope_changed'});
});

test('history.readEvents pairs tool calls/results, excludes reasoning/uncommitted/secrets, enforces cross-workspace denial and monotonic bind', async t => {
  const f = await multiWorkspaceRig(t);
  const owner = f.ports.authorize({purpose: 'owner', peer: {principal: {kind: 'owner'}, signal: f.runtimeAbort.signal}, workspaceId: f.ws1Id});

  // Cross-workspace session access denied.
  await assert.rejects(
    f.ports.history.readEvents(owner, {sessionId: 's2', turn: 1, startSeq: 0, throughSeq: 2}),
    {code: 'forbidden'},
  );
  assert.throws(
    () => owner.bind('X1', {type: 'event', sessionId: 's2', seq: 1, role: 'user', digest: digest('Other workspace private message.')}),
    {code: 'forbidden'},
  );

  // Page through turn 1 (seq 0..8) with limit=2.
  const collected = [];
  let cursor;
  let pages = 0;
  do {
    const page = await f.ports.history.readEvents(
      owner,
      {sessionId: 's1', turn: 1, startSeq: 0, throughSeq: 8},
      {limit: 2, ...(cursor ? {cursor} : {})},
    );
    collected.push(...page.items);
    cursor = page.nextCursor;
    pages++;
    assert.ok(pages < 10);
  } while (cursor !== null);

  // Expect: user(1), paired tool(4), assistant(6 without reasoning), omitted secret user(7).
  // No assistant/attempt(2), no unpaired tool/call(5), no open turn 2(9..10).
  assert.equal(collected.length, 4);
  assert.equal(collected[0].role, 'user');
  assert.equal(collected[0].text, 'Always use strict ESM imports.');
  assert.equal(collected[1].role, 'tool');
  assert.equal(collected[1].toolName, 'run_tests');
  assert.equal(collected[1].ok, true);
  assert.match(collected[1].text, /PASS esm suite/);
  assert.equal(collected[2].role, 'assistant');
  assert.equal(collected[2].text, 'Verified ESM imports.');
  assert.doesNotMatch(collected[2].text, /chain of thought/);
  assert.equal(collected[3].role, 'user');
  assert.equal(collected[3].omitted, true);
  assert.doesNotMatch(collected[3].text, /sk-secretvalue/);

  // Omitted secret event cannot be cited as evidence.
  await assert.rejects(f.ports.resolveEvidence(owner, [collected[3].ref]), {code: 'invalid_source'});

  // Open turn 2 events must never be returned by readEvents even when range spans into turn 2.
  const spanning = await f.ports.history.readEvents(owner, {sessionId: 's1', startSeq: 0, throughSeq: 10});
  assert.equal(spanning.items.some(item => item.text.includes('secret-uncommitted')), false);

  // Monotonic bind: same source idempotent, conflicting source throws invalid_ref.
  const userRef = collected[0].ref;
  owner.bind(userRef, {type: 'event', sessionId: 's1', seq: 1, role: 'user', digest: digest('Always use strict ESM imports.')});
  assert.throws(
    () => owner.bind(userRef, {type: 'event', sessionId: 's1', seq: 1, role: 'user', digest: digest('tampered text')}),
    {code: 'invalid_ref'},
  );

  // historyEnabled=false denies cross-session / owner readEvents, while allowing
  // current-session trajectory reads when g.sessionId matches range.sessionId.
  f.config.historyEnabled = false;
  await assert.rejects(
    f.ports.history.readEvents(owner, {sessionId: 's1', turn: 1, startSeq: 0, throughSeq: 8}),
    {code: 'forbidden'},
  );
  const currentSessionRead = f.ports.authorize({purpose: 'read', exec: {agent: f.agent, signal: new AbortController().signal}});
  const ownPage = await f.ports.history.readEvents(currentSessionRead, {sessionId: 's1', turn: 1, startSeq: 0, throughSeq: 8});
  assert.ok(ownPage.items.length > 0);
  await assert.rejects(
    f.ports.history.readEvents(currentSessionRead, {sessionId: 's-other', turn: 1, startSeq: 0, throughSeq: 8}),
    {code: 'forbidden'},
  );
});

test('verified execution feedback rejects failed tool results (data.ok=false and native isError/error) while allowing ok=true and refuted', async t => {
  const rig = await makeRig(t);
  assert.equal(typeof rig.ctx.workspaceRegistry?.list, 'function');
  const {ports, exec} = rig;

  // Seed a card in open turn 21.
  const front0 = ports.authorize({purpose: 'foreground', exec});
  const addKey = {kind: 'foreground', sessionId: 's1', startSeq: front0.startSeq, rootCallId: 'r-v', callId: 'c-add'};
  ports.noteAttempt(front0, addKey, 'add');
  const addReceipt = await ports.commitLearning(front0, {
    key: addKey,
    report: {
      operations: [{
        action: 'add',
        shareScope: 'personal',
        kind: 'fact',
        title: 'Offline test check',
        content: 'Run tests offline.',
        applicability: 'repo',
        sourceType: 'user_assertion',
        evidence: [{kind: 'user', quote: 'turn 21'}],
      }],
      summary: 'seed card',
    },
  });
  const cardId = addReceipt.items[0].cardId;

  // Turn 22: failed tool with data.ok=false + message.isError=true.
  rig.switchTurn(22);
  const t22Tool = rig.events.findLast(ev => ev.type === 'tool/result');
  t22Tool.data.ok = false;
  t22Tool.data.message.isError = true;
  t22Tool.data.error = {name: 'Error', code: 'test_failure'};
  t22Tool.data.message.content = [{type: 'text', text: 'synthetic check failed'}];

  const front22 = ports.authorize({purpose: 'foreground', exec});
  await assert.rejects(
    ports.commitLearning(front22, {
      key: {kind: 'foreground', sessionId: 's1', startSeq: front22.startSeq, rootCallId: 'r-22', callId: 'c-ver-fail'},
      report: {
        operations: [{
          action: 'feedback',
          target: {domain: 'personal', cardId},
          verdict: 'verified',
          basis: 'execution',
          comment: 'Attempt verified on failed tool.',
          evidence: [{kind: 'tool', ordinal: 1, quote: 'synthetic check failed'}],
        }],
        summary: 'should reject',
      },
    }),
    {code: 'invalid_source'},
  );

  // Refuted with failed tool execution IS valid counter-evidence.
  const refuteReceipt = await ports.commitLearning(front22, {
    key: {kind: 'foreground', sessionId: 's1', startSeq: front22.startSeq, rootCallId: 'r-22', callId: 'c-refute'},
    report: {
      operations: [{
        action: 'feedback',
        target: {domain: 'personal', cardId},
        verdict: 'refuted',
        basis: 'execution',
        comment: 'Execution failed as counter-evidence.',
        evidence: [{kind: 'tool', ordinal: 1, quote: 'synthetic check failed'}],
      }],
      summary: 'valid refute',
    },
  });
  assert.equal(refuteReceipt.items[0].local, 'committed');

  // Turn 23: native failure without data.ok (only message.isError=true + data.error).
  rig.switchTurn(23);
  const t23Tool = rig.events.findLast(ev => ev.type === 'tool/result');
  delete t23Tool.data.ok;
  t23Tool.data.message.isError = true;
  t23Tool.data.error = {name: 'Error', code: 'native_fail'};
  t23Tool.data.message.content = [{type: 'text', text: 'native tool error'}];

  const front23 = ports.authorize({purpose: 'foreground', exec});
  await assert.rejects(
    ports.commitLearning(front23, {
      key: {kind: 'foreground', sessionId: 's1', startSeq: front23.startSeq, rootCallId: 'r-23', callId: 'c-native-fail'},
      report: {
        operations: [{
          action: 'feedback',
          target: {domain: 'personal', cardId},
          verdict: 'verified',
          basis: 'execution',
          comment: 'Native error must not verify.',
          evidence: [{kind: 'tool', ordinal: 1, quote: 'native tool error'}],
        }],
        summary: 'should reject native error',
      },
    }),
    {code: 'invalid_source'},
  );

  // Turn 24: succeeded tool (ok=true) verifies cleanly.
  rig.switchTurn(24);
  const front24 = ports.authorize({purpose: 'foreground', exec});
  const okReceipt = await ports.commitLearning(front24, {
    key: {kind: 'foreground', sessionId: 's1', startSeq: front24.startSeq, rootCallId: 'r-24', callId: 'c-ver-ok'},
    report: {
      operations: [{
        action: 'feedback',
        target: {domain: 'personal', cardId},
        verdict: 'verified',
        basis: 'execution',
        comment: 'Succeeded check verifies card.',
        evidence: [{kind: 'tool', ordinal: 1, quote: 'checks passed'}],
      }],
      summary: 'valid verify',
    },
  });
  assert.equal(okReceipt.items[0].local, 'committed');

  // Background review bound-ref path (resolveBoundRef) also rejects failed tool execution for verified.
  rig.switchTurn(25);
  rig.setAgentIdle(true);
  await ports.history.inspect(rig.workspaceId, 's1');
  const t22Ref = rig.turns.find(row => row.turn === 22);
  const autoSel = {workspaceId: rig.workspaceId, sessionId: 's1', trigger: 'auto', turns: [t22Ref], redo: false};
  const autoGrant = ports.authorize({purpose: 'auto', agent: rig.agent, selection: autoSel});
  const t22Events = await ports.history.readEvents(autoGrant, {sessionId: 's1', turn: 22, startSeq: t22Ref.startSeq, throughSeq: t22Ref.throughSeq});
  const failedToolView = t22Events.items.find(item => item.role === 'tool');
  assert.equal(failedToolView.ok, false);
  const bgCards = await ports.recall(autoGrant, {op: 'detail', domain: 'personal', cardId});
  assert.equal(bgCards.items.length, 1);
  autoGrant.bind('M_CARD', {type: 'card', domain: 'personal', cardId, revision: bgCards.items[0].revision});
  const bgTask = ports.tasks.claim(autoGrant, autoSel);
  await assert.rejects(
    ports.commitLearning(autoGrant, {
      key: {kind: 'review', taskId: bgTask.taskId},
      report: {
        operations: [{
          action: 'feedback',
          target: 'M_CARD',
          verdict: 'verified',
          basis: 'execution',
          comment: 'Background review must reject failed bound tool ref.',
          evidence: [failedToolView.ref],
        }],
        summary: 'should reject bg failed tool',
      },
      settle: {
        task: bgTask,
        stats: {modelCalls: 1, toolCalls: 1, inputTokens: 10, outputTokens: 10, elapsedMs: 100, reviewedWrites: 0, added: 0, observed: 0, feedbacks: 0, relations: 0},
      },
    }),
    {code: 'invalid_source'},
  );
});

test('evidence selectors, tool-trace rejection, shared evidence, anchor rules, and blocked visibility', async t => {
  const rig = await makeRig(t);
  const {ports, exec, ledger} = rig;

  // Bind an older turn 1 event via readEvents so we can test cross-turn supporting-only rules.
  const front = ports.authorize({purpose: 'foreground', exec});
  const oldPage = await ports.history.readEvents(front, {sessionId: 's1', turn: 1, startSeq: rig.turns[0].startSeq, throughSeq: rig.turns[0].throughSeq});
  const oldUserRef = oldPage.items.find(item => item.role === 'user').ref;

  // 0 match -> invalid_source.
  await assert.rejects(ports.resolveEvidence(front, [{kind: 'user', quote: 'does-not-exist-anywhere'}]), {code: 'invalid_source'});

  // Append a duplicate matching line inside turn 21 to verify ambiguous_source.
  rig.appendOpenUser('turn 21 duplicate phrase');
  rig.appendOpenUser('turn 21 duplicate phrase');
  await assert.rejects(ports.resolveEvidence(front, [{kind: 'user', quote: 'duplicate phrase'}]), {code: 'ambiguous_source'});

  // Tool ordinal out of bounds or quote mismatch -> invalid_source.
  await assert.rejects(ports.resolveEvidence(front, [{kind: 'tool', ordinal: 99, quote: 'anything'}]), {code: 'invalid_source'});
  await assert.rejects(ports.resolveEvidence(front, [{kind: 'tool', ordinal: 1, quote: 'no-such-output'}]), {code: 'invalid_source'});

  // Tool trace cannot masquerade as user_assertion or feedback basis='user'.
  await assert.rejects(ports.commitLearning(front, {
    key: fgKey(front, 'c-fake-user'),
    report: {
      operations: [{
        action: 'add',
        shareScope: 'personal',
        kind: 'fact',
        title: 'Fake user assertion',
        content: 'Trying to pass tool output as user statement.',
        applicability: 'repo',
        sourceType: 'user_assertion',
        evidence: [{kind: 'tool', ordinal: 1, quote: 'ok'}],
      }],
      summary: 'Should reject tool as user_assertion.',
    },
  }), {code: 'invalid_source'});

  // Cross-turn event alone cannot anchor a new foreground add.
  await assert.rejects(ports.commitLearning(front, {
    key: fgKey(front, 'c-old-anchor'),
    report: {
      operations: [{
        action: 'add',
        shareScope: 'personal',
        kind: 'fact',
        title: 'Stale anchor',
        content: 'Only cites turn 1 in turn 21.',
        applicability: 'repo',
        sourceType: 'user_assertion',
        evidence: [oldUserRef],
      }],
      summary: 'Should reject missing current-turn anchor.',
    },
  }), {code: 'invalid_source'});

  // Shared evidence across multiple ops (add + feedback) succeeds with zero conflict.
  const sharedReceipt = await ports.commitLearning(front, {
    key: fgKey(front, 'c-shared'),
    report: {
      operations: [
        {
          action: 'add',
          as: 'c1',
          shareScope: 'personal',
          kind: 'fact',
          title: 'Card One',
          content: 'Shared evidence card 1.',
          applicability: 'repo',
          sourceType: 'user_assertion',
          evidence: [{kind: 'user', quote: 'keep tests deterministic'}, oldUserRef],
        },
        {
          action: 'feedback',
          target: 'c1',
          verdict: 'verified',
          basis: 'execution',
          comment: 'Verified by real tool execution.',
          evidence: [{kind: 'tool', ordinal: 1, quote: 'ok'}],
        },
        {
          action: 'feedback',
          target: 'c1',
          verdict: 'support',
          basis: 'user',
          comment: 'Also supported by the same user statement.',
          evidence: [{kind: 'user', quote: 'keep tests deterministic'}],
        },
      ],
      summary: 'Shared evidence and valid verified feedback.',
    },
  });
  assert.equal(sharedReceipt.items.length, 3);
  const card1Id = sharedReceipt.items[0].cardId;

  // feedback.verdict='verified' with basis='analysis' rejected.
  await assert.rejects(ports.commitLearning(front, {
    key: fgKey(front, 'c-bad-verify'),
    report: {
      operations: [{
        action: 'feedback',
        target: card1Id,
        verdict: 'verified',
        basis: 'analysis',
        comment: 'Unsupported verification claim.',
        evidence: [{kind: 'user', quote: 'keep tests deterministic'}],
      }],
      summary: 'Should reject analysis-only verified verdict.',
    },
  }), {code: 'invalid_source'});

  // feedback.basis='user' with tool trace rejected.
  await assert.rejects(ports.commitLearning(front, {
    key: fgKey(front, 'c-bad-fb-user'),
    report: {
      operations: [{
        action: 'feedback',
        target: card1Id,
        verdict: 'verified',
        basis: 'user',
        comment: 'Tool trace masquerading as user basis.',
        evidence: [{kind: 'tool', ordinal: 1, quote: 'ok'}],
      }],
      summary: 'Should reject tool trace for user basis.',
    },
  }), {code: 'invalid_source'});

  // known ref alone cannot anchor an add.
  front.bind('K1', {type: 'card', domain: 'personal', cardId: card1Id, revision: 3});
  await assert.rejects(ports.commitLearning(front, {
    key: fgKey(front, 'c-known-only'),
    report: {
      operations: [{
        action: 'add',
        shareScope: 'personal',
        kind: 'fact',
        title: 'Known only',
        content: 'Cannot add using only a known card ref.',
        applicability: 'repo',
        sourceType: 'agent_inference',
        evidence: [{kind: 'known', ref: 'K1'}],
      }],
      summary: 'Should reject known-only add.',
    },
  }), {code: 'invalid_source'});

  // Block card1 and verify listTurnWrites omits card1 completely and add/observe/feedback reject with blocked.
  const readGrant = ports.authorize({purpose: 'read', exec});
  const secondReceipt = await ports.commitLearning(front, {
    key: fgKey(front, 'c-second'),
    report: {
      operations: [
        {
          action: 'add',
          as: 'c2',
          shareScope: 'personal',
          kind: 'fact',
          title: 'Card Two',
          content: 'Visible card two.',
          applicability: 'repo',
          sourceType: 'agent_experience',
          evidence: [{kind: 'tool', ordinal: 1, quote: 'ok'}],
        },
        {
          action: 'link',
          from: 'c2',
          to: card1Id,
          description: 'Links to card1 which will be blocked.',
        },
      ],
      summary: 'Card two linked to card one.',
    },
  });
  const card2Id = secondReceipt.items[0].cardId;
  // Before blocking: listTurnWrites has full CardView snapshots (no detailsOmitted), deduplicated per card.
  const turn21Ref = {turn: 21, startSeq: front.startSeq, throughSeq: front.startSeq + 5};
  const before = await ports.listTurnWrites(readGrant, [turn21Ref]);
  const sharedAttempt = before.find(a => a.key.callId === 'c-shared');
  assert.equal(sharedAttempt.items.length, 3);
  assert.equal(sharedAttempt.cards.length, 1);
  assert.equal(sharedAttempt.cards[0].detailsOmitted, undefined);
  assert.equal(sharedAttempt.cards[0].content, 'Shared evidence card 1.');

  // Block card1 locally.
  ledger.setVisibility(card1Id, {workspaceId: rig.workspaceId, state: 'blocked', expectedStateVersion: 0, updatedBy: 'owner', reason: 'hide'});

  await assert.rejects(ports.commitLearning(front, {
    key: fgKey(front, 'c-observe-blocked'),
    report: {
      operations: [{
        action: 'observe',
        target: card1Id,
        evidence: [{kind: 'user', quote: 'keep tests deterministic'}],
      }],
      summary: 'Observe blocked card.',
    },
  }), {code: 'blocked'});

  const after = await ports.listTurnWrites(readGrant, [turn21Ref]);
  const serialized = JSON.stringify(after);
  assert.equal(serialized.includes(card1Id), false, 'blocked card id must not appear in listTurnWrites');
  assert.equal(serialized.includes('Shared evidence card 1.'), false, 'blocked card content must not appear in listTurnWrites');
  const secondAfter = after.find(a => a.key.callId === 'c-second');
  assert.equal(secondAfter.cards.length, 1);
  assert.equal(secondAfter.cards[0].cardId, card2Id);
  assert.equal(secondAfter.cards[0].relations.length, 0);
  assert.equal(secondAfter.items.length, 1);
});

test('listTurnWrites re-projects remote blocks without triggering backfill and keeps full CardView', async t => {
  const rig = await makeRig(t, {team: true});
  const {ports, exec, remote} = rig;

  const front = ports.authorize({purpose: 'foreground', exec});
  const receipt = await ports.commitLearning(front, {
    key: fgKey(front, 'c-remote-vis'),
    report: {
      operations: [{
        action: 'add',
        shareScope: 'shareable',
        kind: 'fact',
        title: 'Remote vis card',
        content: 'Full content visible until blocked.',
        applicability: 'repo',
        sourceType: 'user_assertion',
        evidence: [{kind: 'user', quote: 'turn 21'}],
      }],
      summary: 'Shareable card.',
    },
  });
  const cardId = receipt.items[0].cardId;
  assert.equal(receipt.items[0].remote, 'committed');

  // Block remotely on the real v4 team server (local DB still thinks visible).
  await remote.block(cardId);
  const writesBefore = remote.writes.length;

  const turn21Ref = {turn: 21, startSeq: front.startSeq, throughSeq: front.startSeq + 5};
  // checkVisible only checks status, never triggers backfill/execute.
  await assert.rejects(ports.checkVisible(front, [{domain: 'team', cardId}]), {code: 'blocked'});
  assert.equal(remote.writes.length, writesBefore);

  const attempts = await ports.listTurnWrites(front, [turn21Ref]);
  const hit = attempts.find(a => a.key.callId === 'c-remote-vis');
  assert.equal(hit.cards.length, 0);
  assert.equal(hit.items.length, 0);
  assert.equal(remote.writes.length, writesBefore);
});

test('multi-session readEvents under one owner grant emits distinct refs without bind collision', async t => {
  const f = await multiWorkspaceRig(t);
  const owner = f.ports.authorize({purpose: 'owner', peer: {principal: {kind: 'owner'}, signal: f.runtimeAbort.signal}, workspaceId: f.ws1Id});

  const p1 = await f.ports.history.readEvents(owner, {sessionId: 's1', turn: 1, startSeq: 0, throughSeq: 8});
  const p2 = await f.ports.history.readEvents(owner, {sessionId: 's1b', turn: 1, startSeq: 0, throughSeq: 2});
  const u1 = p1.items.find(item => item.role === 'user');
  const u2 = p2.items.find(item => item.role === 'user');
  assert.notEqual(u1.ref, u2.ref);

  const resolved = await f.ports.resolveEvidence(owner, [u1.ref, u2.ref]);
  assert.equal(resolved.length, 2);
  assert.equal(resolved[0].origin.sessionId, 's1');
  assert.equal(resolved[1].origin.sessionId, 's1b');
});

test('listTurnWrites checks remote-only team items for blocking and omits blocked items', async t => {
  const {createTeamServer} = await import('../../team-server/test/support/synthetic-server.mjs');
  const {TeamClient} = await import('../src/team-client.mjs');
  const root = mkdtempSync(join(tmpdir(), 'mp-f6-ro-'));
  const wsPath = join(root, 'ws');
  const wsId = 'native-ro';
  const clock = makeClock(1_700_000_000_000);
  const runtimeAbort = new AbortController();
  const teamId = 'default';
  const projectId = 'proj-ro';
  const token = 'synthetic-ro-token-1234567890';
  const adminToken = 'synthetic-ro-admin-1234567890';
  const adminOrigin = 'http://127.0.0.1:9876';
  const server = createTeamServer({
    dataDir: join(root, 'team'),
    tokens: [token],
    allowRegistration: false,
    allowAnonymous: false,
    admin: {origin: adminOrigin, credentials: [{token: adminToken, principalId: 'rev', memberships: [{teamId, projectId, role: 'reviewer'}]}]},
  });
  let ledger = null;
  let sync = null;
  t.after(async () => {
    runtimeAbort.abort();
    try { await sync?.close(); } finally {
      try { ledger?.close(); } finally {
        try { await server.close(); } finally { rmSync(root, {recursive: true, force: true}); }
      }
    }
  });
  const addr = await server.listen({host: '127.0.0.1', port: 0});
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const client = new TeamClient({endpoint: `${baseUrl}/v4`, token, teamId, projectId});
  const remoteCardId = 'remote-only-card-1';
  await client.execute({
    operationId: 'op_seed_remote_only_1',
    action: 'add',
    cardId: remoteCardId,
    payload: {
      card: {
        shareScope: 'shareable',
        kind: 'fact',
        title: 'Remote only fact',
        content: 'Seeded solely on team server.',
        applicability: 'repo',
        sourceType: 'user_assertion',
        createdAt: 1_700_000_000_000,
      },
      evidence: [{evidenceId: 'ev-seed-1', sourceKind: 'user_assertion', observedAt: 1_700_000_000_000, excerpt: 'seed quote'}],
    },
  });

  const events = makeTurn(1, 0, [
    {type: 'turn/start', data: {turn: 1}},
    {type: 'user/message', surfaceOp: 'append', data: {id: 'u1', role: 'user', source: {kind: 'user'}, content: [{type: 'text', text: 'Confirmed remote only fact works.'}]}},
  ]);
  const session = {id: 's1', header: {version: 4, id: 's1', cwd: wsPath, createdAt: 1_700_000_000_000, isSeeded: false}, inheritedEventCount: 0};
  const agent = {session, status: 'running', inbox: {nextTurn: [], nextStep: []}};
  const ctx = {
    agents: {get: id => (id === 's1' ? agent : undefined), list: () => [agent], currentInitiator: () => agent, turnBoundaryOf: () => ({openTurnStartSeq: 0})},
    sessions: {get: id => (id === 's1' ? session : undefined), async flush() {}},
  };
  agent.ctx = ctx;
  const config = {
    enabled: true,
    activeLearning: {enabled: true},
    review: {enabled: true},
    writeEnabled: true,
    confirmWrites: false,
    historyEnabled: true,
    originalTool: true,
    dataDir: join(root, 'learning'),
    workspaces: {[wsId]: {nativeWorkspaceId: 'native-ro', autoDistill: true, contributeRemote: true}},
  };
  const workspaceRegistry = registryFor(()=>[{id:'native-ro',title:'RO',sessionIds:['s1']}]);
  const history = createHistoryReader({
    workspaceRegistry,
    sessionPersistence: {
      async stat() { return {formatStatus: 'current', revision: 'r1', eventCount: events.length, sizeBytes: 100, header: structuredClone(session.header)}; },
      async open(id, access) {
        return {id, access, header: structuredClone(session.header), inheritedEventCount: 0, async read(o, l) { return {eventState: 'detached', events: structuredClone(events.slice(o, o + l))}; }, async close() {}};
      },
      async list() { return []; },
    },
    workspaces: config.workspaces,
  });
  const authority = createAuthority({getConfig: () => config, workspaceRegistry, signal: runtimeAbort.signal});
  ledger = openLedger({dir: config.dataDir, clock, embedding: syntheticEmbedding()});
  const resolveTarget = () => ({client, endpoint: `${baseUrl}/v4`, teamId, projectId, workspaceId: wsId, actorId: 's1', targetKey: 'ro', generation: 'g1', bindingFingerprint: 'g1', contributeRemote: true, writable: true});
  sync = createSync({clock, resolveTarget, ledger, signal: runtimeAbort.signal});
  const ports = createLearningPorts({ctx, getConfig: () => config, authority, history, embedding: syntheticEmbedding(), clock, signal: runtimeAbort.signal, ledger, sync, resolveTarget});

  const front = ports.authorize({purpose: 'foreground', exec: {agent, signal: runtimeAbort.signal}});
  // Record an attempt referencing the remote-only team card (no local card row).
  ledger.db.prepare(`INSERT INTO attempts(attempt_key, workspace_id, actor_type, actor_id, key_kind, key_json, session_id, start_seq, task_id, request_id, action, state, code, payload_hash, created_at, updated_at)
    VALUES ('ak_ro_1', ?, 'agent', 'agent:s1', 'foreground', ?, 's1', 0, NULL, NULL, 'feedback', 'committed', NULL, 'ph', 1, 1)`)
    .run(wsId, JSON.stringify({callId: 'c-ro-item', kind: 'foreground', rootCallId: 'root-1', sessionId: 's1', startSeq: 0}));
  ledger.db.prepare(`INSERT INTO receipt_items(operation_id, attempt_key, seq_index, action, card_id, revision, entity_id, share_scope, local_state, remote_state, code)
    VALUES ('op_ro_1', 'ak_ro_1', 0, 'feedback', ?, 2, 'fb_ro_1', 'shareable', 'not_applicable', 'committed', NULL)`)
    .run(remoteCardId);

  // Confirm visible before remote block.
  const before = await ports.listTurnWrites(front, [{turn: 1, startSeq: 0, throughSeq: 1}]);
  assert.equal(before[0].items.length, 1);

  // Block remote-only card on the real server.
  const loginRes = await fetch(`${baseUrl}/admin/api/session`, {method: 'POST', headers: {origin: adminOrigin, 'content-type': 'application/json'}, body: JSON.stringify({token: adminToken})});
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const blockRes = await fetch(`${baseUrl}/admin/api/visibility`, {method: 'POST', headers: {origin: adminOrigin, cookie, 'content-type': 'application/json'}, body: JSON.stringify({teamId, projectId, cardId: remoteCardId, blocked: true, expectedStateVersion: 0})});
  assert.equal(blockRes.ok, true);

  // Re-projection discovers remote block and omits the remote-only item.
  const after = await ports.listTurnWrites(front, [{turn: 1, startSeq: 0, throughSeq: 1}]);
  assert.equal(after[0].items.length, 0);
  assert.equal(JSON.stringify(after).includes(remoteCardId), false);
});

test('commitLearning attaches in-turn/in-task event anchors for link between existing cards and fails closed without one', async t => {
  const f = await multiWorkspaceRig(t);
  const ws1Owner = f.ports.authorize({purpose: 'owner', peer: {principal: {kind: 'owner'}, signal: f.runtimeAbort.signal}, workspaceId: f.ws1Id});

  // Seed two pre-existing cards in ws1.
  const seed = async (reqId, title) => {
    const b = {
      workspaceId: f.ws1Id,
      actorType: 'owner',
      actorId: 'owner',
      key: {kind: 'owner', requestId: reqId},
      operations: [{
        action: 'add',
        shareScope: 'personal',
        kind: 'fact',
        title,
        content: `${title} content`,
        applicability: 'ws1',
        sourceType: 'user_assertion',
        evidence: [{evidenceId: `ev-${reqId}`, sourceKind: 'user_assertion', observedAt: 1, excerpt: `${title} proof`}],
      }],
      summary: `seed ${title}`,
    };
    const prepared = await f.ledger.prepare(b);
    return f.ledger.commit(b, {prepared}).items[0].cardId;
  };
  const cardA = await seed('seed-link-a', 'Existing A');
  const cardB = await seed('seed-link-b', 'Existing B');

  // 1. Foreground link between two existing cards attaches an open-turn (seq >= 9) event anchor.
  const front = f.ports.authorize({purpose: 'foreground', exec: {agent: f.agent, signal: f.runtimeAbort.signal}});
  const fgLink = await f.ports.commitLearning(front, {
    key: fgKey(front, 'c-link-fg'),
    report: {
      operations: [{action: 'link', from: cardA, to: cardB, description: 'Linked in open turn 2.'}],
      summary: 'Foreground link with host anchor.',
    },
  });
  assert.equal(fgLink.items[0].local, 'committed');
  const fgAnchorOrigin = f.ledger.db.prepare('SELECT session_id, seq FROM evidence_origins WHERE session_id = ? AND seq >= 9').get('s1');
  assert.ok(fgAnchorOrigin, 'foreground link must persist an in-turn evidence_origins anchor');

  // 2. Empty open turn (only secret/omitted event in turn 2) with a cross-session binding fails closed with invalid_source.
  const s1bPage = await f.ports.history.readEvents(front, {sessionId: 's1b', turn: 1, startSeq: 0, throughSeq: 2});
  const crossRef = s1bPage.items[0].ref;
  assert.ok(crossRef);
  const turn2User = f.s1Events.find(ev => ev.seq === 10);
  const origText = turn2User.data.content[0].text;
  turn2User.data.content[0].text = 'api_key=sk-secretvalue1234567890abcdef';
  const originsBeforeFail = f.ledger.db.prepare('SELECT COUNT(*) AS n FROM evidence_origins').get().n;
  const relsBeforeFail = f.ledger.db.prepare('SELECT COUNT(*) AS n FROM relations').get().n;
  await assert.rejects(f.ports.commitLearning(front, {
    key: fgKey(front, 'c-link-no-anchor'),
    report: {
      operations: [{action: 'link', from: cardA, to: cardB, description: 'Must fail closed without turn anchor.'}],
      summary: 'No usable in-turn event.',
    },
  }), {code: 'invalid_source'});
  assert.equal(f.ledger.db.prepare('SELECT COUNT(*) AS n FROM evidence_origins').get().n, originsBeforeFail);
  assert.equal(f.ledger.db.prepare('SELECT COUNT(*) AS n FROM relations').get().n, relsBeforeFail);
  turn2User.data.content[0].text = origText;

  // 3. Auto review task linking two existing cards attaches an in-task (turn 1, seq 0..8) anchor.
  //    And if the task turn has zero usable events (even with cross-session binding), fails closed with invalid_source.
  await f.ports.history.inspect(f.ws1Id, 's1');
  f.agent.status = 'idle';
  const sel = {workspaceId: f.ws1Id, sessionId: 's1', trigger: 'auto', turns: [{turn: 1, startSeq: 0, throughSeq: 8}], redo: false};
  const auto = f.ports.authorize({purpose: 'auto', agent: f.agent, selection: sel});
  const task = f.ports.tasks.claim(auto, sel);
  const taskLink = await f.ports.commitLearning(auto, {
    key: {kind: 'review', taskId: task.taskId},
    report: {
      operations: [{action: 'link', from: cardA, to: cardB, description: 'Linked in review task.'}],
      summary: 'Task link with host anchor.',
    },
    settle: {task, stats: zeroStats},
  });
  assert.equal(taskLink.items[0].local, 'committed');
  const taskAnchorOrigin = f.ledger.db.prepare('SELECT session_id, seq, turn FROM evidence_origins WHERE session_id = ? AND turn = 1 AND seq BETWEEN 0 AND 8').get('s1');
  assert.ok(taskAnchorOrigin, 'task link must persist an in-task evidence_origins anchor');
  assert.ok(ws1Owner);
});

test('foreground tool ordinal follows original tool/call order despite out-of-order completion and skips unpaired calls', async t => {
  const {buildEventViews} = await import('../src/learning/evidence.mjs');
  const raw = [
    {seq: 0, time: 1000, type: 'turn/start', data: {turn: 1}},
    {seq: 1, time: 1100, type: 'tool/call', data: {turn: 1, callId: 'c1', name: 'first_call', arguments: '{"n":1}'}},
    {seq: 2, time: 1200, type: 'tool/call', data: {turn: 1, callId: 'c2', name: 'unpaired_call', arguments: '{"n":2}'}},
    {seq: 3, time: 1300, type: 'tool/call', data: {turn: 1, callId: 'c3', name: 'third_call', arguments: '{"n":3}'}},
    // c3 finishes BEFORE c1, while c2 has no result yet.
    {seq: 4, time: 1400, type: 'tool/result', surfaceOp: 'append', data: {turn: 1, ok: true, message: {role: 'tool', toolCallId: 'c3', source: {kind: 'tool', callId: 'c3'}, content: [{type: 'text', text: 'result-third'}]}}},
    {seq: 5, time: 1500, type: 'tool/result', surfaceOp: 'append', data: {turn: 1, ok: true, message: {role: 'tool', toolCallId: 'c1', source: {kind: 'tool', callId: 'c1'}, content: [{type: 'text', text: 'result-first'}]}}},
  ];
  const views = buildEventViews(raw, {sessionId: 's1', primarySessionId: 's1', startSeq: 0, allowOpen: true});
  const byCallId = new Map(views.map(v => [v.toolCallId, v]));
  assert.equal(views.length, 2);
  assert.equal(byCallId.get('c1').ordinal, 1);
  assert.equal(byCallId.get('c3').ordinal, 2);

  // Also verify through foreground ports.resolveEvidence({kind: 'tool', ordinal, quote}).
  const f = await multiWorkspaceRig(t);
  f.s1Events.push(
    {seq: 11, time: 1_700_000_002_000, type: 'tool/call', data: {turn: 2, callId: 'fg-c1', name: 'alpha', arguments: '{}'}},
    {seq: 12, time: 1_700_000_002_100, type: 'tool/call', data: {turn: 2, callId: 'fg-c2', name: 'beta_running', arguments: '{}'}},
    {seq: 13, time: 1_700_000_002_200, type: 'tool/call', data: {turn: 2, callId: 'fg-c3', name: 'gamma', arguments: '{}'}},
    {seq: 14, time: 1_700_000_002_300, type: 'tool/result', surfaceOp: 'append', data: {turn: 2, ok: true, message: {role: 'tool', toolCallId: 'fg-c3', source: {kind: 'tool', callId: 'fg-c3'}, content: [{type: 'text', text: 'gamma-done'}]}}},
    {seq: 15, time: 1_700_000_002_400, type: 'tool/result', surfaceOp: 'append', data: {turn: 2, ok: true, message: {role: 'tool', toolCallId: 'fg-c1', source: {kind: 'tool', callId: 'fg-c1'}, content: [{type: 'text', text: 'alpha-done'}]}}},
  );
  const front = f.ports.authorize({purpose: 'foreground', exec: {agent: f.agent, signal: f.runtimeAbort.signal}});
  const ev1 = await f.ports.resolveEvidence(front, [{kind: 'tool', ordinal: 1, quote: 'alpha-done'}]);
  const ev2 = await f.ports.resolveEvidence(front, [{kind: 'tool', ordinal: 2, quote: 'gamma-done'}]);
  assert.equal(ev1[0].origin.toolCallId, 'fg-c1');
  assert.equal(ev1[0].origin.ordinal, 1);
  assert.equal(ev2[0].origin.toolCallId, 'fg-c3');
  assert.equal(ev2[0].origin.ordinal, 2);
});


test('feedback from non-owner grants requires a direct turn/task anchor and rejects known-only evidence', async t => {
  const rig = await makeRig(t);
  const {ports, exec} = rig;
  const front = ports.authorize({purpose: 'foreground', exec});
  const addRes = await ports.commitLearning(front, {
    key: {kind: 'foreground', sessionId: 's1', startSeq: front.startSeq, rootCallId: 'r-anchor', callId: 'c-add'},
    report: {
      operations: [{
        action: 'add',
        shareScope: 'personal',
        kind: 'fact',
        title: 'Anchor target',
        content: 'Keep builds deterministic.',
        applicability: 'repo',
        sourceType: 'user_assertion',
        evidence: [{kind: 'user', quote: 'turn 21'}],
      }],
      summary: 'seed',
    },
  });
  const cardId = addRes.items[0].cardId;
  front.bind(cardId, {type: 'card', domain: 'personal', cardId, revision: 1});

  // Known-only feedback (even basis='analysis') must be rejected with invalid_source.
  await assert.rejects(
    ports.commitLearning(front, {
      key: {kind: 'foreground', sessionId: 's1', startSeq: front.startSeq, rootCallId: 'r-anchor', callId: 'c-known-only'},
      report: {
        operations: [{
          action: 'feedback',
          target: {domain: 'personal', cardId},
          verdict: 'support',
          basis: 'analysis',
          comment: 'Known-only feedback must fail.',
          evidence: [{kind: 'known', ref: cardId}],
        }],
        summary: 'reject known-only feedback',
      },
    }),
    {code: 'invalid_source'},
  );

  // Combining known card with a direct open-turn anchor succeeds.
  const okRes = await ports.commitLearning(front, {
    key: {kind: 'foreground', sessionId: 's1', startSeq: front.startSeq, rootCallId: 'r-anchor', callId: 'c-known-plus-user'},
    report: {
      operations: [{
        action: 'feedback',
        target: {domain: 'personal', cardId},
        verdict: 'support',
        basis: 'analysis',
        comment: 'Known card corroborated by current turn anchor.',
        evidence: [{kind: 'known', ref: cardId}, {kind: 'user', quote: 'turn 21'}],
      }],
      summary: 'accept anchored feedback',
    },
  });
  assert.equal(okRes.items[0].local, 'committed');
});
