import assert from 'node:assert/strict';
import test from 'node:test';
import {MemoryError} from '../src/domain.mjs';
import {buildInput, fitTurnsToBudget} from '../src/review-agent/context.mjs';
import {readTrajectory} from '../src/review-agent/trajectory.mjs';
import {formatInitialMessage} from '../src/review-agent/prompt.mjs';
import {createInvestigator} from '../src/review-agent/investigation.mjs';
import {loopCase} from './support/loop-case.mjs';

test('empty, tool-only and referential final steps never backfill progress; explicit investigation keeps event identity', async t => {
  const f = await loopCase(t, {turns: [18, 19, 20], withInput: false});
  for (const turn of [18, 19, 20]) {
    const end = f.turns.find(row => row.turn === turn).throughSeq;
    const final = f.events[end - 1];
    const progress = structuredClone(final.data);
    progress.message.content = [{type: 'text', text: `PROGRESS_${turn}`}];
    Object.assign(f.events[end - 3], {type: 'assistant/message', surfaceOp: 'append', data: progress});
    Object.assign(f.events[end - 2], {type: 'step/start', data: {turn, step: 2}});
    final.data.step = 2;
    if (turn === 18) Object.assign(final, {type: 'step/end', data: {turn, step: 2}});
    if (turn === 19) final.data.message.content = [{type: 'tool-call', id: 'call', name: 'probe', arguments: '{}'}];
    if (turn === 20) final.data.message.content = [{type: 'text', text: 'See above.'}];
  }
  const input = await buildInput(f.ctx, f.ports, f.g, f.task);
  assert.deepEqual(input.turns.map(turn => turn.events.filter(e => e.role === 'assistant').map(e => e.text)), [[], [], ['See above.']]);
  const inv = createInvestigator(f.ctx, f.ports, f.g, f.task, input);
  const seq = input.turns[2].throughSeq - 3;
  await assert.rejects(inv.run('read_turn', {ref: `A${seq}`}, f.g.signal), {code: 'invalid_ref'});
  const context = await inv.run('read_context', {ref: 'S2', before: 1, after: 1}, f.g.signal);
  assert.equal(JSON.stringify(context).includes('PROGRESS_'), false);
  assert.ok(JSON.stringify(context).includes('See above.'));
  const page = await inv.run('read_turn', {ref: input.turns[2].turnRef}, f.g.signal);
  assert.deepEqual(page.items.filter(e => e.role === 'assistant'), [{ref: `A${seq}`, role: 'assistant', at: f.events[seq].time, text: 'PROGRESS_20'}]);
  assert.ok(page.nextCursor);
  const next = await inv.run('read_turn', {ref: 'S3', cursor: page.nextCursor}, f.g.signal);
  assert.deepEqual(next.items.map(e => e.text), ['See above.']);
});

test('read_turn pages only the issued assistant event beyond clipping, never hidden text or another ref', async t => {
  const f = await loopCase(t, {turns: [19, 20], withInput: false});
  const long = 'a'.repeat(3999) + '😀TAIL';
  for (const ev of f.events.filter(e => e.type === 'assistant/message' && [19, 20].includes(e.data.turn))) {
    ev.data.message.content = [{type: 'text', text: long, hidden: ev.data.turn === 19}];
  }
  const input = await buildInput(f.ctx, f.ports, f.g, f.task);
  const [hidden, visible] = input.turns.map(turn => turn.events.find(e => e.role === 'assistant'));
  assert.ok(!JSON.stringify(input).includes('TAIL'));
  const inv = createInvestigator(f.ctx, f.ports, f.g, f.task, input);
  const backgroundRef = input.background.at(-1).events.find(e => e.role === 'assistant').ref;
  await assert.rejects(inv.run('read_turn', {ref: backgroundRef}, f.g.signal), {code: 'invalid_ref'});
  const first = await inv.run('read_turn', {ref: visible.ref}, f.g.signal);
  assert.ok(first.nextCursor);
  assert.equal(first.items.length, 1);
  await assert.rejects(inv.run('read_turn', {ref: hidden.ref, cursor: first.nextCursor}, f.g.signal), {code: 'invalid_cursor'});
  const second = await inv.run('read_turn', {ref: visible.ref, cursor: first.nextCursor}, f.g.signal);
  assert.equal(first.items[0].text + second.items[0].text, long);
  assert.equal(second.items[0].ref, visible.ref);
  assert.equal(second.nextCursor, null);
  const masked = await inv.run('read_turn', {ref: hidden.ref}, f.g.signal);
  assert.equal(masked.items[0].text, '[omitted]');
  assert.equal(masked.nextCursor, null);
});

test('committed-even-if-tool-aborted and fake-result-is-not-a-receipt', async t => {
  const f = await loopCase(t);
  const c = await f.seedFront({cancelAfterCommit: true, extraFailedCall: true, fakeResult: true});
  const p = await buildInput(f.ctx, f.ports, f.g, f.task);
  const written = p.writes.filter(x => x.state === 'committed');
  assert.equal(written.length, 1);
  assert.equal(written[0].cards[0].content, c.content);
  assert.equal(written[0].cards[0].shareScope, 'shareable');
  assert.equal(p.writes.some(x => x.state === 'failed'), true);
  assert.ok(!JSON.stringify(p).includes('FAKE_WRITE_BODY'));
  assert.ok(p.cardRefs.some(r => r.cardId === c.cardId && r.ref === 'M1'));
  assert.equal(p.writtenCards.length, 1);
  assert.equal(p.writtenCards[0].cardRef, 'M1');
});

test('zero foreground records still produce bounded turns, background, and tools', async t => {
  const f = await loopCase(t);
  const p = await buildInput(f.ctx, f.ports, f.g, f.task);
  assert.deepEqual(p.writes, []);
  assert.deepEqual(p.writtenCards, []);
  assert.equal(p.turns.length, 1);
  assert.equal(p.turns[0].turn, 20);
  assert.ok(p.turns[0].events.some(e => e.role === 'user'));
  assert.ok(p.background.length > 0 && p.background.length <= 10);
  assert.ok(p.tools.some(item => item.toolName === 'run_checks' && item.ok === true));
  assert.ok(Array.isArray(p.omissions));
});

test('multiple foreground writes to the same card keep every attempt and expand body once', async t => {
  const f = await loopCase(t);
  const c = await f.seedFront({extraObserve: true, extraFeedback: false, unknownAttempt: true});
  const p = await buildInput(f.ctx, f.ports, f.g, f.task);
  const committed = p.writes.filter(x => x.state === 'committed');
  assert.equal(committed.length, 2);
  assert.ok(committed.some(x => x.action === 'add'));
  assert.ok(committed.some(x => x.action === 'observe'));
  assert.ok(p.writes.some(x => x.state === 'started'));
  assert.equal(p.writtenCards.length, 1);
  assert.equal(p.writtenCards[0].cardId, c.cardId);
  assert.equal(p.writtenCards[0].content, c.content);
  assert.equal(p.cardRefs.filter(r => r.cardId === c.cardId).length, 1);
});

test('budget trims candidates first, then oldest background, and never drops required writes', async t => {
  const f = await loopCase(t, {config: {review: {maxContextChars: 4200, lookbackTurns: 10}}});
  await f.seedMemoryCard({
    title: 'Candidate Alpha',
    content: 'Deterministic offline tests ' + 'alpha '.repeat(80),
  });
  await f.seedMemoryCard({
    title: 'Candidate Beta',
    content: 'Deterministic offline tests ' + 'beta '.repeat(80),
  });
  const c = await f.seedFront({
    user: 'Deterministic offline tests are required in this turn.',
    content: 'Write body kept intact. ' + 'k'.repeat(400),
  });
  const p = await buildInput(f.ctx, f.ports, f.g, f.task);
  assert.equal(p.writtenCards.length, 1);
  assert.equal(p.writtenCards[0].content, c.content);
  assert.equal(p.turns.length, 1);
  assert.equal(p.candidates.length, 0);
  assert.ok(p.background.length < 10, 'expected oldest background turns to be trimmed');
  assert.ok(p.omissions.some(o => o.kind === 'candidates_trimmed'));
  assert.ok(p.omissions.some(o => o.kind === 'background_trimmed'));
});

test('budget trims candidates before dropping any background turn when candidate drop suffices', async t => {
  const f = await loopCase(t);
  await f.seedMemoryCard({
    title: 'Candidate Gamma',
    content: 'Deterministic offline checks gamma ' + 'g'.repeat(120),
  });
  await f.seedMemoryCard({
    title: 'Candidate Delta',
    content: 'Deterministic offline checks delta ' + 'd'.repeat(120),
  });
  await f.seedFront({
    user: 'Deterministic offline checks gamma delta.',
    content: 'Compact committed card.',
  });
  // First measure full size with generous budget to pick an exact tight cutoff.
  const full = await buildInput(f.ctx, f.ports, f.g, f.task);
  assert.ok(full.candidates.length >= 1);
  assert.equal(full.background.length, 10);
  const fullSize = JSON.stringify({
    turns: full.turns,
    background: full.background,
    tools: full.tools,
    writtenCards: full.writtenCards,
    writes: full.writes.map(w => ({key: w.key, action: w.action, state: w.state, code: w.code, items: w.items})),
    candidates: full.candidates,
    omissions: full.omissions,
    cardRefs: full.cardRefs,
  }).length;
  f.config.review.maxContextChars = Math.max(1000, fullSize - 10);
  const trimmed = await buildInput(f.ctx, f.ports, f.g, f.task);
  assert.ok(trimmed.candidates.length < full.candidates.length);
  assert.equal(trimmed.background.length, 10);
  assert.ok(trimmed.omissions.some(o => o.kind === 'candidates_trimmed'));
  assert.ok(!trimmed.omissions.some(o => o.kind === 'background_trimmed'));
});

test('oversized mandatory committed card body throws too_large instead of summarizing', async t => {
  const f = await loopCase(t, {config: {review: {maxContextChars: 1200, lookbackTurns: 10}}});
  await f.seedFront({content: 'L'.repeat(1500)});
  await assert.rejects(
    () => buildInput(f.ctx, f.ports, f.g, f.task),
    {code: 'too_large'},
  );
});

test('blocked card is omitted without leaking cardId, title, or content', async t => {
  const f = await loopCase(t);
  const c = await f.seedFront({
    title: 'SECRET_BLOCKED_TITLE',
    content: 'SECRET_BLOCKED_CONTENT_XYZ',
  });
  f.ledger.setVisibility(c.cardId, {
    workspaceId: f.workspaceId,
    state: 'blocked',
    updatedBy: 'owner',
    reason: 'owner disabled',
  });
  const p = await buildInput(f.ctx, f.ports, f.g, f.task);
  const serialized = JSON.stringify(p);
  assert.ok(!serialized.includes(c.cardId));
  assert.ok(!serialized.includes('SECRET_BLOCKED_TITLE'));
  assert.ok(!serialized.includes('SECRET_BLOCKED_CONTENT_XYZ'));
  assert.equal(p.writtenCards.length, 0);
  assert.equal(p.cardRefs.length, 0);
});

test('legacy memory tool output is withheld for re-projection instead of echoing blocked card data', async t => {
  const f = await loopCase(t);
  const blocked = await f.seedMemoryCard({
    title: 'Legacy Blocked Title',
    content: 'LEGACY_BLOCKED_BODY_999',
  });
  f.ledger.setVisibility(blocked.cardId, {
    workspaceId: f.workspaceId,
    state: 'blocked',
    updatedBy: 'owner',
    reason: 'disabled',
  });
  await f.seedFront({
    skipCommit: true,
    extraTool: {
      name: 'memory_portal_search',
      arguments: {domain: 'personal', query: blocked.cardId},
      result: JSON.stringify({
        cardId: blocked.cardId,
        title: 'Legacy Blocked Title',
        content: 'LEGACY_TOOL_ECHO_999',
      }),
      ok: true,
    },
  });
  const p = await buildInput(f.ctx, f.ports, f.g, f.task);
  const serialized = JSON.stringify(p);
  assert.ok(!serialized.includes(blocked.cardId));
  assert.ok(!serialized.includes('Legacy Blocked Title'));
  assert.ok(!serialized.includes('LEGACY_TOOL_ECHO_999'));
  assert.ok(!JSON.stringify(p.turns[0]).includes('LEGACY_BLOCKED_BODY_999'));
  assert.ok(!JSON.stringify(p.tools).includes('LEGACY_BLOCKED_BODY_999'));
  const toolIdx = p.tools.find(item => item.toolName === 'memory_portal_search');
  assert.ok(toolIdx);
  assert.equal(toolIdx.omitted, true);
  assert.equal(toolIdx.reprojectRequired, true);
});

test('six large tool views fit once as index entries; background and recall contain no tool text', async () => {
  const task = {selection: {sessionId: 's', turns: [{turn: 2, startSeq: 10, throughSeq: 30}]}};
  const queries = [];
  const ports = {
    history: {readEvents: (_, range) => ({items: [
      {role: 'assistant', ref: `A${range.startSeq}`, text: 'visible'},
      ...Array.from({length: 6}, (_, i) => ({role: 'tool', toolName: 'read', ref: `T${range.startSeq+i}`, ok: true,
        text: 'RAW_MARKER'.padEnd(4000, '.'), omitted: true})),
    ]})},
    listTurnWrites: () => [], recall: (_, req) => { queries.push(req.query); return {items: []}; },
  };
  const input = await buildInput({}, ports, {assert(){}, bind(){}}, task);
  assert.equal(input.tools.length, 6);
  assert.equal(input.background.length, 1);
  assert.equal(input.background[0].events.length, 1);
  assert.ok(input.tools.every(t => t.omitted && t.turn === 2));
  assert.doesNotMatch(formatInitialMessage(input, task), /RAW_MARKER/);
  assert.deepEqual(queries, ['visible']);
});

test('failed tool exposes only status until read_tool_result resolves its index ref', async t => {
  const f = await loopCase(t);
  await f.seedFront({
    skipCommit: true,
    extraTool: {
      name: 'run_checks',
      arguments: {suite: 'unit'},
      result: 'AssertionError: expected 2 to equal 1',
      ok: false,
    },
  });
  const p = await buildInput(f.ctx, f.ports, f.g, f.task);
  assert.ok(!p.turns[0].events.some(e => e.role === 'tool'));
  const toolIdx = p.tools.find(item => item.toolName === 'run_checks');
  assert.ok(toolIdx);
  assert.equal(toolIdx.ok, false);
  assert.doesNotMatch(formatInitialMessage(p, f.task), /AssertionError|suite/);
  const inv = createInvestigator(f.ctx, f.ports, f.g, f.task, p);
  const page = await inv.run('read_tool_result', {ref: toolIdx.ref}, f.g.signal);
  assert.match(page.items[0].text, /AssertionError/);
  assert.match(page.items[0].text, /suite/);
});

test('team offline recall falls back to personal candidates without blocking', async t => {
  const f = await loopCase(t, {team: true});
  const local = await f.seedMemoryCard({
    title: 'Offline fallback rule',
    content: 'Keep local personal checks working when team is offline.',
    shareScope: 'personal',
  });
  f.remote.offline(true);
  await f.seedFront({
    skipCommit: true,
    user: 'Check local personal checks when team is offline.',
  });
  const p = await buildInput(f.ctx, f.ports, f.g, f.task);
  assert.ok(p.candidates.some(item => item.cardId === local.cardId));
  assert.ok(p.cardRefs.some(r => r.cardId === local.cardId && r.domain === 'personal'));
  assert.ok(p.omissions.some(o => o.kind === 'recall_incomplete' || o.kind === 'team_recall_unavailable'));
});

test('unavailable remote-only write card is reported as unverified omission without fabricating body', async t => {
  const f = await loopCase(t, {team: true});
  await f.seedFront({skipCommit: true});
  const remoteCardId = 'remote_peer_card_001';
  const wrappedPorts = {
    ...f.ports,
    async listTurnWrites(_g, turns) {
      return [{
        key: {kind: 'foreground', sessionId: f.sessionId, startSeq: turns[0].startSeq, rootCallId: 'r1', callId: 'c1'},
        action: 'observe',
        state: 'committed',
        items: [{
          operationId: 'op_remote_1',
          action: 'observe',
          cardId: remoteCardId,
          revision: 1,
          entityId: null,
          shareScope: 'shareable',
          local: 'committed',
          remote: 'pending',
        }],
        cards: [],
      }];
    },
  };
  f.remote.offline(true);
  const p = await buildInput(f.ctx, wrappedPorts, f.g, f.task);
  assert.equal(p.writtenCards.length, 0);
  assert.ok(p.omissions.some(o => o.kind === 'unverified_remote_write' && o.unverified === true));
  assert.ok(!JSON.stringify(p).includes('fabricated'));
});

test('readTrajectory paginates via readEvents, asserts read before each page, and accepts ctx+ports', async t => {
  const f = await loopCase(t);
  let readAsserts = 0;
  let pageCalls = 0;
  const origReadEvents = f.ports.history.readEvents;
  const countingGrant = Object.freeze({
    ...f.g,
    assert(mode) {
      if (mode === 'read') readAsserts += 1;
      return f.g.assert(mode);
    },
    bind: (...args) => f.g.bind(...args),
  });
  const countingPorts = {
    ...f.ports,
    history: {
      ...f.ports.history,
      async readEvents(g, range, opts) {
        pageCalls += 1;
        return origReadEvents(f.g, range, opts);
      },
    },
  };
  const turn = f.task.selection.turns[0];
  const fromPorts = await readTrajectory(countingPorts, countingGrant, turn, {limit: 1});
  assert.ok(pageCalls >= 3, `expected >=3 pages, got ${pageCalls}`);
  assert.ok(readAsserts >= pageCalls, 'expected g.assert("read") before every page');
  assert.ok(fromPorts.some(e => e.role === 'user'));
  assert.ok(fromPorts.some(e => e.role === 'tool'));
  assert.ok(fromPorts.some(e => e.role === 'assistant'));

  const fromCtx = await readTrajectory(f.ctx, f.g, turn, {ports: f.ports, limit: 2});
  assert.deepEqual(fromCtx, fromPorts);
});

test('fitTurnsToBudget selects complete turns within limits and rejects oversized first turn', async () => {
  const turns = [
    {turn: 1, startSeq: 0, throughSeq: 4, events: [{role: 'user', text: 'a'.repeat(400)}]},
    {turn: 2, startSeq: 5, throughSeq: 9, events: [{role: 'user', text: 'b'.repeat(400)}]},
    {turn: 3, startSeq: 10, throughSeq: 14, events: [{role: 'user', text: 'c'.repeat(400)}]},
  ];
  const res = fitTurnsToBudget(turns, {maxContextChars: 900, dialogTokens: 32768, batchTurns: 20});
  assert.deepEqual(res.turns.map(x => x.turn), [1]);
  assert.deepEqual(res.remaining.map(x => x.turn), [2, 3]);
  assert.throws(
    () => fitTurnsToBudget(turns, {maxContextChars: 100, dialogTokens: 32768}),
    {code: 'too_large'},
  );
});

test('remote-only write card discovered blocked during detail recall is stripped via re-projection without leaking cardId', async t => {
  const f = await loopCase(t, {team: true});
  const c = await f.seedFront({shareScope: 'shareable'});
  await f.remote.block(c.cardId);
  let listCalls = 0;
  let detailCalls = 0;
  const origRecall = f.ports.recall;
  const wrappedPorts = {
    ...f.ports,
    async listTurnWrites(g, turns) {
      listCalls += 1;
      if (listCalls === 1) {
        // Simulate status check missing the remote block on the first call,
        // returning a stale remote-only item before recall(op: 'detail') sees blocked.
        return [{
          key: c.callKey,
          action: 'observe',
          state: 'committed',
          items: [{
            operationId: 'op_remote_blocked',
            action: 'observe',
            cardId: c.cardId,
            revision: c.revision,
            entityId: null,
            shareScope: 'shareable',
            local: 'committed',
            remote: 'committed',
          }],
          cards: [],
        }];
      }
      return f.ports.listTurnWrites(g, turns);
    },
    async recall(g, q) {
      if (q.op === 'detail' && q.cardId === c.cardId) detailCalls += 1;
      return origRecall(g, q);
    },
  };
  const p = await buildInput(f.ctx, wrappedPorts, f.g, f.task);
  assert.equal(listCalls, 2);
  assert.equal(detailCalls, 1);
  assert.equal(p.writtenCards.length, 0);
  assert.equal(p.cardRefs.length, 0);
  assert.ok(p.omissions.some(o => o.kind === 'omitted_write_card'));
  assert.ok(!JSON.stringify(p).includes(c.cardId), 'blocked cardId leaked in ReviewInput');
});

test('remote-only write card with empty detail recall is filtered from writes, attemptMeta, and card relations even when listTurnWrites keeps returning it', async t => {
  const f = await loopCase(t, {team: true});
  const local = await f.seedFront({shareScope: 'personal'});
  const remoteCardId = 'remote_empty_detail_001';
  let listCalls = 0;
  let detailCalls = 0;
  const origListTurnWrites = f.ports.listTurnWrites;
  const origRecall = f.ports.recall;
  const wrappedPorts = {
    ...f.ports,
    async listTurnWrites(g, turns) {
      listCalls += 1;
      const base = await origListTurnWrites(g, turns);
      const localAttempt = base.find(a => (a.cards ?? []).some(c => c.cardId === local.cardId));
      const baseCard = localAttempt.cards.find(c => c.cardId === local.cardId);
      return [
        {
          ...localAttempt,
          cards: [{
            ...baseCard,
            relations: [
              ...(baseCard.relations ?? []),
              {
                relationId: 'rel_to_omitted',
                fromId: local.cardId,
                toId: remoteCardId,
                description: 'references unavailable remote card',
                actorId: 'actor_1',
                recordedAt: 1,
              },
            ],
          }],
        },
        {
          key: {kind: 'foreground', sessionId: f.sessionId, startSeq: turns[0].startSeq, rootCallId: 'r_empty', callId: 'c_empty'},
          action: 'observe',
          state: 'committed',
          items: [{
            operationId: 'op_remote_empty',
            action: 'observe',
            cardId: remoteCardId,
            revision: 1,
            entityId: null,
            shareScope: 'shareable',
            local: 'committed',
            remote: 'committed',
          }],
          cards: listCalls === 1 ? [] : [{
            cardId: remoteCardId,
            revision: 1,
            shareScope: 'shareable',
            kind: 'fact',
            title: 'OMITTED_REMOTE_TITLE',
            content: 'OMITTED_REMOTE_CONTENT',
            applicability: 'never',
            evidence: [],
            feedbacks: [],
            relations: [],
          }],
        },
      ];
    },
    async recall(g, q) {
      if (q.op === 'detail' && q.cardId === remoteCardId) {
        detailCalls += 1;
        return {items: [], nextCursor: null, incomplete: false};
      }
      return origRecall(g, q);
    },
  };
  const p = await buildInput(f.ctx, wrappedPorts, f.g, f.task);
  assert.equal(listCalls, 2);
  assert.equal(detailCalls, 1);
  assert.equal(p.writtenCards.length, 1);
  assert.equal(p.writtenCards[0].cardId, local.cardId);
  assert.deepEqual(p.writtenCards[0].relations, []);
  assert.ok(!JSON.stringify(p.writes).includes(remoteCardId), 'omitted cardId leaked in p.writes');
  assert.ok(!JSON.stringify(p.attemptMeta).includes(remoteCardId), 'omitted cardId leaked in p.attemptMeta');
  assert.ok(!JSON.stringify(p.writtenCards).includes(remoteCardId), 'omitted cardId leaked in p.writtenCards');
  assert.ok(!JSON.stringify(p.cardRefs).includes(remoteCardId), 'omitted cardId leaked in p.cardRefs');
  assert.ok(!JSON.stringify(p.omissions).includes(remoteCardId), 'omitted cardId leaked in p.omissions');
  assert.ok(p.omissions.some(o => o.kind === 'omitted_write_card'));
  assert.ok(!JSON.stringify(p).includes(remoteCardId), 'omitted cardId leaked in ReviewInput');
});

test('attemptMeta.cardRefs includes deduplicated M<n> refs for remote-only written cards', async t => {
  const f = await loopCase(t, {team: true});
  const c = await f.seedFront({shareScope: 'shareable'});
  const wrappedPorts = {
    ...f.ports,
    async listTurnWrites() {
      return [{
        key: c.callKey,
        action: 'observe',
        state: 'committed',
        items: [
          {
            operationId: 'op_remote_ref_1',
            action: 'observe',
            cardId: c.cardId,
            revision: c.revision,
            entityId: null,
            shareScope: 'shareable',
            local: 'committed',
            remote: 'committed',
          },
          {
            operationId: 'op_remote_ref_2',
            action: 'feedback',
            cardId: c.cardId,
            revision: c.revision,
            entityId: null,
            shareScope: 'shareable',
            local: 'committed',
            remote: 'committed',
          },
        ],
        cards: [],
      }];
    },
  };
  const p = await buildInput(f.ctx, wrappedPorts, f.g, f.task);
  assert.equal(p.writtenCards.length, 1);
  assert.equal(p.writtenCards[0].cardRef, 'M1');
  assert.deepEqual(p.attemptMeta[0].cardRefs, ['M1']);
});

test('personal recall fallback rethrows unauthorized and forbidden instead of swallowing them', async t => {
  for (const code of ['forbidden', 'unauthorized']) {
    const f = await loopCase(t);
    const wrappedPorts = {
      ...f.ports,
      async recall(_g, q) {
        if (q.op === 'search' && q.domain === 'both') throw new MemoryError('remote_unavailable');
        if (q.op === 'search' && q.domain === 'personal') throw new MemoryError(code);
        return {items: [], nextCursor: null, incomplete: false};
      },
    };
    await assert.rejects(
      () => buildInput(f.ctx, wrappedPorts, f.g, f.task),
      {code},
    );
  }
});
