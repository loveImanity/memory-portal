import assert from 'node:assert/strict';
import test from 'node:test';
import {teamScenario} from './support/learning-e2e-team.mjs';

const BACKOFF_MS = [60000, 120000, 240000, 480000, 960000];

function sorted(values) {
  return [...new Set(values)].sort();
}

function attemptEntityIds(attempts) {
  const ids = [];
  for (const attempt of attempts ?? []) {
    for (const item of attempt.items ?? []) if (item?.cardId) ids.push(item.cardId);
    for (const card of attempt.cards ?? []) if (card?.cardId) ids.push(card.cardId);
  }
  return sorted(ids);
}

test('toggle-never-publishes', async t => {
  const f = await teamScenario(t);
  const [p, s] = await f.createWhileOff();
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.statusIds, []);
  assert.deepEqual(f.localCardIds('primary'), [p, s].sort());

  await f.toggleAndRebind();
  assert.equal(f.writes.length, 0);
  assert.deepEqual(f.statusIds, []);
  assert.deepEqual(f.operations, [], 'configuration changes must not even probe the team');
  assert.deepEqual(await f.serverIds('A'), []);
  assert.deepEqual(await f.serverIds('B'), []);
  assert.equal(f.statusIds.includes(p), false);
  assert.equal(f.statusIds.includes(s), false);

  await f.read(p);
  assert.equal(f.statusIds.includes(p), false);
  assert.equal(f.writes.length, 0);
  assert.deepEqual(await f.serverIds('A'), []);
  assert.equal(f.statusIds.includes(s), false);

  await f.read(s);
  assert.equal(f.statusIds.includes(s), true);
  assert.equal(f.writes.length, 0);
  assert.deepEqual(await f.serverIds('A'), []);

  await f.advance(60000);
  assert.deepEqual(f.writes.map(entry => entry.cardId), [s]);
  assert.deepEqual(await f.serverIds('A'), [s]);
  assert.deepEqual(await f.serverIds('B'), []);

  const lost = await f.loseReplyThenRebind();
  assert.deepEqual(f.writes.map(entry => entry.cardId), [s, lost.cardId]);
  assert.equal(f.writes[1].accepted, true);
  assert.equal(f.writes[1].delivered, false);
  assert.deepEqual(await f.serverIds('A'), [s, lost.cardId].sort());
  assert.deepEqual(await f.serverIds('B'), []);

  await f.advance(1800000);
  assert.equal(f.redirectedOldJobs, 0);
  assert.deepEqual(f.writes.map(entry => entry.cardId), [s, lost.cardId]);
  assert.deepEqual(await f.serverIds('A'), [s, lost.cardId].sort());
  assert.deepEqual(await f.serverIds('B'), []);
});

test('lost-response-switch', async t => {
  const f = await teamScenario(t);
  await f.toggleSharing({on: true, reload: true});
  f.clearWire();

  f.setLoseReplyOnce(true);
  const created = await f.createCard({
    title: 'node lost reply switch',
    content: 'The team accepted the add before its reply was lost.',
  });
  assert.deepEqual(f.writes.map(entry => entry.cardId), [created.cardId]);
  assert.equal(f.writes[0].accepted, true);
  assert.equal(f.writes[0].delivered, false);
  assert.equal(f.writes[0].lostReply, true);
  assert.ok(f.clock.pending > 0);
  assert.deepEqual(await f.serverIds('A'), [created.cardId]);
  assert.deepEqual(await f.serverIds('B'), []);

  await f.rebind('B');
  assert.equal(f.clock.pending, 0);
  assert.equal(f.operations.length, 1);
  await f.advance(1800000);
  assert.equal(f.redirectedOldJobs, 0);
  assert.deepEqual(f.writes.map(entry => entry.cardId), [created.cardId]);
  assert.deepEqual(await f.serverIds('A'), [created.cardId]);
  assert.deepEqual(await f.serverIds('B'), []);

  // Returning to the original address must not revive the discarded in-memory job.
  await f.rebind('A');
  await f.advance(1800000);
  assert.equal(f.redirectedOldJobs, 0);
  assert.deepEqual(f.writes.map(entry => entry.cardId), [created.cardId]);
  assert.deepEqual(await f.serverIds('A'), [created.cardId]);

  // Only a real read re-checks the already committed card and finds no diff.
  const page = await f.read(created.cardId);
  assert.deepEqual(f.idsOf(page.items), [created.cardId]);
  assert.deepEqual(f.writes.map(entry => entry.cardId), [created.cardId]);
  assert.deepEqual(await f.serverIds('A'), [created.cardId]);
});

test('write-failure-read-missing-and-restart-retry-bounds', async t => {
  await t.test('write failure is 1 immediate + 5 memory retries and never reverses local commit', async st => {
    const f = await teamScenario(st);
    await f.toggleSharing({on: true, reload: true});
    f.clearWire();
    f.setOffline(true, {clients: ['primary']});

    const created = await f.createCard({
      title: 'node write retry card',
      content: 'Write failures keep the local commit.',
    });
    assert.equal(created.receipt.items[0].local, 'committed');
    assert.notEqual(created.receipt.items[0].remote, 'committed');
    assert.deepEqual(f.writes.map(entry => entry.cardId), [created.cardId]);
    assert.deepEqual(await f.serverIds('A'), []);

    let expected = 1;
    for (const delay of BACKOFF_MS) {
      await f.advance(delay - 1);
      assert.equal(f.writes.length, expected, `before ${delay}ms boundary`);
      await f.advance(1);
      expected += 1;
      assert.equal(f.writes.length, expected, `at ${delay}ms boundary`);
    }
    assert.equal(f.writes.length, 6);
    await f.advance(10_000_000);
    assert.equal(f.writes.length, 6);

    // The real server still has no entity: failed attempts were not mistaken for success.
    assert.deepEqual(await f.serverIds('A'), []);
    assert.deepEqual(f.localCardIds('primary'), [created.cardId]);
    assert.equal(f.localCard('primary', created.cardId).share_scope, 'shareable');

    // Local availability is preserved while the team is unreachable.
    const localPage = await f.read(created.cardId);
    assert.deepEqual(f.idsOf(localPage.items), [created.cardId]);
    assert.equal(localPage.items[0].content, 'Write failures keep the local commit.');
    assert.equal(localPage.incomplete, true);
  });

  await t.test('read-missing is 0 immediate + 5 retries and duplicate reads do not reset the budget', async st => {
    const f = await teamScenario(st);
    const [, s] = await f.createWhileOff();
    await f.toggleSharing({on: true});
    f.clearWire();
    f.setFailExecute(true, {clients: ['primary']});

    const page = await f.read(s);
    assert.deepEqual(f.idsOf(page.items), [s]);
    assert.deepEqual(f.writes, []);
    assert.equal(f.statusIds.includes(s), true);
    assert.deepEqual(await f.serverIds('A'), []);

    let expected = 0;
    for (let index = 0; index < BACKOFF_MS.length; index++) {
      const delay = BACKOFF_MS[index];
      await f.advance(delay - 1);
      assert.equal(f.writes.length, expected, `before ${delay}ms boundary`);
      await f.advance(1);
      expected += 1;
      assert.equal(f.writes.length, expected, `at ${delay}ms boundary`);
      assert.equal(f.writes.at(-1).action, 'add');
      if (index === 0) {
        // A repeated real read while the job is pending must not refresh its budget.
        await f.read(s);
        assert.equal(f.writes.length, expected);
      }
    }
    assert.equal(f.writes.length, 5);
    assert.equal(f.writes.every(entry => entry.action === 'add'), true);
    await f.read(s);
    await f.advance(10_000_000);
    assert.equal(f.writes.length, 5);
    assert.deepEqual(await f.serverIds('A'), []);

    // A new runtime has forgotten the exhausted in-memory budget; a real read can backfill.
    f.setFailExecute(false, {clients: ['primary']});
    await f.reload({clients: ['primary']});
    f.clearWire();
    await f.read(s);
    assert.deepEqual(f.writes, []);
    await f.advance(60000);
    assert.deepEqual(f.writes.map(entry => entry.cardId), [s]);
    assert.deepEqual(await f.serverIds('A'), [s]);
  });

  await t.test('restart drops pending timers with 0 queued retries and no retry table', async st => {
    const f = await teamScenario(st);
    await f.toggleSharing({on: true, reload: true});
    f.clearWire();
    f.setOffline(true, {clients: ['primary']});
    const created = await f.createCard({
      title: 'node restart queue card',
      content: 'Restart must forget pending in-memory retries.',
    });
    assert.equal(f.writes.length, 1);
    assert.ok(f.clock.pending > 0);

    await f.reload({clients: ['primary']});
    assert.equal(f.clock.pending, 0);
    await f.advance(10_000_000);
    assert.equal(f.writes.length, 1);
    assert.deepEqual(await f.serverIds('A'), []);
    assert.deepEqual(f.localCardIds('primary'), [created.cardId]);
    assert.equal(f.localTableNames('primary').some(name => /retry|queue|outbox/i.test(name)), false);
  });
});

test('abc-abd-merge-returns-abcd-and-backfills-only-c', async t => {
  const f = await teamScenario(t);
  await f.toggleSharing({on: true, reload: true});
  f.clearWire();
  f.appendUser('primary', 'I3 evidence A: node orbitkeyword alpha');
  f.appendUser('primary', 'I3 evidence B: node orbitkeyword bravo');
  f.appendUser('primary', 'I3 evidence C: node orbitkeyword charlie');
  const quoteA = 'I3 evidence A: node orbitkeyword alpha';
  const quoteB = 'I3 evidence B: node orbitkeyword bravo';
  const quoteC = 'I3 evidence C: node orbitkeyword charlie';

  const created = await f.createCard({
    title: 'node orbitkeyword merge card',
    content: 'Shared immutable body for ABC plus ABD.',
    evidence: [{kind: 'user', quote: quoteA}],
  });
  const s = created.cardId;
  assert.deepEqual(f.writes.map(entry => entry.cardId), [s]);
  const evidenceA = f.localEvidenceIds('primary', s);
  assert.equal(evidenceA.length, 1);

  const obsB = await f.commit({
    operations: [{
      action: 'observe',
      target: {domain: 'personal', cardId: s},
      evidence: [{kind: 'user', quote: quoteB}],
    }],
    summary: 'append evidence B online',
  });
  assert.equal(obsB.items[0].remote, 'committed');
  assert.deepEqual(f.writes.map(entry => entry.cardId), [s, s]);
  assert.deepEqual(f.localEvidenceIds('primary', s).length, 2);

  await f.toggleSharing({on: false});
  f.clearWire();
  const obsC = await f.commit({
    operations: [{
      action: 'observe',
      target: {domain: 'personal', cardId: s},
      evidence: [{kind: 'user', quote: quoteC}],
    }],
    summary: 'append evidence C while sharing is off',
  });
  assert.deepEqual(f.writes, []);

  await f.toggleSharing({on: true});
  assert.deepEqual(f.writes, []);

  const localEvidences = f.localEvidences('primary', s);
  assert.deepEqual(sorted(localEvidences.map(entry => entry.evidenceId)), f.localEvidenceIds('primary', s));
  assert.equal(localEvidences.length, 3);
  const evidenceByLetter = Object.fromEntries(localEvidences.map(entry => [
    entry.excerpt.match(/evidence ([ABC])/)[1],
    entry.evidenceId,
  ]));
  assert.deepEqual(sorted(localEvidences.map(entry => entry.evidenceId)), sorted(Object.values(evidenceByLetter)));
  const evidenceC = evidenceByLetter.C;

  // The same account on another device adds D to the shared card at the real server.
  const otherDevice = f.teamClient('A', f.tokens.A);
  await otherDevice.execute({
    operationId: 'op-i3-seed-d',
    action: 'observe',
    cardId: s,
    payload: {
      evidence: [{
        evidenceId: 'ev-i3-D',
        sourceKind: 'user_assertion',
        observedAt: 1_700_000_000_000,
        excerpt: 'I3 evidence D: node orbitkeyword delta',
      }],
    },
  });
  const serverBefore = (await f.serverDetail('A', s)).card.evidence.map(entry => entry.evidenceId);
  assert.equal(serverBefore.length, 3);
  assert.deepEqual(sorted(serverBefore), sorted([evidenceByLetter.A, evidenceByLetter.B, 'ev-i3-D']));
  f.clearWire();

  const merged = await f.read(s, {domain: 'personal'});
  assert.deepEqual(f.idsOf(merged.items), [s]);
  const mergedEvidence = sorted(merged.items[0].evidence.map(entry => entry.evidenceId));
  assert.deepEqual(mergedEvidence, sorted([...localEvidences.map(entry => entry.evidenceId), 'ev-i3-D']));
  assert.equal(mergedEvidence.length, 4);
  assert.equal(merged.items[0].evidence.find(entry => entry.evidenceId === 'ev-i3-D').ref, null);
  assert.equal(f.writes.length, 0);
  assert.deepEqual(
    sorted((await f.serverDetail('A', s)).card.evidence.map(entry => entry.evidenceId)),
    sorted(serverBefore),
  );

  await f.advance(60000);
  assert.deepEqual(f.writes.map(entry => entry.cardId), [s]);
  assert.equal(f.writes[0].action, 'observe');
  assert.equal(f.writes[0].operationId, obsC.items[0].operationId);
  assert.deepEqual(f.writes[0].input.payload.evidence.map(entry => entry.evidenceId), [evidenceC]);
  assert.deepEqual(
    sorted((await f.serverDetail('A', s)).card.evidence.map(entry => entry.evidenceId)),
    sorted([...serverBefore, evidenceC]),
  );
  assert.equal(f.writes[0].input.payload.evidence.some(entry => entry.evidenceId === evidenceByLetter.B), false);
  assert.equal(f.writes[0].input.payload.evidence.some(entry => entry.evidenceId === 'ev-i3-D'), false);

  f.clearWire();
  await f.read(s);
  await f.advance(10_000_000);
  assert.deepEqual(f.writes, []);
});

test('personal-links-stay-local-while-shareable-links-sync', async t => {
  const f = await teamScenario(t);
  await f.toggleSharing({on: true, reload: true});
  f.clearWire();
  const from = (await f.createCard({
    title: 'node shareable link origin',
    content: 'Shareable card that links to another card.',
  })).cardId;
  const to = (await f.createCard({
    title: 'node shareable link target',
    content: 'Shareable card at the other relation endpoint.',
  })).cardId;
  f.clearWire();

  const sharedLink = await f.commit({
    operations: [{
      action: 'link',
      from: {domain: 'personal', cardId: from},
      to: {domain: 'personal', cardId: to},
      description: 'Both endpoints are shareable so this relation syncs.',
    }],
    summary: 'link two shareable cards',
  });
  const sharedRelationId = sharedLink.items[0].entityId;
  assert.equal(sharedLink.items[0].remote, 'committed');
  assert.deepEqual(f.writes.map(entry => entry.action), ['link']);
  assert.deepEqual(
    (await f.serverDetail('A', from)).card.relations.map(entry => entry.relationId),
    [sharedRelationId],
  );
  assert.deepEqual(await f.serverIds('A'), [from, to].sort());

  f.clearWire();
  const personal = (await f.createCard({
    shareScope: 'personal',
    title: 'personal link endpoint',
    content: 'This card and any relation touching it stay local.',
  })).cardId;
  assert.deepEqual(f.writes, []);
  const privateLink = await f.commit({
    operations: [{
      action: 'link',
      from: {domain: 'personal', cardId: from},
      to: {domain: 'personal', cardId: personal},
      description: 'A personal endpoint must never be uploaded by a relation.',
    }],
    summary: 'link a shareable card to a personal card',
  });
  const privateRelationId = privateLink.items[0].entityId;
  assert.deepEqual(f.writes, []);

  const localRelations = f.localRelationIds('primary');
  assert.deepEqual(localRelations, sorted([sharedRelationId, privateRelationId]));
  const serverRelations = (await f.serverDetail('A', from)).card.relations.map(entry => entry.relationId);
  assert.deepEqual(serverRelations, [sharedRelationId]);
  assert.equal(serverRelations.includes(privateRelationId), false);
  assert.deepEqual(await f.serverIds('A'), [from, to].sort());
  assert.equal(f.localCardIds('primary').includes(personal), true);

  const page = await f.read(from);
  assert.deepEqual(f.idsOf(page.items), [from]);
  assert.deepEqual(
    sorted(page.items[0].relations.map(entry => entry.relationId)),
    sorted([sharedRelationId, privateRelationId]),
  );
  assert.deepEqual(f.writes, []);
});

test('remote-only-other-and-device-cards-append-without-local-copy', async t => {
  const f = await teamScenario(t);
  await f.toggleSharing({on: true, clients: ['primary', 'device'], reload: true});
  f.clearWire();

  const otherId = 'card-i3-other-person-1';
  const otherPerson = f.teamClient('A', f.tokens.B);
  await otherPerson.execute({
    operationId: 'op-i3-other-add',
    action: 'add',
    cardId: otherId,
    payload: {
      card: {
        shareScope: 'shareable',
        kind: 'fact',
        title: 'node other-person remote fact',
        content: 'Only on the team server, authored by another person.',
        applicability: 'I3 team',
        sourceType: 'agent_observation',
        createdAt: f.clock.now(),
      },
      evidence: [{
        evidenceId: 'ev-i3-other-1',
        sourceKind: 'user_assertion',
        observedAt: f.clock.now(),
        excerpt: 'Other person evidence.',
      }],
    },
  });
  const deviceCard = await f.createCard({
    client: 'device',
    title: 'node device-only remote fact',
    content: 'Created on my other device with a separate local library.',
    evidence: [{kind: 'user', quote: f.device.openQuote}],
  });
  assert.deepEqual(await f.serverIds('A'), [otherId, deviceCard.cardId].sort());
  assert.deepEqual(f.localCardIds('primary'), []);
  f.clearWire();

  const found = await f.search('node', {client: 'primary', domain: 'team', limit: 10});
  assert.deepEqual(f.idsOf(found.items), [otherId, deviceCard.cardId].sort());
  assert.equal(found.items.find(entry => entry.cardId === otherId).isMine, false);
  assert.equal(found.items.find(entry => entry.cardId === deviceCard.cardId).isMine, true);
  assert.deepEqual(f.localCardIds('primary'), []);

  const beforeOther = sorted((await f.serverDetail('A', otherId)).card.evidence.map(entry => entry.evidenceId));
  const beforeDevice = sorted((await f.serverDetail('A', deviceCard.cardId)).card.evidence.map(entry => entry.evidenceId));
  f.clearWire();
  const receipt = await f.commit({
    operations: [
      {
        action: 'observe',
        target: {domain: 'team', cardId: otherId},
        evidence: [{kind: 'user', quote: f.primary.openQuote}],
      },
      {
        action: 'observe',
        target: {domain: 'team', cardId: deviceCard.cardId},
        evidence: [{kind: 'user', quote: f.primary.openQuote}],
      },
    ],
    summary: 'append only to remote-only cards',
  });
  assert.deepEqual(
    receipt.items.map(item => [item.local, item.remote]),
    [['not_applicable', 'committed'], ['not_applicable', 'committed']],
  );
  assert.deepEqual(
    f.writes.map(entry => [entry.action, entry.cardId]),
    [['observe', otherId], ['observe', deviceCard.cardId]],
  );
  assert.deepEqual(f.localCardIds('primary'), []);
  for (const table of ['cards', 'evidence', 'card_evidence', 'feedbacks', 'feedback_evidence']) {
    assert.equal(f.localCount('primary', table), 0, `${table} must have no local copy`);
  }

  const afterOther = sorted((await f.serverDetail('A', otherId)).card.evidence.map(entry => entry.evidenceId));
  const afterDevice = sorted((await f.serverDetail('A', deviceCard.cardId)).card.evidence.map(entry => entry.evidenceId));
  assert.equal(afterOther.length, beforeOther.length + 1);
  assert.equal(afterDevice.length, beforeDevice.length + 1);
  assert.deepEqual(afterOther.filter(id => beforeOther.includes(id)), beforeOther);
  assert.deepEqual(afterDevice.filter(id => beforeDevice.includes(id)), beforeDevice);

  const readOther = await f.read(otherId, {client: 'primary', domain: 'team'});
  const readDevice = await f.read(deviceCard.cardId, {client: 'primary', domain: 'team'});
  assert.deepEqual(f.idsOf(readOther.items), [otherId]);
  assert.deepEqual(f.idsOf(readDevice.items), [deviceCard.cardId]);
  assert.equal(readOther.items[0].evidence.some(entry => entry.excerpt === f.primary.openQuote), true);
  assert.equal(readDevice.items[0].evidence.some(entry => entry.excerpt === f.primary.openQuote), true);
  assert.deepEqual(f.localCardIds('primary'), []);
  assert.equal(f.localCount('primary', 'cards'), 0);
});

test('global-block-suppresses-every-recall-entry-with-positive-controls', async t => {
  const f = await teamScenario(t);
  await f.toggleSharing({on: true, reload: true});
  f.clearWire();

  const bound = await f.bindCompletedUser('primary');
  assert.ok(bound.ref);
  const sourceSeed = await f.createCard({
    grant: bound.grant,
    title: 'node orbitkeyword blocked target',
    content: 'Blocked target content must never come back',
    evidence: [{kind: 'user', quote: f.primary.openQuote}, {kind: 'known', ref: bound.ref}],
  });
  const blocked = sourceSeed.cardId;
  const linked = (await f.createCard({
    title: 'node orbitkeyword linked companion',
    content: 'Linked companion stays available after the target is blocked.',
  })).cardId;
  const extra = (await f.createCard({
    title: 'node orbitkeyword extra search row',
    content: 'Extra search row used for cursor pagination.',
  })).cardId;
  assert.deepEqual(await f.serverIds('A'), [blocked, linked, extra].sort());

  const preBlocked = await f.read(blocked);
  assert.deepEqual(f.idsOf(preBlocked.items), [blocked]);
  const sourceRef = preBlocked.items[0].evidence
    .find(entry => entry.ref && entry.excerpt.includes('completed-turn evidence'))?.ref;
  assert.ok(sourceRef, 'expected a completed-turn evidence sourceRef');
  const evidenceBeforeBlock = f.localEvidenceIds('primary', blocked);
  assert.equal(evidenceBeforeBlock.length, 2);

  const linkedReceipt = await f.commit({
    operations: [{
      action: 'link',
      from: {domain: 'personal', cardId: blocked},
      to: {domain: 'personal', cardId: linked},
      description: 'Blocked target points at the linked companion.',
    }],
    summary: 'link the blocked target to its companion',
  });
  const relationId = linkedReceipt.items[0].entityId;
  assert.equal(linkedReceipt.items[0].remote, 'committed');
  assert.deepEqual(
    (await f.serverDetail('A', blocked)).card.relations.map(entry => entry.relationId),
    [relationId],
  );

  // Non-empty positive controls: every entry returns the target before the global block.
  const lexicalBefore = await f.search('orbitkeyword', {domain: 'personal', limit: 10});
  assert.deepEqual(f.idsOf(lexicalBefore.items), [blocked, linked, extra].sort());
  assert.equal(lexicalBefore.items.some(entry => entry.cardId === blocked), true);

  const vectorBefore = await f.search('node', {domain: 'team', limit: 10});
  assert.deepEqual(f.idsOf(vectorBefore.items), [blocked, linked, extra].sort());
  assert.equal(vectorBefore.items.some(entry => entry.cardId === blocked), true);

  const linkedBefore = await f.read(linked);
  assert.deepEqual(
    linkedBefore.items[0].relations.map(entry => entry.relationId),
    [relationId],
  );

  const sourceBefore = await f.source(sourceRef, {cardId: blocked});
  assert.match(JSON.stringify(sourceBefore), /primary completed-turn evidence/);

  const prefetchBefore = await f.search('node', {domain: 'both', limit: 10, view: 'summary'});
  assert.deepEqual(f.idsOf(prefetchBefore.items), [blocked, linked, extra].sort());

  const attemptsBefore = await f.listWrites('primary');
  assert.equal(attemptEntityIds(attemptsBefore).includes(blocked), true);
  assert.equal(JSON.stringify(attemptsBefore).includes('Blocked target content must never come back'), true);

  await f.checkVisible([{domain: 'team', cardId: blocked}], {client: 'primary'});

  // Make the blocked card itself span more than one detail page so an old page
  // cursor binds a non-empty continuation before the human block.
  const largeEvidence = [];
  for (let index = 0; index < 10; index++) {
    const quote = `I3 cursor filler evidence ${index} ${'x'.repeat(1900)}`;
    f.appendUser('primary', quote);
    largeEvidence.push({kind: 'user', quote});
  }
  const enlarged = await f.commit({
    operations: [{
      action: 'observe',
      target: {domain: 'personal', cardId: blocked},
      evidence: largeEvidence,
    }],
    summary: 'append large evidence to force detail pagination',
  });
  assert.equal(enlarged.items[0].remote, 'committed');
  const pageBefore = await f.read(blocked);
  assert.deepEqual(f.idsOf(pageBefore.items), [blocked]);
  assert.ok(pageBefore.nextCursor);
  const pageAfterCursor = await f.read(blocked, {cursor: pageBefore.nextCursor});
  assert.ok(pageAfterCursor.items.length > 0);
  assert.equal(pageAfterCursor.items[0].cardId, blocked);

  // Human global block at the real team server, then one ordinary read learns it.
  await f.blockRemote(blocked, {server: 'A'});
  const blockedAfter = await f.read(blocked);
  assert.deepEqual(blockedAfter.items, []);

  const lexicalAfter = await f.search('orbitkeyword', {domain: 'personal', limit: 10});
  assert.deepEqual(f.idsOf(lexicalAfter.items), [linked, extra].sort());
  const vectorAfter = await f.search('node', {domain: 'team', limit: 10});
  assert.deepEqual(vectorAfter.items.map(entry => entry.cardId).sort(), [linked, extra].sort());
  const blockedTeamDetail = await f.read(blocked, {domain: 'team'});
  assert.deepEqual(blockedTeamDetail.items, []);

  const linkedAfter = await f.read(linked);
  assert.deepEqual(f.idsOf(linkedAfter.items), [linked]);
  assert.deepEqual(linkedAfter.items[0].relations, []);

  await assert.rejects(() => f.source(sourceRef, {cardId: blocked}), {code: 'blocked'});
  const prefetchAfter = await f.search('node', {domain: 'both', limit: 10, view: 'summary'});
  assert.deepEqual(f.idsOf(prefetchAfter.items), [linked, extra].sort());

  const attemptsAfter = await f.listWrites('primary');
  assert.equal(attemptEntityIds(attemptsAfter).includes(blocked), false);
  assert.equal(JSON.stringify(attemptsAfter).includes('Blocked target content must never come back'), false);

  await assert.rejects(() => f.checkVisible([{domain: 'team', cardId: blocked}], {client: 'primary'}), {code: 'blocked'});
  await assert.rejects(() => f.read(blocked, {cursor: pageBefore.nextCursor}), {code: 'blocked'});

  // Known blocked stays blocked with the network down.
  f.setOffline(true, {clients: ['primary']});
  f.clearWire();
  const blockedOffline = await f.read(blocked);
  assert.deepEqual(blockedOffline.items, []);
  assert.equal(f.statusIds.includes(blocked), false);
  await assert.rejects(() => f.source(sourceRef, {cardId: blocked}), {code: 'blocked'});
  await assert.rejects(() => f.checkVisible([{domain: 'team', cardId: blocked}], {client: 'primary'}), {code: 'blocked'});
  const attemptsOffline = await f.listWrites('primary');
  assert.equal(attemptEntityIds(attemptsOffline).includes(blocked), false);
  assert.equal(JSON.stringify(attemptsOffline).includes('Blocked target content must never come back'), false);

  // Unknown remote status keeps the remaining local cards usable while offline.
  const lexicalOffline = await f.search('orbitkeyword', {domain: 'personal', limit: 10});
  assert.deepEqual(f.idsOf(lexicalOffline.items), [linked, extra].sort());
  assert.equal(lexicalOffline.items.length > 0, true);
  assert.equal(lexicalOffline.incomplete, true);
  const linkedOffline = await f.read(linked);
  assert.deepEqual(f.idsOf(linkedOffline.items), [linked]);
  assert.equal(linkedOffline.items[0].content, 'Linked companion stays available after the target is blocked.');
  assert.equal(linkedOffline.incomplete, true);
});
