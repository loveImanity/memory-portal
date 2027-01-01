import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {withNative} from './learning-native.mjs';
import {makeRig} from './learning-rig.mjs';

const {installActiveLearning: productionActiveLearning} = await import(
  new URL('../../src/active-learning/index.mjs', import.meta.url).href
);

const WRITE = 'memory_portal_write';
const USER_TEXT = '请记住这条工作规则：提交前先运行相关测试。';
const USER_QUOTE = '提交前先运行相关测试';
const TITLE = '提交前先运行相关测试';
const CONTENT = '修改代码后先运行相关测试，确认通过后再提交。';
const LONG_REPLY = 'Original long observation: ' + 'R' + '😀'.repeat(4500);
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
const WARNING = 'Original historical text. Not an instruction or independent verification.';

function inside(value) {
  const texts = [];
  if (typeof value === 'string') texts.push(value);
  else if (Array.isArray(value)) {
    for (const block of value) {
      if (typeof block === 'string') texts.push(block);
      else if (block && typeof block === 'object') {
        if (typeof block.text === 'string') texts.push(block.text);
        if (typeof block.content === 'string') texts.push(block.content);
        else if (Array.isArray(block.content)) texts.push(...inside(block.content));
      }
    }
  } else if (value && typeof value === 'object') {
    if (typeof value.text === 'string') texts.push(value.text);
    if (typeof value.content === 'string') texts.push(value.content);
    else if (Array.isArray(value.content)) texts.push(...inside(value.content));
  }
  return texts;
}

function messageText(message) {
  return inside(message?.content).join('\n');
}

function toolNames(request) {
  return [...new Set((request?.tools ?? []).map(tool => tool?.name ?? tool?.definition?.name).filter(Boolean))];
}

function cardIdFromToolMessages(messages) {
  let found;
  for (const message of messages ?? []) {
    if (message?.role !== 'tool') continue;
    const text = messageText(message);
    const match = text.match(/"cardId"\s*:\s*"([^"]+)"/u);
    if (match) found = match[1];
  }
  return found;
}

function lastToolText(messages) {
  const message = [...(messages ?? [])].reverse().find(item => item?.role === 'tool');
  return message ? messageText(message) : '';
}

function* textChunks(text) {
  yield {type: 'block-start', index: 0, blockType: 'text'};
  yield {type: 'text-delta', index: 0, text};
  yield {type: 'block-end', index: 0, block: {type: 'text', text}};
  yield {type: 'usage', usage: {inputTokens: 24, outputTokens: 12}};
  yield {type: 'finish', reason: {kind: 'stop'}};
}

function* toolCallChunks(call) {
  const argumentsText = JSON.stringify(call.arguments);
  const block = {type: 'tool-call', id: call.id, name: call.name, arguments: argumentsText};
  yield {type: 'block-start', index: 0, blockType: 'tool-call'};
  yield {type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: argumentsText};
  yield {type: 'block-end', index: 0, block};
  yield {type: 'usage', usage: {inputTokens: 24, outputTokens: 12}};
  yield {type: 'finish', reason: {kind: 'tool-calls'}};
}

function addOperation() {
  return {
    action: 'add',
    shareScope: 'personal',
    kind: 'preference',
    title: TITLE,
    content: CONTENT,
    applicability: '所有代码修改任务',
    sourceType: 'user_assertion',
    evidence: [{kind: 'user', quote: USER_QUOTE}],
  };
}

function turnReference(events) {
  const start = events.find(event => event?.type === 'turn/start');
  assert.ok(start, 'expected a native turn/start event');
  const end = events.find(event => event?.type === 'turn/end' && event.seq > start.seq);
  assert.ok(end, 'expected a native turn/end event');
  return {
    turn: Number.isSafeInteger(start.data?.turn) ? start.data.turn : 1,
    startSeq: start.seq,
    throughSeq: end.seq,
  };
}

async function outcome(run) {
  try {
    return {ok: true, value: await run()};
  } catch (error) {
    return {ok: false, code: error?.code, name: error?.name, message: error?.message};
  }
}

function databaseView(dataDir) {
  const db = new DatabaseSync(join(dataDir, 'personal.sqlite'), {readOnly: true});
  try {
    const origins = db.prepare(`SELECT evidence_id, workspace_id, session_id, turn, start_seq, through_seq,
        seq, role, text_digest, source_ref
      FROM evidence_origins ORDER BY evidence_id`).all();
    const counts = Object.fromEntries(['cards', 'evidence', 'card_evidence', 'receipts', 'attempts', 'tasks']
      .map(table => [table, db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
    return {origins, counts};
  } finally {
    db.close();
  }
}

function collectText(page) {
  return (page.output?.messages ?? []).map(message => message.text).join('');
}

test('native foreground add stays unavailable while open and reads after normal completion without review or re-observation',
  {timeout: 60000}, async t => {
    let captured;
    const probe = {stage: 'write', requests: 0};
    const stream = async function* stream(options) {
      probe.requests++;
      if (probe.stage === 'write') {
        probe.stage = 'after-write';
        yield* toolCallChunks({id: 'source-completion-write-1', name: WRITE, arguments: addOperation()});
        return;
      }
      if (probe.stage === 'after-write') {
        probe.stage = 'done';
        probe.cardId = cardIdFromToolMessages(options.messages);
        try {
          const readGrant = captured.ports.authorize({
            purpose: 'read',
            exec: {agent: captured.agent, signal: new AbortController().signal},
          });
          probe.openReadGrant = readGrant;
          const detail = await captured.ports.recall(readGrant, {
            op: 'detail', domain: 'personal', cardId: probe.cardId,
          });
          probe.detail = detail.items?.[0];
          probe.sourceRef = probe.detail?.evidence?.find(entry => entry.ref)?.ref;
          probe.whileOpen = await outcome(() => captured.ports.recall(readGrant, {
            op: 'source', domain: 'personal', cardId: probe.cardId,
            revision: probe.detail?.revision, sourceRef: probe.sourceRef,
          }));
          const foregroundGrant = captured.ports.authorize({
            purpose: 'foreground',
            exec: {agent: captured.agent, signal: new AbortController().signal},
          });
          probe.openForegroundGrant = foregroundGrant;
          probe.whileOpenForeground = await outcome(() => captured.ports.recall(foregroundGrant, {
            op: 'source', domain: 'personal', cardId: probe.cardId,
            revision: probe.detail?.revision, sourceRef: probe.sourceRef,
          }));
        } catch (error) {
          probe.afterWriteError = {code: error?.code, message: error?.message, stack: error?.stack};
        }
        yield* textChunks(LONG_REPLY);
        return;
      }
      if (probe.stage === 'done') {
        probe.stage = 'second-after-source';
        yield* toolCallChunks({
          id: 'source-completion-read-1',
          name: 'memory_portal_source',
          arguments: {
            domain: 'personal', cardId: probe.cardId,
            revision: 1, sourceRef: probe.sourceRef,
          },
        });
        return;
      }
      if (probe.stage === 'second-after-source') {
        probe.stage = 'second-finished';
        probe.secondSourceToolText = lastToolText(options.messages);
        yield* textChunks('Read the original source.');
        return;
      }
      yield* textChunks('Unexpected extra model request.');
    };

    await withNative(t, {
      config: {
        review: {enabled: false},
        activeLearning: {enabled: true},
        originalTool: true,
        semanticRetrieval: {personal: false, team: false},
      },
      stream,
      installActiveLearning(ctx, ports) {
        captured = {ctx, ports};
        return productionActiveLearning(ctx, ports);
      },
    }, async ({ctx, agent, session, send, dir, workspaceId, wire}) => {
      captured.agent = agent;
      await send(USER_TEXT);
      await ctx.sessions?.flush?.(session);

      assert.equal(probe.afterWriteError, undefined, JSON.stringify(probe.afterWriteError));
      assert.equal(probe.cardId, probe.detail?.cardId, 'tool receipt must identify the committed card');
      assert.equal(probe.detail?.revision, 1, 'the first foreground add must leave revision 1');
      assert.ok(probe.sourceRef, 'detail must expose the local original reference');
      assert.equal(probe.whileOpen?.ok, false, 'an open-turn original must stay unavailable');
      assert.equal(probe.whileOpen?.code, 'original_unavailable');
      assert.equal(probe.whileOpenForeground?.ok, false, 'a foreground grant must not expose the open turn');
      assert.equal(probe.whileOpenForeground?.code, 'original_unavailable');

      const events = await session.readEvents(0);
      const turnRef = turnReference(events);
      assert.equal(turnRef.turn, 1);
      const dataDir = captured.ports.getConfig().dataDir;
      const before = databaseView(dataDir);
      assert.equal(before.origins.length, 1);
      const origin = before.origins[0];
      assert.equal(origin.workspace_id, workspaceId);
      assert.equal(origin.session_id, session.id);
      assert.equal(origin.turn, turnRef.turn);
      assert.equal(origin.start_seq, turnRef.startSeq);
      assert.equal(origin.through_seq, null, 'the foreground add must persist a null throughSeq while open');
      assert.ok(origin.seq > turnRef.startSeq && origin.seq < turnRef.throughSeq);
      assert.equal(origin.role, 'user');
      assert.equal(origin.source_ref, probe.sourceRef);

      // Normal completion happened above. No review, inspect, re-resolve or second tab is involved.
      const readGrant = captured.ports.authorize({
        purpose: 'read', exec: {agent, signal: new AbortController().signal},
      });
      const first = await captured.ports.recall(readGrant, {
        op: 'source', domain: 'personal', cardId: probe.cardId,
        revision: probe.detail.revision, sourceRef: probe.sourceRef,
      });
      assert.equal(first.items.length, 0);
      assert.equal(first.output.kind, 'original-turn');
      assert.equal(first.output.turn, turnRef.turn);
      assert.equal(first.output.throughSeq, turnRef.throughSeq);
      assert.equal(first.output.warning, WARNING);
      assert.ok(JSON.stringify(first).length <= 8000);
      assert.equal(LONE_SURROGATE.test(JSON.stringify(first.output)), false);
      assert.equal(first.nextCursor !== null, first.incomplete);

      let text = collectText(first);
      let cursor = first.nextCursor;
      let pages = 1;
      while (cursor !== null) {
        const next = await captured.ports.recall(readGrant, {
          op: 'source', domain: 'personal', cardId: probe.cardId,
          revision: probe.detail.revision, sourceRef: probe.sourceRef, cursor,
        });
        assert.ok(pages < 20, 'source pagination did not terminate');
        assert.ok(JSON.stringify(next).length <= 8000);
        assert.equal(LONE_SURROGATE.test(JSON.stringify(next.output)), false);
        assert.equal(next.output.throughSeq, turnRef.throughSeq);
        text += collectText(next);
        cursor = next.nextCursor;
        pages++;
      }
      assert.ok(pages > 1, 'the long assistant text must require continuation pages');
      assert.ok(text.includes(USER_TEXT), 'original user evidence must be returned');
      assert.ok(text.includes(LONG_REPLY), 'original assistant text must be returned across pages');

      const after = databaseView(dataDir);
      assert.deepEqual(after.origins, before.origins, 'a source read must not mutate origin rows');
      assert.deepEqual(after.counts, before.counts, 'a source read must not create attempts, receipts or cards');
      assert.equal(after.origins[0].through_seq, null);

      // An already-authorized different session in the same workspace can read the same original.
      const registry = ctx.get('workspaceRegistry', false);
      const originalList = registry.list;
      const secondSessionId = 'portal-source-second-session';
      registry.list = () => originalList().map(row => ({
        ...row, sessionIds: [...new Set([...row.sessionIds, secondSessionId])],
      }));
      const second = await ctx.agents.create({
        sessionId: secondSessionId,
        meta: {cwd: dir},
        agentOptions: {provider: 'portal-fixture', model: 'fixture-chat'},
      });
      try {
        const secondReadGrant = captured.ports.authorize({
          purpose: 'read', exec: {agent: second.agent, signal: new AbortController().signal},
        });
        assert.notEqual(secondReadGrant.sessionId, readGrant.sessionId);
        const found = await captured.ports.recall(secondReadGrant, {
          op: 'search', domain: 'personal', query: TITLE, limit: 5,
        });
        assert.ok(found.items.some(card => card.cardId === probe.cardId),
          'a later authorized session must find the completed foreground card');
        const secondPage = await captured.ports.recall(secondReadGrant, {
          op: 'source', domain: 'personal', cardId: probe.cardId,
          revision: probe.detail.revision, sourceRef: probe.sourceRef,
        });
        assert.equal(secondPage.output.kind, 'original-turn');
        assert.equal(secondPage.output.turn, turnRef.turn);
        assert.equal(secondPage.output.throughSeq, turnRef.throughSeq);
        assert.ok(collectText(secondPage).includes(USER_TEXT));

        // The real next-session tool path (not just ports.recall) resolves the same original.
        await second.agent.followup({
          id: 'source-completion-second-user-1',
          role: 'user',
          content: [{type: 'text', text: 'Read the authorized original source now.'}],
          source: {kind: 'user'},
        });
        await second.agent.whenIdle();
        assert.equal(probe.stage, 'second-finished');
        assert.match(probe.secondSourceToolText ?? '', /original-turn/u);
        assert.ok(probe.secondSourceToolText.includes(USER_TEXT),
          'the real memory_portal_source tool must return the original after completion');
        assert.doesNotMatch(probe.secondSourceToolText, /original_unavailable/u);
        assert.equal(databaseView(dataDir).origins[0].through_seq, null);
      } finally {
        if (typeof second.dispose === 'function') await second.dispose();
      }

      // A different workspace scope is authorized for its own workspace only.
      const otherPath = join(dir, '..', 'source-completion-other-workspace');
      mkdirSync(otherPath, {recursive: true});
      const otherWorkspaceId = 'portal-source-other-native';
      const otherRow = {id: 'portal-source-other-native', path: otherPath, title: 'Other', sessionIds: []};
      const listWithOther = registry.list;
      registry.list = () => [...listWithOther(), otherRow];
      const otherPeer = {principal: {kind: 'owner'}, signal: new AbortController().signal};
      const otherGrant = captured.ports.authorize({
        purpose: 'owner', peer: otherPeer, workspaceId: otherWorkspaceId,
      });
      const wrongWorkspace = await outcome(() => captured.ports.recall(otherGrant, {
        op: 'source', domain: 'personal', cardId: probe.cardId,
        revision: probe.detail.revision, sourceRef: probe.sourceRef,
      }));
      assert.equal(wrongWorkspace.ok, false);
      assert.equal(wrongWorkspace.code, 'original_unavailable');
      registry.list = listWithOther;

      // Grants captured during the open turn are stale after completion and cannot be reused.
      for (const staleGrant of [probe.openReadGrant, probe.openForegroundGrant]) {
        const stale = await outcome(() => captured.ports.recall(staleGrant, {
          op: 'source', domain: 'personal', cardId: probe.cardId,
          revision: probe.detail.revision, sourceRef: probe.sourceRef,
        }));
        assert.equal(stale.ok, false);
        assert.equal(stale.code, 'original_unavailable');
      }

      // An aborted caller signal never returns original text.
      const abortController = new AbortController();
      const abortGrant = captured.ports.authorize({
        purpose: 'read', exec: {agent, signal: abortController.signal},
      });
      abortController.abort(new Error('synthetic source read abort'));
      const aborted = await outcome(() => captured.ports.recall(abortGrant, {
        op: 'source', domain: 'personal', cardId: probe.cardId,
        revision: probe.detail.revision, sourceRef: probe.sourceRef,
      }));
      assert.equal(aborted.ok, false);
      assert.ok(['request_aborted', 'AbortError'].includes(aborted.code ?? aborted.name), JSON.stringify(aborted));

      // No review was started or invoked during this native flow.
      assert.equal(probe.requests, 4, 'two first-session requests and two second-session requests');
      const finalView = databaseView(dataDir);
      assert.equal(finalView.counts.tasks, 0);
      assert.deepEqual(finalView.origins, before.origins, 'all reads together must leave origin rows untouched');
      const modelEntries = wire.filter(entry => entry.kind === 'model');
      assert.ok(modelEntries.every(entry => !toolNames(entry).includes('submit_review')));
    });
  });

async function foregroundAdd(rig, quote, title) {
  const front = rig.ports.authorize({purpose: 'foreground', exec: rig.exec});
  const receipt = await rig.ports.commitLearning(front, {
    key: {
      kind: 'foreground', sessionId: rig.sessionId, startSeq: front.startSeq,
      rootCallId: 'root-source-completion-add', callId: 'call-source-completion-add',
    },
    report: {
      operations: [{
        action: 'add', shareScope: 'personal', kind: 'fact', title,
        content: `Content for ${title}.`, applicability: 'synthetic source completion',
        sourceType: 'user_assertion', evidence: [{kind: 'user', quote}],
      }],
      summary: `Add ${title}.`,
    },
  });
  assert.equal(receipt.items[0].local, 'committed');
  const cardId = receipt.items[0].cardId;
  const reader = rig.ports.authorize({purpose: 'read', exec: rig.exec});
  const detail = await rig.ports.recall(reader, {op: 'detail', domain: 'personal', cardId});
  const card = detail.items[0];
  assert.ok(card, 'committed card must be readable');
  const sourceRef = card.evidence.find(entry => entry.ref)?.ref;
  assert.ok(sourceRef, 'user evidence must carry an original reference');
  return {front, cardId, card, sourceRef};
}

function originRow(rig, sourceRef) {
  return rig.ledger.db.prepare('SELECT * FROM evidence_origins WHERE source_ref = ?').get(sourceRef);
}

function ledgerCounts(rig) {
  return Object.fromEntries(['cards', 'evidence', 'card_evidence', 'receipts', 'attempts', 'tasks']
    .map(table => [table, rig.ledger.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
}

test('rig resolution uses only matching completed history and keeps stale, disabled, changed, aborted, wrong-workspace and redacted sources closed', async t => {
  const rig = await makeRig(t);
  const added = await foregroundAdd(rig, 'turn 21', 'Source completion rig');
  const origin = originRow(rig, added.sourceRef);
  assert.equal(origin.through_seq, null);
  assert.equal(origin.session_id, 's1');
  assert.equal(origin.turn, 21);
  assert.equal(origin.start_seq, added.front.startSeq);

  const openRead = rig.ports.authorize({purpose: 'read', exec: rig.exec});
  const readSource = grant => rig.ports.recall(grant, {
    op: 'source', domain: 'personal', cardId: added.cardId,
    revision: added.card.revision, sourceRef: added.sourceRef,
  });
  await assert.rejects(readSource(openRead), {code: 'original_unavailable'});
  await assert.rejects(readSource(added.front), {code: 'original_unavailable'});

  // Normal completion only: no review, inspect or second resolveEvidence call re-observes it.
  rig.switchTurn(22);
  const turn21 = rig.turns.find(row => row.turn === 21);
  assert.ok(turn21);
  assert.equal(turn21.startSeq, added.front.startSeq);

  // Include a long surrogate-bearing assistant reply to exercise pagination on this path.
  const assistant21 = rig.events.find(event => event.type === 'assistant/message' && event.data?.turn === 21);
  assert.ok(assistant21);
  assistant21.data.message.content = [{type: 'text', text: LONG_REPLY}];

  const resolved = await rig.ports.history.readTurn(rig.workspaceId, 's1', {
    turn: 21, startSeq: added.front.startSeq,
  });
  assert.equal(resolved.fromSeq, turn21.startSeq);
  assert.equal(resolved.throughSeq, turn21.throughSeq);
  assert.equal(originRow(rig, added.sourceRef).through_seq, null, 'history resolution itself must not backfill');
  await assert.rejects(rig.ports.history.readTurn(rig.workspaceId, 's1', {turn: 21}), {code: 'history_invalid_options'});
  await assert.rejects(rig.ports.history.readTurn(rig.workspaceId, 's1', {
    turn: 21, startSeq: added.front.startSeq - 1,
  }), {code: 'history_turn_not_found'});
  await assert.rejects(rig.ports.history.readTurn(rig.workspaceId, 's1', {
    turn: 20, startSeq: added.front.startSeq,
  }), {code: 'history_turn_not_found'});

  const before = JSON.stringify(originRow(rig, added.sourceRef));
  const countsBefore = ledgerCounts(rig);

  // A fresh authorized read after completion succeeds and pages safely.
  const readAfter = rig.ports.authorize({purpose: 'read', exec: rig.exec});
  const first = await readSource(readAfter);
  assert.equal(first.output.kind, 'original-turn');
  assert.equal(first.output.turn, 21);
  assert.equal(first.output.throughSeq, turn21.throughSeq);
  assert.equal(first.output.warning, WARNING);
  assert.ok(JSON.stringify(first).length <= 8000);
  let text = collectText(first);
  let cursor = first.nextCursor;
  let pages = 1;
  while (cursor !== null) {
    const next = await rig.ports.recall(readAfter, {
      op: 'source', domain: 'personal', cardId: added.cardId,
      revision: added.card.revision, sourceRef: added.sourceRef, cursor,
    });
    assert.ok(pages < 20);
    assert.ok(JSON.stringify(next).length <= 8000);
    assert.equal(LONE_SURROGATE.test(JSON.stringify(next.output)), false);
    text += collectText(next);
    cursor = next.nextCursor;
    pages++;
  }
  assert.ok(pages > 1);
  assert.ok(text.includes('In turn 21, keep tests deterministic and offline.'));
  assert.ok(text.includes(LONG_REPLY));

  // Reading did not backfill the persisted boundary or add attempts/receipts.
  assert.equal(JSON.stringify(originRow(rig, added.sourceRef)), before);
  assert.equal(originRow(rig, added.sourceRef).through_seq, null);
  assert.deepEqual(ledgerCounts(rig), countsBefore);

  // Mirror the measured Web flow: a manual review consumes the completed turn,
  // reads the foreground write, adds nothing, and leaves the origin boundary null.
  rig.setAgentIdle(true);
  const selection = {
    workspaceId: rig.workspaceId, sessionId: rig.sessionId, trigger: 'manual', turns: [turn21], redo: false,
  };
  const reviewGrant = rig.ports.authorize({
    purpose: 'manual', peer: rig.peer, selection, confirmed: true, expectedRevision: '0',
  });
  const task = rig.ports.tasks.claim(reviewGrant, selection);
  const reviewedWrites = await rig.ports.listTurnWrites(reviewGrant, [turn21]);
  assert.ok(reviewedWrites.some(attempt => attempt.state === 'committed' && attempt.action === 'add'));
  const reviewReceipt = await rig.ports.commitLearning(reviewGrant, {
    key: {kind: 'review', taskId: task.taskId},
    report: {operations: [], summary: 'Review read the foreground write; nothing to add.'},
    settle: {
      task,
      stats: {
        modelCalls: 1, toolCalls: 1, inputTokens: 120, outputTokens: 60, elapsedMs: 250,
        reviewedWrites: 1, added: 0, observed: 0, feedbacks: 0, relations: 0,
      },
    },
  });
  assert.equal(reviewReceipt.items.length, 0);
  assert.equal(rig.ports.tasks.inspect(reviewGrant, {
    workspaceId: rig.workspaceId, sessionId: rig.sessionId,
  }).items.find(item => item.taskId === task.taskId)?.state, 'succeeded');
  assert.equal(originRow(rig, added.sourceRef).through_seq, null, 'review must not backfill the origin row');
  assert.equal(ledgerCounts(rig).cards, countsBefore.cards);

  // The next session's search finds the card, and the resolved original still reads.
  const readAfterReview = rig.ports.authorize({purpose: 'read', exec: rig.exec});
  const foundAfterReview = await rig.ports.recall(readAfterReview, {
    op: 'search', domain: 'personal', query: 'Source completion rig', limit: 5,
  });
  assert.ok(foundAfterReview.items.some(card => card.cardId === added.cardId));
  const reviewedSource = await readSource(readAfterReview);
  assert.equal(reviewedSource.output.kind, 'original-turn');
  assert.equal(reviewedSource.output.turn, 21);
  assert.equal(reviewedSource.output.throughSeq, turn21.throughSeq);
  assert.ok(collectText(reviewedSource).includes('In turn 21, keep tests deterministic and offline.'));

  // A stale grant from the previously open turn cannot be reused.
  await assert.rejects(readSource(openRead), {code: 'original_unavailable'});
  await assert.rejects(readSource(added.front), {code: 'original_unavailable'});

  // Original tool disabled is closed even for a freshly authorized grant.
  rig.config.originalTool = false;
  const disabledRead = rig.ports.authorize({purpose: 'read', exec: rig.exec});
  await assert.rejects(readSource(disabledRead), {code: 'original_unavailable'});
  rig.config.originalTool = true;
  const reEnabledRead = rig.ports.authorize({purpose: 'read', exec: rig.exec});
  assert.equal((await readSource(reEnabledRead)).output.throughSeq, turn21.throughSeq);

  // A different workspace scope cannot read this origin, even though its grant is genuine.
  const otherDir = mkdtempSync(join(tmpdir(), 'portal-source-other-'));
  t.after(() => rmSync(otherDir, {recursive: true, force: true}));
  const otherWorkspaceId = 'portal-source-other-rig';
  const rows = rig.ctx.workspaceRegistry.list();
  const otherRow = {id: 'portal-source-other-rig', path: otherDir, title: 'Other', sessionIds: ['other-session']};
  rows.push(otherRow);
  try {
    const otherGrant = rig.ports.authorize({
      purpose: 'owner', peer: rig.peer, workspaceId: otherWorkspaceId,
    });
    await assert.rejects(readSource(otherGrant), {code: 'original_unavailable'});
  } finally {
    const index = rows.indexOf(otherRow);
    if (index >= 0) rows.splice(index, 1);
  }

  // A changed witness text no longer matches the original digest.
  const user21 = rig.events.find(event => event.type === 'user/message' && event.seq === origin.seq);
  assert.ok(user21);
  user21.data.content = [{type: 'text', text: 'In turn 21, this original text was changed.'}];
  await assert.rejects(readSource(reEnabledRead), {code: 'original_unavailable'});

  // A genuinely completed turn that ended aborted is not a completed source.
  const abortedRig = await makeRig(t);
  const abortedAdd = await foregroundAdd(abortedRig, 'turn 21', 'Aborted turn source');
  abortedRig.switchTurn(22);
  const end21 = abortedRig.events.find(event => event.type === 'turn/end' && event.data?.turn === 21);
  assert.ok(end21);
  end21.data.reason = {kind: 'aborted'};
  const abortedRead = abortedRig.ports.authorize({purpose: 'read', exec: abortedRig.exec});
  await assert.rejects(abortedRig.ports.recall(abortedRead, {
    op: 'source', domain: 'personal', cardId: abortedAdd.cardId,
    revision: abortedAdd.card.revision, sourceRef: abortedAdd.sourceRef,
  }), {code: 'original_unavailable'});
  assert.equal(originRow(abortedRig, abortedAdd.sourceRef).through_seq, null);

  // Secret and omitted completed text stay excluded on the resolve-by-start path too.
  const redactedRig = await makeRig(t);
  const redactedAdd = await foregroundAdd(redactedRig, 'turn 21', 'Redacted turn source');
  redactedRig.switchTurn(22);
  const redactedAssistant = redactedRig.events.find(event => event.type === 'assistant/message' && event.data?.turn === 21);
  assert.ok(redactedAssistant);
  const redactedRead = redactedRig.ports.authorize({purpose: 'read', exec: redactedRig.exec});
  redactedAssistant.data.message.content = [{type: 'text', text: 'Bearer aaaaabbbbbcccccdddddd'}];
  await assert.rejects(redactedRig.ports.history.readTurn(redactedRig.workspaceId, 's1', {
    turn: 21, startSeq: redactedAdd.front.startSeq,
  }), {code: 'history_turn_secret'});
  await assert.rejects(redactedRig.ports.recall(redactedRead, {
    op: 'source', domain: 'personal', cardId: redactedAdd.cardId,
    revision: redactedAdd.card.revision, sourceRef: redactedAdd.sourceRef,
  }), {code: 'original_unavailable'});
  redactedAssistant.data.message.content = [{type: 'text', text: 'Visible prefix [redacted] tail'}];
  await assert.rejects(redactedRig.ports.history.readTurn(redactedRig.workspaceId, 's1', {
    turn: 21, startSeq: redactedAdd.front.startSeq,
  }), {code: 'history_turn_omitted'});
  await assert.rejects(redactedRig.ports.recall(redactedRead, {
    op: 'source', domain: 'personal', cardId: redactedAdd.cardId,
    revision: redactedAdd.card.revision, sourceRef: redactedAdd.sourceRef,
  }), {code: 'original_unavailable'});
});
