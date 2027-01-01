import assert from 'node:assert/strict';
import test from 'node:test';
import {buildInput} from '../src/review-agent/context.mjs';
import {createInvestigator} from '../src/review-agent/investigation.mjs';
import {loopCase} from './support/loop-case.mjs';

const ALL_TEN_TOOLS = [
  'search_memory',
  'read_memory',
  'read_evidence',
  'read_source',
  'read_turn',
  'read_context',
  'search_session',
  'read_tool_result',
  'search_history',
  'list_memory_writes',
];

function makeReviewKey(task) {
  return {
    kind: 'review',
    taskId: task.taskId,
  };
}

function makeSettle(task, stats) {
  return {
    taskId: task.taskId,
    fence: task.fence,
    stats,
  };
}

async function seedCompletedCard(f, turnNumber, {title, content, shareScope = 'personal', kind = 'fact'} = {}) {
  await f.selectTurns([turnNumber]);
  const inv = createInvestigator(f.ctx, f.ports, f.g, f.task, await buildInput(f.ctx, f.ports, f.g, f.task));
  const turnPage = await inv.run('read_turn', {ref: 'S1'}, f.g.signal);
  const userEv = turnPage.items.find(e => e.role === 'user');
  assert.ok(userEv);
  const receipt = await f.ports.commitLearning(f.g, {
    key: makeReviewKey(f.task),
    settle: makeSettle(f.task, f.stats),
    report: {
      operations: [{
        action: 'add',
        shareScope,
        kind,
        title,
        content,
        applicability: 'When running tests in this workspace.',
        sourceType: 'user_assertion',
        evidence: [userEv.ref],
      }],
      summary: `Seed completed-turn card from turn ${turnNumber}`,
    },
  });
  return {
    cardId: receipt.items[0].cardId,
    revision: receipt.items[0].revision,
    title,
    content,
    shareScope,
    turn: turnNumber,
    userText: userEv.text,
  };
}

test('foreign-session-and-revoked-page', async t => {
  const f = await loopCase(t, {sameTitle: true});
  const i = createInvestigator(f.ctx, f.ports, f.g, f.task, f.input);
  const p = await i.run('search_history', {query: '配置', limit: 1}, f.g.signal);
  assert.ok(p.nextCursor);
  assert.ok(!JSON.stringify(p).includes('OTHER_WORKSPACE'));
  f.revoke();
  await assert.rejects(i.run('search_history', {query: '配置', cursor: p.nextCursor}, f.g.signal), {code: 'scope_changed'});
});

test('all 10 read-only tools work when enabled and usedCards matches checkVisible format', async t => {
  const f = await loopCase(t, {sameTitle: true});
  const seeded = await seedCompletedCard(f, 19, {
    title: 'Timeout configuration rule',
    content: 'Keep timeout=30 deterministic across offline tests.',
    shareScope: 'personal',
  });
  const front = await f.seedFront({
    user: 'Review the timeout=30 configuration and deterministic offline checks.',
    title: 'Written timeout card',
    content: 'Use timeout=30 in unit tests.',
    shareScope: 'personal',
  });
  const input = await buildInput(f.ctx, f.ports, f.g, f.task);
  const inv = createInvestigator(f.ctx, f.ports, f.g, f.task, input);

  // Schemas expose all 10 read-only tools.
  const names = inv.schemas.map(s => s.name).sort();
  assert.deepEqual(names, [...ALL_TEN_TOOLS].sort());

  // 1. search_memory
  const memSearch = await inv.run('search_memory', {query: 'timeout', domain: 'personal', limit: 5}, f.g.signal);
  const foundSeeded = memSearch.items.find(c => c.cardId === seeded.cardId);
  assert.ok(foundSeeded, 'expected seeded card from search_memory');
  assert.match(foundSeeded.cardRef, /^M\d+$/u);

  // 2. read_memory
  const memDetail = await inv.run('read_memory', {ref: foundSeeded.cardRef}, f.g.signal);
  assert.equal(memDetail.items.length, 1);
  assert.equal(memDetail.items[0].cardId, seeded.cardId);
  assert.equal(memDetail.items[0].content, seeded.content);

  // 3. read_evidence
  const evPage = await inv.run('read_evidence', {ref: foundSeeded.cardRef}, f.g.signal);
  assert.equal(evPage.items.length, 1);
  assert.ok(evPage.items[0].evidence.length >= 1);
  const srcHandle = evPage.items[0].evidence[0].sourceRef;
  assert.match(srcHandle, /^SRC\d+$/u);

  // 4. read_source (reads real completed-turn origin through readOriginTurn)
  const srcPage = await inv.run('read_source', {ref: srcHandle}, f.g.signal);
  assert.ok(srcPage.output);
  assert.equal(srcPage.output.kind, 'original-turn');
  assert.equal(srcPage.output.turn, 19);
  assert.ok(JSON.stringify(srcPage.output).includes(seeded.userText));

  // 5. read_turn (current session)
  const turnPage = await inv.run('read_turn', {ref: 'S1'}, f.g.signal);
  assert.ok(turnPage.items.some(e => e.role === 'user' && e.text.includes('timeout=30')));
  const toolEv = turnPage.items.find(e => e.role === 'tool');
  assert.ok(toolEv);

  // 6. read_context (stays within current session, excludes open turn)
  const ctxPage = await inv.run('read_context', {ref: 'S1', before: 1, after: 1}, f.g.signal);
  assert.ok(ctxPage.items.length >= 2);
  const maxTurn = Math.max(...ctxPage.items.map(item => item.turn));
  assert.ok(maxTurn < 200, 'read_context must not include open turn');
  assert.ok(ctxPage.items.some(item => item.turn === front.turn));
  await assert.rejects(() => inv.run('read_context', {ref: 'S1', before: 11}, f.g.signal), {code: 'invalid_limit'});
  await assert.rejects(() => inv.run('read_context', {ref: 'S1', after: -1}, f.g.signal), {code: 'invalid_limit'});
  await assert.rejects(() => inv.run('read_context', {ref: 'S1', before: 1.5}, f.g.signal), {code: 'invalid_limit'});

  // 7. search_session
  const sessSearch = await inv.run('search_session', {query: 'timeout=30', limit: 2}, f.g.signal);
  assert.ok(sessSearch.items.length >= 1);
  assert.match(sessSearch.items[0].turnRef, /^S\d+$/u);
  assert.ok(!JSON.stringify(sessSearch).includes('HIST_CROSS_REF_SENTINEL'));

  // 8. read_tool_result (normal tool)
  const toolPage = await inv.run('read_tool_result', {ref: toolEv.ref}, f.g.signal);
  assert.equal(toolPage.items.length, 1);
  assert.equal(toolPage.items[0].ref, toolEv.ref);
  assert.ok(toolPage.items[0].text.includes('checks passed'));

  // 9. search_history (same-workspace only, excludes current session and OTHER_WORKSPACE)
  const hist1 = await inv.run('search_history', {query: '配置', limit: 1}, f.g.signal);
  assert.equal(hist1.items.length, 1);
  assert.match(hist1.items[0].turnRef, /^H\d+$/u);
  assert.ok(hist1.nextCursor);
  assert.ok(!JSON.stringify(hist1).includes('OTHER_WORKSPACE'));
  assert.ok(!JSON.stringify(hist1).includes(f.sessionId));
  const hist2 = await inv.run('search_history', {query: '配置', limit: 5, cursor: hist1.nextCursor}, f.g.signal);
  assert.ok(hist2.items.length >= 1);
  assert.ok(!JSON.stringify(hist2).includes('OTHER_WORKSPACE'));
  const allHistRefs = new Set([...hist1.items, ...hist2.items].map(x => `${x.turnRef}:${x.eventRef}`));
  assert.equal(allHistRefs.size, hist1.items.length + hist2.items.length, 'no duplicate matches across pages');

  // Cross-session read_turn and read_context mask legacy memory tool output and stay in s-hist-1
  let sawMaskedHistTool = false;
  for (const hit of [...hist1.items, ...hist2.items]) {
    const hTurn = await inv.run('read_turn', {ref: hit.turnRef}, f.g.signal);
    const serialized = JSON.stringify(hTurn);
    assert.ok(!serialized.includes('LEGACY_HIST_ECHO_SECRET'));
    assert.ok(!serialized.includes('legacy_hist_card_hidden'));
    if (hTurn.items.some(ev => ev.toolName === 'memory_portal_search' && ev.omitted === true && ev.reprojectRequired === true)) {
      sawMaskedHistTool = true;
    }
  }
  assert.equal(sawMaskedHistTool, true, 'expected legacy memory tool in historical turn to be masked');
  const hCtx = await inv.run('read_context', {ref: hist1.items[0].turnRef, before: 2, after: 2}, f.g.signal);
  assert.ok(!JSON.stringify(hCtx).includes('OTHER_WORKSPACE'));
  assert.ok(!JSON.stringify(hCtx).includes('LEGACY_HIST_ECHO_SECRET'));
  assert.ok(!JSON.stringify(hCtx).includes('CONFIG_HIST_2_VALUE'), 'read_context must not cross into another historical session');

  // 10. list_memory_writes
  const writesAll = await inv.run('list_memory_writes', {}, f.g.signal);
  assert.ok(writesAll.items.some(a => a.cards.some(c => c.cardId === front.cardId && /^M\d+$/u.test(c.cardRef))));
  const writesScoped = await inv.run('list_memory_writes', {ref: 'S1'}, f.g.signal);
  assert.equal(writesScoped.items.length, writesAll.items.length);
  await assert.rejects(() => inv.run('list_memory_writes', {ref: hist1.items[0].turnRef}, f.g.signal), {code: 'forbidden'});

  // usedCards() contains both initial and investigated cards, accepted directly by checkVisible.
  const used = inv.usedCards();
  assert.ok(used.some(r => r.cardId === front.cardId && r.domain === 'personal'));
  assert.ok(used.some(r => r.cardId === seeded.cardId && r.domain === 'personal'));
  for (const ref of used) {
    assert.deepEqual(Object.keys(ref).sort(), ['cardId', 'domain']);
  }
  await f.ports.checkVisible(f.g, used);
});

test('disallowed external tool names are rejected', async t => {
  const f = await loopCase(t);
  const inv = createInvestigator(f.ctx, f.ports, f.g, f.task, f.input);
  for (const bad of ['bash', 'write_file', 'memory_portal_write', 'shell', 'fetch']) {
    await assert.rejects(
      () => inv.run(bad, {}, f.g.signal),
      {code: 'invalid_operation'},
    );
  }
});

test('historyEnabled=false removes search_history and rejects calls while current session remains readable', async t => {
  const f = await loopCase(t, {sameTitle: true, config: {historyEnabled: false}});
  const inv = createInvestigator(f.ctx, f.ports, f.g, f.task, f.input);
  assert.ok(!inv.schemas.some(s => s.name === 'search_history'));
  assert.ok(inv.schemas.some(s => s.name === 'read_turn'));
  assert.ok(inv.schemas.some(s => s.name === 'search_session'));
  await assert.rejects(
    () => inv.run('search_history', {query: '配置', limit: 1}, f.g.signal),
    {code: 'forbidden'},
  );
  const turnPage = await inv.run('read_turn', {ref: 'S1'}, f.g.signal);
  assert.ok(turnPage.items.length > 0);
  const sessPage = await inv.run('search_session', {query: 'deterministic', limit: 2}, f.g.signal);
  assert.ok(sessPage.items.length >= 1);
});

test('originalTool=false removes read_source and rejects calls', async t => {
  const f = await loopCase(t, {config: {originalTool: false}});
  const seeded = await f.seedMemoryCard({title: 'Source gated card', content: 'Original text stays gated.'});
  const input = await buildInput(f.ctx, f.ports, f.g, f.task);
  const inv = createInvestigator(f.ctx, f.ports, f.g, f.task, input);
  assert.ok(!inv.schemas.some(s => s.name === 'read_source'));
  const mem = await inv.run('search_memory', {query: 'Source gated', domain: 'personal'}, f.g.signal);
  assert.equal(mem.items[0].cardId, seeded.cardId);
  const ev = await inv.run('read_evidence', {ref: mem.items[0].cardRef}, f.g.signal);
  assert.equal(ev.items[0].evidence[0].sourceRef, null);
  await assert.rejects(
    () => inv.run('read_source', {ref: 'SRC1'}, f.g.signal),
    {code: 'original_unavailable'},
  );
});

test('blocked card invalidates read_memory, read_evidence, read_source, list_memory_writes, and legacy read_tool_result without leaking', async t => {
  const f = await loopCase(t);
  const secretTitle = 'TOP_SECRET_BLOCKED_TITLE_A2';
  const secretContent = 'TOP_SECRET_BLOCKED_CONTENT_A2';
  const written = await f.seedFront({
    title: secretTitle,
    content: secretContent,
    shareScope: 'personal',
    user: 'Remember TOP_SECRET_USER_CUE and keep offline checks deterministic.',
    extraTool: {
      name: 'memory_portal_search',
      arguments: {domain: 'personal', query: 'secret'},
      result: '',
      ok: true,
    },
  });
  // Patch the legacy tool result in the raw event log to echo the real cardId and secret body.
  const toolEvent = f.events.find(ev =>
    ev.type === 'tool/result' &&
    ev.seq >= written.turns[0].startSeq &&
    ev.seq <= written.turns[0].throughSeq,
  );
  assert.ok(toolEvent);
  toolEvent.data.message.content = [{
    type: 'text',
    text: JSON.stringify({
      cardId: written.cardId,
      title: secretTitle,
      content: 'LEGACY_PORTAL_LEAK_A2',
    }),
  }];

  const input = await buildInput(f.ctx, f.ports, f.g, f.task);
  const inv = createInvestigator(f.ctx, f.ports, f.g, f.task, input);
  const cardRef = input.cardRefs.find(r => r.cardId === written.cardId)?.ref;
  assert.ok(cardRef);
  const evBefore = await inv.run('read_evidence', {ref: cardRef}, f.g.signal);
  const srcRef = evBefore.items[0].evidence[0].sourceRef;
  assert.ok(srcRef);
  const legacyTool = input.tools.find(item => item.toolName === 'memory_portal_search');
  assert.ok(legacyTool);

  // Confirm checkVisible passes before blocking.
  await f.ports.checkVisible(f.g, inv.usedCards());

  // Block the card now.
  f.ledger.setVisibility(written.cardId, {
    workspaceId: f.workspaceId,
    state: 'blocked',
    updatedBy: 'owner',
    reason: 'owner disabled',
  });

  await assert.rejects(() => f.ports.checkVisible(f.g, inv.usedCards()), {code: 'blocked'});
  await assert.rejects(() => inv.run('read_memory', {ref: cardRef}, f.g.signal), {code: 'blocked'});
  await assert.rejects(() => inv.run('read_evidence', {ref: cardRef}, f.g.signal), {code: 'blocked'});
  await assert.rejects(() => inv.run('read_source', {ref: srcRef}, f.g.signal), {code: 'blocked'});

  const writesAfter = await inv.run('list_memory_writes', {}, f.g.signal);
  const writesText = JSON.stringify(writesAfter);
  assert.ok(!writesText.includes(written.cardId));
  assert.ok(!writesText.includes(secretTitle));
  assert.ok(!writesText.includes(secretContent));

  const legacyAfter = await inv.run('read_tool_result', {ref: legacyTool.ref}, f.g.signal);
  const legacyText = JSON.stringify(legacyAfter);
  assert.ok(!legacyText.includes(written.cardId));
  assert.ok(!legacyText.includes(secretTitle));
  assert.ok(!legacyText.includes(secretContent));
  assert.ok(!legacyText.includes('LEGACY_PORTAL_LEAK_A2'));
  assert.equal(legacyAfter.items[0].omitted, true);
  assert.equal(legacyAfter.items[0].unverified, true);
});

test('legacy memory tool result re-projects a currently visible card instead of echoing raw output', async t => {
  const f = await loopCase(t);
  const liveCard = await f.seedMemoryCard({
    title: 'Fresh Live Title',
    content: 'Fresh live card body from ledger.',
    shareScope: 'personal',
  });
  await f.seedFront({
    skipCommit: true,
    extraTool: {
      name: 'memory_portal_detail',
      arguments: {cardId: liveCard.cardId},
      result: JSON.stringify({
        cardId: liveCard.cardId,
        title: 'STALE_RAW_TITLE',
        content: 'STALE_RAW_CONTENT',
      }),
      ok: true,
    },
  });
  const input = await buildInput(f.ctx, f.ports, f.g, f.task);
  const inv = createInvestigator(f.ctx, f.ports, f.g, f.task, input);
  const legacyTool = input.tools.find(item => item.toolName === 'memory_portal_detail');
  assert.ok(legacyTool);
  const res = await inv.run('read_tool_result', {ref: legacyTool.ref}, f.g.signal);
  const serialized = JSON.stringify(res);
  assert.ok(!serialized.includes('STALE_RAW_TITLE'));
  assert.ok(!serialized.includes('STALE_RAW_CONTENT'));
  assert.ok(serialized.includes('Fresh live card body from ledger.'));
  assert.ok(inv.usedCards().some(c => c.cardId === liveCard.cardId && c.domain === 'personal'));
});

test('cross-session history event cannot anchor add alone but works as corroboration with a task event', async t => {
  const f = await loopCase(t, {sameTitle: true});
  const inv = createInvestigator(f.ctx, f.ports, f.g, f.task, f.input);

  // Locate the cross-session turn containing HIST_CROSS_REF_SENTINEL.
  const hist = await inv.run('search_history', {query: 'HIST_CROSS_REF_SENTINEL', limit: 5}, f.g.signal);
  assert.equal(hist.items.length, 1);
  const histTurn = await inv.run('read_turn', {ref: hist.items[0].turnRef}, f.g.signal);
  const histAssistantEv = histTurn.items.find(e => e.role === 'assistant' && e.text.includes('HIST_CROSS_REF_SENTINEL'));
  assert.ok(histAssistantEv);

  // Load current task turn events so its user event ref is bound.
  const taskTurn = await inv.run('read_turn', {ref: 'S1'}, f.g.signal);
  const taskUserEv = taskTurn.items.find(e => e.role === 'user');
  assert.ok(taskUserEv);

  // Solo cross-session event MUST be rejected with invalid_source.
  await assert.rejects(
    () => f.ports.commitLearning(f.g, {
      key: makeReviewKey(f.task),
      settle: makeSettle(f.task, f.stats),
      report: {
        operations: [{
          action: 'add',
          shareScope: 'personal',
          kind: 'fact',
          title: 'Cross session alone',
          content: 'Attempted distillation using only another session.',
          applicability: 'Never allowed.',
          sourceType: 'agent_observation',
          evidence: [histAssistantEv.ref],
        }],
        summary: 'Should fail without task anchor',
      },
    }),
    {code: 'invalid_source'},
  );

  // Combined with current task user event as anchor, commit succeeds!
  const receipt = await f.ports.commitLearning(f.g, {
    key: makeReviewKey(f.task),
    settle: makeSettle(f.task, f.stats),
    report: {
      operations: [{
        action: 'add',
        shareScope: 'personal',
        kind: 'fact',
        title: 'Corroborated timeout rule',
        content: 'Current task confirmed timeout=30 referenced in prior history.',
        applicability: 'When verifying default timeout.',
        sourceType: 'user_assertion',
        evidence: [taskUserEv.ref, histAssistantEv.ref],
      }],
      summary: 'Anchored in task turn with historical corroboration',
    },
  });
  assert.equal(receipt.items.length, 1);
  assert.ok(receipt.items[0].cardId);
});

test('forged refs, cross-task refs, tampered cursors, and aborted signals are rejected', async t => {
  const f = await loopCase(t, {sameTitle: true});
  const inv1 = createInvestigator(f.ctx, f.ports, f.g, f.task, f.input);

  // Forged / unissued refs
  for (const [tool, ref] of [
    ['read_memory', 'M999'],
    ['read_evidence', 'M999'],
    ['read_source', 'SRC999'],
    ['read_turn', 'S999'],
    ['read_turn', 'H999'],
    ['read_context', 'S999'],
    ['read_tool_result', 'T99999'],
    ['list_memory_writes', 'S999'],
  ]) {
    await assert.rejects(() => inv1.run(tool, {ref}, f.g.signal), {code: 'invalid_ref'});
  }

  // Tampered & cross-investigator search_history / search_session cursors
  const hPage = await inv1.run('search_history', {query: '配置', limit: 1}, f.g.signal);
  assert.ok(hPage.nextCursor);
  await assert.rejects(
    () => inv1.run('search_history', {query: '配置', cursor: hPage.nextCursor.slice(0, -2) + 'xx'}, f.g.signal),
    {code: 'invalid_cursor'},
  );
  await assert.rejects(
    () => inv1.run('search_history', {query: '不同查询', cursor: hPage.nextCursor}, f.g.signal),
    {code: 'invalid_cursor'},
  );
  const inv2 = createInvestigator(f.ctx, f.ports, f.g, f.task, f.input);
  await assert.rejects(
    () => inv2.run('search_history', {query: '配置', cursor: hPage.nextCursor}, f.g.signal),
    {code: 'invalid_cursor'},
  );

  // Arbitrary sessionId / path arguments on search_history must be rejected.
  await assert.rejects(
    () => inv1.run('search_history', {query: '配置', sessionId: f.foreignSessionId}, f.g.signal),
    {code: 'invalid_shape'},
  );
  await assert.rejects(
    () => inv1.run('search_history', {query: '配置', path: f.otherWorkspacePath}, f.g.signal),
    {code: 'invalid_shape'},
  );

  // Aborted signal
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => inv1.run('search_session', {query: 'deterministic'}, ac.signal),
    {code: 'request_aborted'},
  );
});

test('read_tool_result paginates long normal tool output within bounded page size', async t => {
  const f = await loopCase(t);
  const longText = 'chunk-'.repeat(1200);
  const origReadEvents = f.ports.history.readEvents;
  const wrappedPorts = {
    ...f.ports,
    history: {
      ...f.ports.history,
      async readEvents(g, range, opts) {
        const page = await origReadEvents(g, range, opts);
        return {
          ...page,
          items: page.items.map(ev => ev.role === 'tool' ? {...ev, text: longText} : ev),
        };
      },
    },
  };
  const inv = createInvestigator(f.ctx, wrappedPorts, f.g, f.task, f.input);
  const turnPage = await inv.run('read_turn', {ref: 'S1'}, f.g.signal);
  const toolEv = turnPage.items.find(e => e.role === 'tool');
  assert.ok(toolEv);

  const p1 = await inv.run('read_tool_result', {ref: toolEv.ref}, f.g.signal);
  assert.ok(p1.nextCursor);
  assert.equal(p1.incomplete, true);
  assert.ok(p1.items[0].text.length <= 4000);

  const p2 = await inv.run('read_tool_result', {ref: toolEv.ref, cursor: p1.nextCursor}, f.g.signal);
  assert.equal(p2.nextCursor, null);
  assert.equal(p2.incomplete, false);
  assert.equal(p1.items[0].text + p2.items[0].text, longText);
});

test('search_session skips legacy memory tool output so blocked card text cannot be probed', async t => {
  const f = await loopCase(t);
  await f.seedFront({
    skipCommit: true,
    extraTool: {
      name: 'memory_portal_search',
      arguments: {query: 'PROBE_TOKEN_SECRET'},
      result: JSON.stringify({cardId: 'blocked_x', content: 'PROBE_TOKEN_SECRET'}),
      ok: true,
    },
  });
  const input = await buildInput(f.ctx, f.ports, f.g, f.task);
  const inv = createInvestigator(f.ctx, f.ports, f.g, f.task, input);
  const res = await inv.run('search_session', {query: 'PROBE_TOKEN_SECRET', limit: 5}, f.g.signal);
  assert.equal(res.items.length, 0);
  assert.equal(res.nextCursor, null);
});

test('read_context returns only anchor turn when anchor is absent from eligible and before=0, after=0', async t => {
  const f = await loopCase(t);
  const anchorTurn = f.task.selection.turns[0];
  const origInspect = f.ports.history.inspect;
  const wrappedPorts = {
    ...f.ports,
    history: {
      ...f.ports.history,
      async inspect(workspaceId, sessionId, opts) {
        const info = await origInspect(workspaceId, sessionId, opts);
        return {
          ...info,
          eligible: info.eligible.filter(item => item.turn !== anchorTurn.turn),
        };
      },
    },
  };
  const inv = createInvestigator(f.ctx, wrappedPorts, f.g, f.task, f.input);
  const res = await inv.run('read_context', {ref: 'S1', before: 0, after: 0}, f.g.signal);
  assert.deepEqual(res.items.map(item => item.turn), [anchorTurn.turn]);
  assert.equal(res.nextCursor, null);
  assert.equal(res.incomplete, false);
});
