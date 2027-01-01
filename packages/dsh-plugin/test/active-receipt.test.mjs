import test from 'node:test';
import assert from 'node:assert/strict';
import {runInstalled} from './support/installed.mjs';

if (process.env.MP_ACTIVE_RECEIPT_CHILD !== '1') {
  test('active receipt scenarios in the installed DSH runtime', () => {
    runInstalled(new URL(import.meta.url), {environment: {...process.env, MP_ACTIVE_RECEIPT_CHILD: '1'}});
  });
} else {
  const {activeCase} = await import('./support/active-case.mjs');
  const {TeamClient} = await import('../src/team-client.mjs');

  const JSON_RECEIPT = value => JSON.parse(value);
  const listCards = f => f.rig.ledger.listCards(f.rig.workspaceId, {includeBlocked: true});
  const knownFeedback = (cardId, evidence) => ({
    target: {domain: 'personal', cardId},
    verdict: 'support',
    comment: 'Synthetic evaluation of a card read in this turn.',
    evidence,
  });
  const readResultEvent = (f, callId) => {
    const event = f.rig.events.find(item => item.type === 'tool/result' && item.data?.message?.toolCallId === callId);
    assert.ok(event, `missing read result event for ${callId}`);
    return event;
  };
  const observableModels = () => {
    const probe = {calls: 0};
    const hit = () => {
      probe.calls += 1;
    };
    const models = {
      resolve() {
        hit();
        return Promise.resolve(null);
      },
      catalog() {
        hit();
        return {};
      },
      resolveForCatalog() {
        hit();
        return null;
      },
    };
    return {probe, models};
  };
  const assertNoLocalCopies = f => {
    for (const table of ['cards', 'card_evidence', 'feedbacks', 'evidence']) {
      assert.equal(f.rig.ledger.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
    }
  };
  const seedTeammateCard = async (f, cardId, operationId) => {
    const client = new TeamClient({
      endpoint: f.rig.config.teamEndpoint,
      token: 'synthetic-rig-token-alpha-1234567890',
      teamId: 'default',
      projectId: 'proj-rig',
    });
    await client.execute({
      operationId,
      action: 'add',
      cardId,
      payload: {
        card: {
          shareScope: 'shareable',
          kind: 'fact',
          title: 'Teammate remote fact',
          content: 'Exists only on the loopback v4 team server.',
          applicability: 'rig',
          sourceType: 'agent_observation',
          createdAt: 1_700_000_000_000,
        },
        evidence: [{
          evidenceId: `ev_${operationId}`,
          sourceKind: 'user_assertion',
          observedAt: 1_700_000_000_000,
          excerpt: 'Seeded by teammate.',
        }],
      },
    });
    return client;
  };

  test('committed-but-client-aborted', async t => {
    const {probe, models} = observableModels();
    const f = await activeCase(t, {team: true, models});
    f.remote.loseReplyOnce();
    const aborted = await f.abortAfterLocalCommit();
    assert.equal(aborted.signalAborted, true);
    assert.equal(aborted.receipt.items[0].local, 'committed');
    assert.notEqual(aborted.receipt.items[0].remote, 'committed');

    const [a] = await f.writesForCompletedTurn();
    assert.equal(a.state, 'committed');
    assert.equal(a.items[0].local, 'committed');
    assert.notEqual(a.items[0].remote, 'committed');
    assert.equal((await f.readFromOtherSession(a.items[0].cardId)).content, f.originalContent);
    assert.equal(f.extraModelCalls, 0);
    assert.equal(probe.calls, 0);
  });

  test('configured model probe observes a direct helper invocation', async t => {
    const {probe, models} = observableModels();
    const f = await activeCase(t, {models});
    await f.rig.ports.models.resolve({});
    assert.equal(probe.calls, 1);
    assert.equal(f.extraModelCalls, 1);
  });

  test('same-call-id-different-turn', async t => {
    const f = await activeCase(t);
    await f.mount();
    const first = JSON_RECEIPT(await f.invoke('memory_portal_write', f.add('personal'), {callId: 'shared-call'}));
    const firstTurn = await f.finishTurn();
    const [a] = await f.listWrites(firstTurn);
    f.rig.appendOpenUser('可以');

    const second = JSON_RECEIPT(await f.invoke('memory_portal_write', f.add('personal'), {callId: 'shared-call'}));
    const [b] = await f.writesForCompletedTurn();

    assert.equal(a.state, 'committed');
    assert.equal(b.state, 'committed');
    assert.equal(a.key.callId, 'shared-call');
    assert.equal(b.key.callId, 'shared-call');
    assert.equal(a.key.rootCallId, 'shared-call');
    assert.equal(b.key.rootCallId, 'shared-call');
    assert.notEqual(a.key.startSeq, b.key.startSeq);
    assert.notEqual(a.items[0].cardId, b.items[0].cardId);
    assert.notEqual(a.items[0].operationId, b.items[0].operationId);
    assert.notEqual(first.items[0].cardId, second.items[0].cardId);
  });

  test('same turn records each action under a distinct native call key', async t => {
    const f = await activeCase(t);
    await f.mount();
    const addArgs = f.add('personal');
    const added = JSON_RECEIPT(await f.invoke('memory_portal_write', addArgs, {callId: 'multi-add'}));
    const cardId = added.items[0].cardId;
    const observed = JSON_RECEIPT(await f.invoke('memory_portal_write', {
      action: 'observe',
      target: {domain: 'personal', cardId},
      evidence: [{kind: 'user', quote: '可以'}],
    }, {callId: 'multi-observe'}));
    const evaluated = JSON_RECEIPT(await f.invoke('memory_portal_feedback', {
      target: {domain: 'personal', cardId},
      verdict: 'support',
      comment: 'Synthetic foreground support.',
      evidence: [{kind: 'user', quote: '可以'}],
    }, {callId: 'multi-feedback'}));
    assert.equal(observed.items[0].action, 'observe');
    assert.equal(observed.items[0].local, 'committed');
    assert.equal(evaluated.items[0].action, 'feedback');
    assert.equal(evaluated.items[0].local, 'committed');

    const rows = await f.writesForCompletedTurn();
    assert.equal(rows.length, 3);
    assert.equal(new Set(rows.map(row => row.key.startSeq)).size, 1);
    const byCall = new Map(rows.map(row => [row.key.callId, row]));
    assert.equal(byCall.get('multi-add').action, 'add');
    assert.equal(byCall.get('multi-observe').action, 'observe');
    assert.equal(byCall.get('multi-feedback').action, 'feedback');
    for (const row of rows) {
      assert.equal(row.state, 'committed');
      assert.equal(row.items[0].local, 'committed');
    }
  });

  test('same call key replays the stored receipt without a second card', async t => {
    const f = await activeCase(t);
    await f.mount();
    const args = f.add('personal');
    const first = JSON_RECEIPT(await f.invoke('memory_portal_write', args, {callId: 'replay-call'}));
    const second = JSON_RECEIPT(await f.invoke('memory_portal_write', args, {callId: 'replay-call'}));
    assert.equal(first.replayed, false);
    assert.equal(second.replayed, true);
    assert.equal(second.items[0].cardId, first.items[0].cardId);
    assert.equal(second.items[0].operationId, first.items[0].operationId);

    await assert.rejects(f.invoke(
      'memory_portal_write',
      {...args, content: 'Different payload under the same call key.'},
      {callId: 'replay-call'},
    ), {code: 'idempotency_conflict'});

    const rows = await f.writesForCompletedTurn();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, 'committed');
    assert.equal(rows[0].items.length, 1);
    assert.equal(rows[0].items[0].cardId, first.items[0].cardId);
    const cards = listCards(f);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].content, f.originalContent);
  });

  test('feedback revision advance replays the original receipt, rejects changed payload and stays single', async t => {
    const f = await activeCase(t);
    await f.mount();
    const seed = JSON_RECEIPT(await f.invoke('memory_portal_write', f.add('personal'), {callId: 'feedback-replay-seed'}));
    const cardId = seed.items[0].cardId;
    const read = await f.recordRead(cardId, {callId: 'feedback-replay-read'});
    assert.equal(read.page.items[0].revision, 1);

    const args = knownFeedback(cardId, [{kind: 'known', ref: cardId}, {kind: 'user', quote: '可以'}]);
    const first = JSON_RECEIPT(await f.invoke('memory_portal_feedback', args, {callId: 'feedback-replay'}));
    assert.equal(first.replayed, false);
    assert.equal(first.items[0].action, 'feedback');
    assert.equal(first.items[0].revision, 2);

    const replay = JSON_RECEIPT(await f.invoke('memory_portal_feedback', args, {callId: 'feedback-replay'}));
    assert.deepEqual(replay, {...first, replayed: true});

    await assert.rejects(f.invoke(
      'memory_portal_feedback',
      {...args, comment: 'Changed payload under the same call key.'},
      {callId: 'feedback-replay'},
    ), {code: 'idempotency_conflict'});

    const rows = await f.writesForCompletedTurn();
    const attempts = rows.filter(row => row.key.callId === 'feedback-replay');
    assert.equal(attempts.length, 1);
    const row = attempts[0];
    assert.equal(row.state, 'committed');
    assert.equal(row.action, 'feedback');
    assert.deepEqual(row.items, first.items);
    assert.equal(row.cards.length, 1);
    assert.equal(row.cards[0].cardId, cardId);
    assert.equal(row.cards[0].revision, 2);
    assert.equal(row.cards[0].feedbacks.length, 1);
    assert.equal(row.cards[0].feedbacks[0].comment, args.comment);
    const cards = listCards(f);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].revision, 2);
    assert.equal(cards[0].feedbacks.length, 1);
  });

  test('add replay survives new ambiguous user sources and rejects a changed payload', async t => {
    const f = await activeCase(t);
    await f.mount();
    const args = {
      ...f.add('personal'),
      title: 'Ambiguous-source replay basis',
    };
    const first = JSON_RECEIPT(await f.invoke('memory_portal_write', args, {callId: 'ambiguous-replay'}));
    assert.equal(first.replayed, false);

    f.rig.appendOpenUser('可以');
    const replay = JSON_RECEIPT(await f.invoke('memory_portal_write', args, {callId: 'ambiguous-replay'}));
    assert.deepEqual(replay, {...first, replayed: true});

    await assert.rejects(f.invoke(
      'memory_portal_write',
      {...args, title: 'Changed payload under the same call key.'},
      {callId: 'ambiguous-replay'},
    ), {code: 'idempotency_conflict'});

    const rows = await f.writesForCompletedTurn();
    const attempts = rows.filter(row => row.key.callId === 'ambiguous-replay');
    assert.equal(attempts.length, 1);
    const row = attempts[0];
    assert.equal(row.state, 'committed');
    assert.deepEqual(row.items, first.items);
    assert.equal(row.cards.length, 1);
    assert.equal(row.cards[0].title, args.title);
    const cards = listCards(f);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].title, args.title);
    assert.equal(cards[0].content, f.originalContent);
  });

  test('blocked cards reject replay with and without known and listTurnWrites omits them', async t => {
    const f = await activeCase(t);
    await f.mount();
    const seed = JSON_RECEIPT(await f.invoke('memory_portal_write', f.add('personal'), {callId: 'blocked-replay-seed'}));
    const cardId = seed.items[0].cardId;
    await f.recordRead(cardId, {callId: 'blocked-replay-read'});
    const withKnown = knownFeedback(cardId, [{kind: 'known', ref: cardId}, {kind: 'user', quote: '可以'}]);
    const withoutKnown = {
      ...knownFeedback(cardId, [{kind: 'user', quote: '可以'}]),
      verdict: 'partial',
      comment: 'Synthetic feedback that replays without a known selector.',
    };
    const firstKnown = JSON_RECEIPT(await f.invoke('memory_portal_feedback', withKnown, {callId: 'blocked-with-known'}));
    const firstPlain = JSON_RECEIPT(await f.invoke('memory_portal_feedback', withoutKnown, {callId: 'blocked-without-known'}));
    assert.equal(firstKnown.replayed, false);
    assert.equal(firstPlain.replayed, false);
    assert.equal(f.rig.ledger.card(cardId).revision, 3);
    assert.equal(f.rig.ledger.card(cardId).feedbacks.length, 2);

    f.rig.ledger.setVisibility(cardId, {
      workspaceId: f.rig.workspaceId,
      state: 'blocked',
      expectedStateVersion: 0,
      updatedBy: 'owner',
      reason: 'synthetic blocked replay',
    });

    await assert.rejects(
      f.invoke('memory_portal_feedback', withKnown, {callId: 'blocked-with-known'}),
      error => {
        assert.equal(error.code, 'blocked');
        assert.equal(error.message, 'blocked');
        return true;
      },
    );

    const real = f.rig.ports;
    let commits = 0;
    const replayPorts = {
      ...real,
      async commitLearning(grant, request) {
        commits += 1;
        return real.commitLearning(grant, request);
      },
    };
    await assert.rejects(
      f.invoke('memory_portal_feedback', withoutKnown, {callId: 'blocked-without-known', ports: replayPorts}),
      error => {
        assert.equal(error.code, 'blocked');
        assert.equal(error.message, 'blocked');
        return true;
      },
    );
    assert.equal(commits, 1);

    await assert.rejects(f.invoke(
      'memory_portal_feedback',
      {...withoutKnown, comment: 'Changed blocked payload.'},
      {callId: 'blocked-without-known', ports: replayPorts},
    ), {code: 'idempotency_conflict'});
    assert.equal(commits, 2);

    const rows = await f.writesForCompletedTurn();
    const stored = JSON.stringify(rows);
    for (const leaked of [cardId, f.originalContent, withKnown.comment, withoutKnown.comment, 'Changed blocked payload.']) {
      assert.equal(stored.includes(leaked), false, `blocked replay read leaked ${leaked}`);
    }
    for (const callId of ['blocked-with-known', 'blocked-without-known']) {
      const row = rows.find(item => item.key.callId === callId);
      assert.ok(row, callId);
      assert.equal(row.state, 'committed', callId);
      assert.equal(row.items.length, 0, callId);
      assert.equal(row.cards.length, 0, callId);
    }
    assert.equal(listCards(f).length, 1);
    assert.equal(f.rig.ledger.card(cardId, {includeBlocked: true}).feedbacks.length, 2);
  });

  test('lost root identity fails the attempt before commit', async t => {
    const f = await activeCase(t);
    const flush = f.rig.ctx.sessions.flush;
    let injected = false;
    f.rig.ctx.sessions.flush = async function flushWithLostRoot(session) {
      if (!injected) {
        injected = true;
        f.root.status = 'idle';
      }
      return flush.call(this, session);
    };
    const args = f.add('personal');
    const exec = await f.toolExec('memory_portal_write', args, {callId: 'lost-root'});
    await assert.rejects(f.invoke('memory_portal_write', args, {exec}), error => {
      assert.equal(error.code, 'scope_changed');
      assert.equal(error.message, 'scope_changed');
      return true;
    });
    assert.equal(injected, true);
    f.rig.ctx.sessions.flush = flush;
    f.root.status = 'running';

    const [a] = await f.writesForCompletedTurn();
    assert.equal(a.key.callId, 'lost-root');
    assert.equal(a.state, 'failed');
    assert.equal(a.code, 'scope_changed');
    assert.equal(a.items.length, 0);
    assert.equal(listCards(f).length, 0);
  });

  test('cancellation before commit writes nothing and records the real safe code', async t => {
    const f = await activeCase(t);
    const controller = new AbortController();
    const flush = f.rig.ctx.sessions.flush;
    let injected = false;
    f.rig.ctx.sessions.flush = async function flushWithCancellation(session) {
      if (!injected) {
        injected = true;
        controller.abort(new Error('synthetic cancel before commit'));
      }
      return flush.call(this, session);
    };
    const args = f.add('personal');
    const exec = await f.toolExec('memory_portal_write', args, {
      callId: 'cancel-before',
      signal: controller.signal,
    });
    await assert.rejects(f.invoke('memory_portal_write', args, {exec}), error => {
      assert.equal(error.code, 'request_aborted');
      return true;
    });
    assert.equal(injected, true);
    f.rig.ctx.sessions.flush = flush;

    const [a] = await f.writesForCompletedTurn();
    assert.equal(a.key.callId, 'cancel-before');
    assert.equal(a.state, 'failed');
    assert.equal(a.code, 'request_aborted');
    assert.equal(a.items.length, 0);
    assert.equal(listCards(f).length, 0);
  });

  test('a late tool result cannot write after the turn has moved on', async t => {
    const f = await activeCase(t);
    const flush = f.rig.ctx.sessions.flush;
    let injected = false;
    f.rig.ctx.sessions.flush = async function flushWithClosedTurn(session) {
      if (!injected) {
        injected = true;
        f.rig.switchTurn(22);
      }
      return flush.call(this, session);
    };
    const args = f.add('personal');
    const exec = await f.toolExec('memory_portal_write', args, {callId: 'late-result'});
    await assert.rejects(f.invoke('memory_portal_write', args, {exec}), error => {
      assert.equal(error.code, 'scope_changed');
      return true;
    });
    assert.equal(injected, true);
    f.rig.ctx.sessions.flush = flush;

    const turn = f.rig.turns.at(-1);
    assert.equal(turn.turn, 21);
    const [a] = await f.listWrites(turn);
    assert.equal(a.key.callId, 'late-result');
    assert.equal(a.key.startSeq, turn.startSeq);
    assert.equal(a.state, 'failed');
    assert.equal(a.code, 'scope_changed');
    assert.equal(a.items.length, 0);
    assert.equal(listCards(f).length, 0);
  });

  test('a personal card never reaches the team endpoint', async t => {
    const f = await activeCase(t, {team: true});
    await f.mount();
    const receipt = JSON_RECEIPT(await f.invoke('memory_portal_write', f.add('personal'), {callId: 'personal-only'}));
    assert.equal(receipt.items[0].local, 'committed');
    assert.equal(receipt.items[0].remote, 'not_applicable');
    assert.equal(f.remote.writes.length, 0);
    assert.equal(f.remote.reads.length, 0);

    const [a] = await f.writesForCompletedTurn();
    assert.equal(a.state, 'committed');
    assert.equal(a.items[0].local, 'committed');
    assert.equal(a.items[0].remote, 'not_applicable');
  });

  test('evaluating a real remote-only teammate card on failure leaves no local copy', async t => {
    const f = await activeCase(t, {team: true});
    await f.mount();
    const cardId = 'teammate-remote-only-b3';
    const teammate = await seedTeammateCard(f, cardId, 'op_teammate_seed_b3');
    assert.equal(f.rig.ledger.card(cardId, {includeBlocked: true}), null);
    const evaluation = {
      target: {domain: 'team', cardId},
      verdict: 'support',
      comment: 'Synthetic analysis of a real teammate card.',
      evidence: [{kind: 'user', quote: '可以'}],
    };

    f.remote.loseReplyOnce();
    const lost = JSON_RECEIPT(await f.invoke(
      'memory_portal_feedback',
      evaluation,
      {callId: 'remote-only-lost-reply'},
    ));
    assert.equal(lost.items[0].local, 'not_applicable');
    assert.equal(lost.items[0].remote, 'unknown');
    assert.equal(lost.items[0].code, 'transport_unknown');
    assert.equal(f.remote.writes.length, 1);
    const remoteDetail = await teammate.detail(cardId);
    assert.ok(remoteDetail.items[0].feedbacks.some(row => row.comment === evaluation.comment));
    assert.equal(f.rig.ledger.card(cardId, {includeBlocked: true}), null);
    assertNoLocalCopies(f);

    f.config.workspaces[f.rig.workspaceId].contributeRemote = false;
    const failed = JSON_RECEIPT(await f.invoke(
      'memory_portal_feedback',
      {...evaluation, comment: 'Synthetic refused evaluation of a real teammate card.'},
      {callId: 'remote-only-forbidden'},
    ));
    assert.equal(failed.items[0].local, 'not_applicable');
    assert.equal(failed.items[0].remote, 'failed');
    assert.equal(failed.items[0].code, 'forbidden');
    assert.equal(f.remote.writes.length, 1);
    assert.equal(f.rig.ledger.card(cardId, {includeBlocked: true}), null);
    assertNoLocalCopies(f);

    f.config.workspaces[f.rig.workspaceId].contributeRemote = true;
    const rows = await f.writesForCompletedTurn();
    const lostAttempt = rows.find(row => row.key.callId === 'remote-only-lost-reply');
    const failedAttempt = rows.find(row => row.key.callId === 'remote-only-forbidden');
    assert.equal(lostAttempt.state, 'committed');
    assert.equal(lostAttempt.items[0].local, 'not_applicable');
    assert.equal(lostAttempt.items[0].remote, 'unknown');
    assert.equal(failedAttempt.state, 'committed');
    assert.equal(failedAttempt.items[0].local, 'not_applicable');
    assert.equal(failedAttempt.items[0].remote, 'failed');
    assertNoLocalCopies(f);
  });

  test('known evidence uses this turn\u2019s native read receipt and remains supporting evidence', async t => {
    const f = await activeCase(t);
    await f.mount();
    const seed = JSON_RECEIPT(await f.invoke('memory_portal_write', f.add('personal'), {callId: 'known-seed'}));
    const cardId = seed.items[0].cardId;
    const read = await f.recordRead(cardId, {callId: 'known-read'});
    assert.equal(read.page.items[0].cardId, cardId);
    const readCall = f.rig.events.find(event => event.type === 'tool/call' && event.data?.callId === 'known-read');
    const readResult = readResultEvent(f, 'known-read');
    assert.equal(readResult.surfaceOp, 'append');
    assert.deepEqual(readResult.sourceEventSeqs, [readCall.seq]);
    assert.ok(f.root.session.surface.nodes.includes(readResult.seq));

    const anchored = JSON_RECEIPT(await f.invoke('memory_portal_write', {
      ...f.add('personal'),
      title: 'Known evidence with a user anchor',
      sourceType: 'agent_observation',
      evidence: [{kind: 'user', quote: '可以'}, {kind: 'known', ref: cardId}],
    }, {callId: 'known-anchored'}));
    assert.equal(anchored.items[0].local, 'committed');

    await assert.rejects(f.invoke('memory_portal_write', {
      ...f.add('personal'),
      title: 'Known evidence alone is not an anchor',
      sourceType: 'agent_observation',
      evidence: [{kind: 'known', ref: cardId}],
    }, {callId: 'known-not-anchor'}), error => {
      assert.equal(error.code, 'invalid_source');
      return true;
    });

    await assert.rejects(f.invoke(
      'memory_portal_feedback',
      knownFeedback(cardId, [{kind: 'known', ref: cardId}]),
      {callId: 'known-only-support'},
    ), {code: 'invalid_source'});
    await assert.rejects(f.invoke(
      'memory_portal_feedback',
      {...knownFeedback(cardId, [{kind: 'known', ref: cardId}]), verdict: 'refuted'},
      {callId: 'known-only-refuted'},
    ), {code: 'invalid_source'});

    const evaluated = JSON_RECEIPT(await f.invoke(
      'memory_portal_feedback',
      knownFeedback(cardId, [{kind: 'known', ref: cardId}, {kind: 'user', quote: '可以'}]),
      {callId: 'known-feedback'},
    ));
    assert.equal(evaluated.items[0].local, 'committed');

    const rows = await f.writesForCompletedTurn();
    const notAnchor = rows.find(row => row.key.callId === 'known-not-anchor');
    assert.equal(notAnchor.state, 'failed');
    assert.equal(notAnchor.code, 'invalid_source');
    assert.equal(rows.find(row => row.key.callId === 'known-anchored').state, 'committed');
    assert.equal(rows.find(row => row.key.callId === 'known-feedback').state, 'committed');
    for (const callId of ['known-only-support', 'known-only-refuted']) {
      const row = rows.find(item => item.key.callId === callId);
      assert.equal(row.state, 'failed');
      assert.equal(row.code, 'invalid_source');
      assert.equal(row.items.length, 0);
    }
    assert.ok(f.rig.ledger.card(cardId).feedbacks.some(row => row.verdict === 'support'));
    assert.equal(f.rig.ledger.card(cardId).feedbacks.some(row => row.verdict === 'refuted'), false);
  });

  test('known evidence requires a successful native read of this turn', async t => {
    const f = await activeCase(t);
    await f.mount();
    const seed = JSON_RECEIPT(await f.invoke('memory_portal_write', f.add('personal'), {callId: 'unread-seed'}));
    const cardId = seed.items[0].cardId;
    const args = knownFeedback(cardId, [{kind: 'known', ref: cardId}]);

    await assert.rejects(f.invoke('memory_portal_feedback', args, {callId: 'unread-known'}), {code: 'invalid_ref'});
    await f.recordRead(cardId, {callId: 'failed-read', ok: false});
    await assert.rejects(f.invoke('memory_portal_feedback', args, {callId: 'failed-read-known'}), {code: 'invalid_ref'});
    await f.recordRead(cardId, {callId: 'forged-read', tool: 'run_checks'});
    await assert.rejects(f.invoke('memory_portal_feedback', args, {callId: 'forged-read-known'}), {code: 'invalid_ref'});
    assert.equal(f.rig.ledger.card(cardId).feedbacks.length, 0);

    await f.recordRead(cardId, {callId: 'real-read'});
    const acceptedArgs = knownFeedback(cardId, [{kind: 'known', ref: cardId}, {kind: 'user', quote: '可以'}]);
    const accepted = JSON_RECEIPT(await f.invoke(
      'memory_portal_feedback',
      acceptedArgs,
      {callId: 'real-read-known'},
    ));
    assert.equal(accepted.items[0].local, 'committed');

    const rows = await f.writesForCompletedTurn();
    for (const callId of ['unread-known', 'failed-read-known', 'forged-read-known']) {
      const row = rows.find(item => item.key.callId === callId);
      assert.equal(row.state, 'failed');
      assert.equal(row.code, 'invalid_ref');
      assert.equal(row.items.length, 0);
    }
    assert.equal(rows.find(item => item.key.callId === 'real-read-known').state, 'committed');
  });

  test('known evidence is scoped to the open turn, not an earlier read', async t => {
    const f = await activeCase(t);
    await f.mount();
    const seed = JSON_RECEIPT(await f.invoke('memory_portal_write', f.add('personal'), {callId: 'scope-seed'}));
    const cardId = seed.items[0].cardId;
    await f.recordRead(cardId, {callId: 'previous-turn-read'});
    await f.finishTurn();

    await assert.rejects(f.invoke(
      'memory_portal_feedback',
      knownFeedback(cardId, [{kind: 'known', ref: cardId}]),
      {callId: 'previous-turn-known'},
    ), {code: 'invalid_ref'});

    const [a] = await f.writesForCompletedTurn();
    assert.equal(a.key.callId, 'previous-turn-known');
    assert.equal(a.state, 'failed');
    assert.equal(a.code, 'invalid_ref');
    assert.equal(a.items.length, 0);
    assert.equal(f.rig.ledger.card(cardId).feedbacks.length, 0);
  });

  test('known evidence is rejected when the read card is hidden or replaced', async t => {
    const hidden = await activeCase(t);
    await hidden.mount();
    const hiddenSeed = JSON_RECEIPT(await hidden.invoke('memory_portal_write', hidden.add('personal'), {callId: 'hidden-seed'}));
    const hiddenId = hiddenSeed.items[0].cardId;
    await hidden.recordRead(hiddenId, {callId: 'hidden-read'});
    hidden.rig.ledger.setVisibility(hiddenId, {
      workspaceId: hidden.rig.workspaceId,
      state: 'blocked',
      expectedStateVersion: 0,
      updatedBy: 'owner',
    });
    await assert.rejects(hidden.invoke(
      'memory_portal_feedback',
      knownFeedback(hiddenId, [{kind: 'known', ref: hiddenId}]),
      {callId: 'hidden-known'},
    ), {code: 'blocked'});
    const hiddenRows = await hidden.writesForCompletedTurn();
    const hiddenRow = hiddenRows.find(row => row.key.callId === 'hidden-known');
    assert.ok(hiddenRow);
    assert.equal(hiddenRow.state, 'failed');
    assert.equal(hiddenRow.code, 'blocked');
    assert.equal(hiddenRow.items.length, 0);

    const replaced = await activeCase(t);
    await replaced.mount();
    const replacedSeed = JSON_RECEIPT(await replaced.invoke('memory_portal_write', replaced.add('personal'), {callId: 'replace-seed'}));
    const replacedId = replacedSeed.items[0].cardId;
    await replaced.recordRead(replacedId, {callId: 'replace-read'});
    const bumped = JSON_RECEIPT(await replaced.invoke('memory_portal_feedback', {
      target: {domain: 'personal', cardId: replacedId},
      verdict: 'support',
      comment: 'Bump the synthetic card revision.',
      evidence: [{kind: 'user', quote: '可以'}],
    }, {callId: 'replace-bump'}));
    assert.equal(bumped.items[0].revision, 2);

    await assert.rejects(replaced.invoke('memory_portal_write', {
      ...replaced.add('personal'),
      title: 'Old read revision must not be replaced silently',
      sourceType: 'agent_observation',
      evidence: [{kind: 'user', quote: '可以'}, {kind: 'known', ref: replacedId}],
    }, {callId: 'replaced-known'}), {code: 'invalid_ref'});
    const rows = await replaced.writesForCompletedTurn();
    const stale = rows.find(row => row.key.callId === 'replaced-known');
    assert.equal(stale.state, 'failed');
    assert.equal(stale.code, 'invalid_ref');
    assert.equal(stale.items.length, 0);
    assert.equal(listCards(replaced).length, 1);
  });

  test('known rejects replacement and sourceEventSeqs-derived read receipts', async t => {
    const f = await activeCase(t);
    await f.mount();
    const seed = JSON_RECEIPT(await f.invoke('memory_portal_write', f.add('personal'), {callId: 'surface-replace-seed'}));
    const cardId = seed.items[0].cardId;
    const assistantSeq = f.root.session.surface.nodes
      .find(seq => f.rig.events[seq]?.type === 'assistant/message');
    assert.ok(Number.isSafeInteger(assistantSeq));

    await f.recordRead(cardId, {
      callId: 'replacement-read',
      surfaceOp: {op: 'replace', startSeq: assistantSeq, endSeq: assistantSeq},
      sourceEventSeqs: [assistantSeq],
    });
    const replacement = readResultEvent(f, 'replacement-read');
    assert.deepEqual(replacement.surfaceOp, {op: 'replace', startSeq: assistantSeq, endSeq: assistantSeq});
    assert.deepEqual(replacement.sourceEventSeqs, [assistantSeq]);
    assert.ok(f.root.session.surface.nodes.includes(replacement.seq));
    assert.ok(!f.root.session.surface.nodes.includes(assistantSeq));
    await assert.rejects(f.invoke(
      'memory_portal_feedback',
      knownFeedback(cardId, [{kind: 'user', quote: '可以'}, {kind: 'known', ref: cardId}]),
      {callId: 'replacement-known'},
    ), {code: 'invalid_ref'});

    await f.recordRead(cardId, {callId: 'derived-read', sourceEventSeqs: [assistantSeq]});
    const derived = readResultEvent(f, 'derived-read');
    assert.equal(derived.surfaceOp, 'append');
    assert.deepEqual(derived.sourceEventSeqs, [assistantSeq]);
    assert.ok(f.root.session.surface.nodes.includes(derived.seq));
    await assert.rejects(f.invoke(
      'memory_portal_feedback',
      knownFeedback(cardId, [{kind: 'user', quote: '可以'}, {kind: 'known', ref: cardId}]),
      {callId: 'derived-known'},
    ), {code: 'invalid_ref'});

    const rows = await f.writesForCompletedTurn();
    for (const callId of ['replacement-known', 'derived-known']) {
      const row = rows.find(item => item.key.callId === callId);
      assert.equal(row.state, 'failed');
      assert.equal(row.code, 'invalid_ref');
      assert.equal(row.items.length, 0);
    }
    assert.equal(f.rig.ledger.card(cardId).feedbacks.length, 0);
  });

  test('known requires the exact native tool/call source mapping', async t => {
    const f = await activeCase(t);
    await f.mount();
    const seed = JSON_RECEIPT(await f.invoke('memory_portal_write', f.add('personal'), {callId: 'mapping-seed'}));
    const cardId = seed.items[0].cardId;
    const badMappings = [
      {callId: 'mapping-missing', sourceEventSeqs: null},
      {callId: 'mapping-empty', sourceEventSeqs: []},
      {callId: 'mapping-wrong', sourceEventSeqs: callSeq => [callSeq - 1]},
      {callId: 'mapping-multiple', sourceEventSeqs: callSeq => [callSeq, callSeq - 1]},
    ];
    for (const options of badMappings) {
      const read = await f.recordRead(cardId, options);
      const call = f.rig.events.find(event => event.type === 'tool/call' && event.data?.callId === options.callId);
      const result = readResultEvent(f, options.callId);
      assert.equal(read.callSeq, call.seq);
      assert.equal(result.surfaceOp, 'append');
      assert.ok(f.root.session.surface.nodes.includes(result.seq));
      if (options.sourceEventSeqs === null) {
        assert.equal(Object.hasOwn(result, 'sourceEventSeqs'), false);
      } else if (typeof options.sourceEventSeqs === 'function') {
        assert.deepEqual(result.sourceEventSeqs, options.sourceEventSeqs(call.seq));
      } else {
        assert.deepEqual(result.sourceEventSeqs, options.sourceEventSeqs);
      }
      await assert.rejects(f.invoke(
        'memory_portal_feedback',
        knownFeedback(cardId, [{kind: 'user', quote: '可以'}, {kind: 'known', ref: cardId}]),
        {callId: `${options.callId}-known`},
      ), {code: 'invalid_ref'});
    }

    const exact = await f.recordRead(cardId, {callId: 'mapping-exact'});
    const exactCall = f.rig.events.find(event => event.type === 'tool/call' && event.data?.callId === 'mapping-exact');
    const exactResult = readResultEvent(f, 'mapping-exact');
    assert.equal(exact.callSeq, exactCall.seq);
    assert.equal(exactResult.surfaceOp, 'append');
    assert.deepEqual(exactResult.sourceEventSeqs, [exactCall.seq]);
    assert.equal(exactResult.sourceEventSeqs.length, 1);
    assert.ok(f.root.session.surface.nodes.includes(exactResult.seq));
    const accepted = JSON_RECEIPT(await f.invoke(
      'memory_portal_feedback',
      knownFeedback(cardId, [{kind: 'known', ref: cardId}, {kind: 'user', quote: '可以'}]),
      {callId: 'mapping-exact-known'},
    ));
    assert.equal(accepted.items[0].local, 'committed');

    const rows = await f.writesForCompletedTurn();
    for (const options of badMappings) {
      const row = rows.find(item => item.key.callId === `${options.callId}-known`);
      assert.ok(row);
      assert.equal(row.state, 'failed');
      assert.equal(row.code, 'invalid_ref');
      assert.equal(row.items.length, 0);
    }
    assert.equal(rows.find(item => item.key.callId === 'mapping-exact-known').state, 'committed');
    assert.equal(f.rig.ledger.card(cardId).feedbacks.length, 1);
  });

  test('known rejects a read receipt removed from the visible surface', async t => {
    const f = await activeCase(t);
    await f.mount();
    const seed = JSON_RECEIPT(await f.invoke('memory_portal_write', f.add('personal'), {callId: 'shadow-seed'}));
    const cardId = seed.items[0].cardId;
    await f.recordRead(cardId, {callId: 'shadowed-read'});
    const read = readResultEvent(f, 'shadowed-read');
    assert.ok(f.root.session.surface.nodes.includes(read.seq));

    f.appendEvent('user/message', {
      id: 'u-compacted-shadow-read',
      role: 'user',
      source: {kind: 'user'},
      content: [{type: 'text', text: '[compacted earlier read result]'}],
    }, {
      surfaceOp: {op: 'replace', startSeq: read.seq, endSeq: read.seq},
      sourceEventSeqs: [read.seq],
    });
    const compacted = f.rig.events.at(-1);
    assert.equal(compacted.surfaceOp.op, 'replace');
    assert.ok(!f.root.session.surface.nodes.includes(read.seq));
    assert.ok(f.root.session.surface.nodes.includes(compacted.seq));

    await assert.rejects(f.invoke(
      'memory_portal_feedback',
      knownFeedback(cardId, [{kind: 'user', quote: '可以'}, {kind: 'known', ref: cardId}]),
      {callId: 'shadowed-known'},
    ), {code: 'invalid_ref'});
    const rows = await f.writesForCompletedTurn();
    const row = rows.find(item => item.key.callId === 'shadowed-known');
    assert.ok(row);
    assert.equal(row.key.callId, 'shadowed-known');
    assert.equal(row.state, 'failed');
    assert.equal(row.code, 'invalid_ref');
    assert.equal(row.items.length, 0);
    assert.equal(f.rig.ledger.card(cardId).feedbacks.length, 0);
  });

  test('known rejects a read receipt with mixed untrusted content blocks', async t => {
    const f = await activeCase(t);
    await f.mount();
    const seed = JSON_RECEIPT(await f.invoke('memory_portal_write', f.add('personal'), {callId: 'mixed-seed'}));
    const cardId = seed.items[0].cardId;
    await f.recordRead(cardId, {
      callId: 'mixed-read',
      extraBlocks: [{type: 'reasoning', text: 'untrusted mixed content block'}],
    });
    const mixed = readResultEvent(f, 'mixed-read');
    assert.equal(mixed.data.message.content.length, 2);
    assert.equal(mixed.data.message.content[0].type, 'text');
    assert.equal(mixed.data.message.content[1].type, 'reasoning');
    assert.ok(f.root.session.surface.nodes.includes(mixed.seq));

    await assert.rejects(f.invoke(
      'memory_portal_feedback',
      knownFeedback(cardId, [{kind: 'user', quote: '可以'}, {kind: 'known', ref: cardId}]),
      {callId: 'mixed-known'},
    ), {code: 'invalid_ref'});
    const rows = await f.writesForCompletedTurn();
    const row = rows.find(item => item.key.callId === 'mixed-known');
    assert.ok(row);
    assert.equal(row.key.callId, 'mixed-known');
    assert.equal(row.state, 'failed');
    assert.equal(row.code, 'invalid_ref');
    assert.equal(row.items.length, 0);
    assert.equal(f.rig.ledger.card(cardId).feedbacks.length, 0);
  });

  test('known fails closed without a reliable native surface', async t => {
    for (const [label, surface] of [['missing', undefined], ['malformed', {nodes: null}]]) {
      const f = await activeCase(t);
      await f.mount();
      const seed = JSON_RECEIPT(await f.invoke('memory_portal_write', f.add('personal'), {callId: `${label}-seed`}));
      const cardId = seed.items[0].cardId;
      await f.recordRead(cardId, {callId: `${label}-read`});
      Object.defineProperty(f.root.session, 'surface', {value: surface, configurable: true});
      await assert.rejects(f.invoke(
        'memory_portal_feedback',
        knownFeedback(cardId, [{kind: 'user', quote: '可以'}, {kind: 'known', ref: cardId}]),
        {callId: `${label}-known`},
      ), {code: 'invalid_ref'}, label);
      const rows = await f.writesForCompletedTurn();
      const row = rows.find(item => item.key.callId === `${label}-known`);
      assert.equal(row.state, 'failed', label);
      assert.equal(row.code, 'invalid_ref', label);
      assert.equal(row.items.length, 0, label);
      assert.equal(f.rig.ledger.card(cardId).feedbacks.length, 0, label);
    }
  });

  test('ambiguous source hints reach the model without credentials or the full trace', async t => {
    const realQuote = await activeCase(t, {duplicateQuotes: true});
    await assert.rejects(realQuote.invoke('memory_portal_write', realQuote.add('personal'), {callId: 'ambiguous-real'}), error => {
      assert.equal(error.code, 'ambiguous_source');
      assert.match(error.message, /ambiguous_source/);
      assert.match(error.message, /可以/);
      assert.equal(error.hints.length, 2);
      for (const hint of error.hints) {
        assert.deepEqual(Object.keys(hint).sort(), ['excerpt', 'seq']);
        assert.ok(hint.excerpt.length <= 80);
      }
      return true;
    });
    const [realRow] = await realQuote.writesForCompletedTurn();
    assert.equal(realRow.state, 'failed');
    assert.equal(realRow.code, 'ambiguous_source');
    assert.equal(realRow.items.length, 0);

    const secret = `sk-${'S'.repeat(28)}`;
    const fullTrace = 'x'.repeat(500);
    const f = await activeCase(t);
    const real = f.rig.ports;
    const hintedPorts = {
      ...real,
      async commitLearning() {
        throw Object.assign(new Error('ambiguous_source'), {
          code: 'ambiguous_source',
          hints: [
            {seq: 11, excerpt: fullTrace},
            {seq: 12, excerpt: `password=${secret}`},
            {seq: 13, excerpt: '可以'},
          ],
        });
      },
    };
    const hintedArgs = f.add('personal');
    const boundedExec = await f.toolExec('memory_portal_write', hintedArgs, {
      callId: 'ambiguous-bounded',
      ports: hintedPorts,
    });
    await assert.rejects(f.invoke('memory_portal_write', hintedArgs, {
      exec: boundedExec,
      ports: hintedPorts,
    }), error => {
      assert.equal(error.code, 'ambiguous_source');
      assert.ok(error.message.includes('seq 11'));
      assert.ok(error.message.includes('可以'));
      assert.ok(!error.message.includes(secret));
      assert.ok(error.message.length < 900);
      assert.ok(error.hints.every(hint => hint.excerpt.length <= 80));
      assert.ok(!JSON.stringify(error.hints).includes(secret));
      return true;
    });

    const internal = `internal-invocation-detail ${secret}`;
    const unknownPorts = {
      ...real,
      async commitLearning() {
        throw Object.assign(new Error(internal), {code: `internal_${secret}`});
      },
    };
    const unknownExec = await f.toolExec('memory_portal_write', hintedArgs, {
      callId: 'unknown-failure',
      ports: unknownPorts,
    });
    await assert.rejects(f.invoke('memory_portal_write', hintedArgs, {
      exec: unknownExec,
      ports: unknownPorts,
    }), error => {
      assert.equal(error.code, 'memory_unavailable');
      assert.equal(error.message, 'memory_unavailable');
      assert.ok(!error.message.includes('internal-invocation-detail'));
      return true;
    });

    const rows = await f.writesForCompletedTurn();
    const bounded = rows.find(row => row.key.callId === 'ambiguous-bounded');
    const unknown = rows.find(row => row.key.callId === 'unknown-failure');
    assert.equal(bounded.state, 'failed');
    assert.equal(bounded.code, 'ambiguous_source');
    assert.equal(unknown.state, 'failed');
    assert.equal(unknown.code, 'memory_unavailable');
    const stored = JSON.stringify(rows);
    assert.ok(!stored.includes(secret));
    assert.ok(!stored.includes('internal-invocation-detail'));
  });

  test('rejects missing identity, nested program calls and background agents before recording attempts', async t => {
    const f = await activeCase(t, {twoRoots: true});
    await f.mount();
    const args = f.add('personal');
    const valid = await f.toolExec('memory_portal_write', args, {callId: 'valid-shape'});
    const feedbackExec = await f.toolExec('memory_portal_feedback', {}, {callId: 'declared-feedback'});

    const rejected = [
      [{...valid, agent: undefined}, 'agent_required'],
      [{...valid, callId: ''}, 'invalid_shape'],
      [{...valid, signal: undefined}, 'invalid_shape'],
      [{...valid, token: undefined}, 'invalid_shape'],
      [{...valid, name: 'memory_portal_feedback'}, 'invalid_shape'],
      [{...valid, parent: {token: Symbol('outer-execution'), host: undefined}, rootCallId: 'outer-call'}, 'forbidden'],
      [{...valid, rootCallId: 'other-root'}, 'forbidden'],
      [{...valid, toolStep: undefined}, 'forbidden'],
      [{...valid, definition: undefined}, 'forbidden'],
      [{...valid, toolStep: feedbackExec.toolStep}, 'forbidden'],
      [{...valid, definition: feedbackExec.definition, toolStep: feedbackExec.toolStep}, 'forbidden'],
    ];
    for (const [exec, code] of rejected) {
      await assert.rejects(f.invoke('memory_portal_write', args, {exec}), error => {
        assert.equal(error.code, code, JSON.stringify(error));
        return true;
      });
    }

    f.root.status = 'idle';
    await assert.rejects(f.invoke('memory_portal_write', args, {exec: valid}), {code: 'scope_changed'});
    f.root.status = 'running';
    const childExec = await f.toolExec('memory_portal_write', args, {agent: f.child, callId: 'child-call'});
    await assert.rejects(f.invoke('memory_portal_write', args, {exec: childExec}), {code: 'scope_changed'});
    const otherExec = await f.toolExec('memory_portal_write', args, {agent: f.otherRoot, callId: 'other-root-call'});
    await assert.rejects(f.invoke('memory_portal_write', args, {exec: otherExec}), {code: 'scope_changed'});

    const rows = await f.writesForCompletedTurn();
    assert.deepEqual(rows, []);
    assert.equal(listCards(f).length, 0);
  });

  test('schema-shaped input rejected by parseActive still records a failed safe attempt', async t => {
    const f = await activeCase(t);
    await f.mount();
    const {shareScope: _omitted, ...withoutScope} = f.add('personal');
    await assert.rejects(f.invoke('memory_portal_write', withoutScope, {callId: 'missing-scope'}), error => {
      assert.equal(error.code, 'invalid_share_scope');
      return true;
    });
    const [a] = await f.writesForCompletedTurn();
    assert.equal(a.key.callId, 'missing-scope');
    assert.equal(a.action, 'add');
    assert.equal(a.state, 'failed');
    assert.equal(a.code, 'invalid_share_scope');
    assert.equal(a.items.length, 0);
    assert.equal(listCards(f).length, 0);
  });
}
