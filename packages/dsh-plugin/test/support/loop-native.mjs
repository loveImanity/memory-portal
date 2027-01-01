import assert from 'node:assert/strict';
import test from 'node:test';
import {withNative} from './learning-native.mjs';

function textStream(text, usage = {inputTokens: 12, outputTokens: 6}) {
  return async function* () {
    yield {type: 'block-start', index: 0, blockType: 'text'};
    yield {type: 'text-delta', index: 0, text};
    yield {type: 'block-end', index: 0, block: {type: 'text', text}};
    if (usage !== null) yield {type: 'usage', usage};
    yield {type: 'finish', reason: {kind: 'stop'}};
  };
}

function toolStream(calls, usage) {
  return async function* () {
    for (let i = 0; i < calls.length; i += 1) {
      const call = calls[i];
      const args = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {});
      yield {type: 'block-start', index: i, blockType: 'tool-call'};
      yield {type: 'tool-call-delta', index: i, id: call.id, name: call.name, argumentsDelta: args};
      yield {type: 'block-end', index: i, block: {type: 'tool-call', id: call.id, name: call.name, arguments: args}};
    }
    if (usage !== undefined && usage !== null) {
      yield {type: 'usage', usage};
    }
    yield {type: 'finish', reason: {kind: 'tool-calls'}};
  };
}

function lastToolText(messages) {
  const toolMsg = [...(messages ?? [])].reverse().find(m => m?.role === 'tool');
  if (!toolMsg) return '';
  if (typeof toolMsg.content === 'string') return toolMsg.content;
  if (Array.isArray(toolMsg.content)) {
    return toolMsg.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
  }
  return '';
}

for (const maxContextChars of [24000, 2400]) {
  test(`native first request keeps each final step, including background, within ${maxContextChars} chars`, {timeout: 30000}, async t => {
    const requests = [];
    let round = 0;
    let awaitingTool = false;
    async function* stream(options) {
      if (options.tools?.some(tool => tool.name === 'submit_review')) {
        requests.push(structuredClone(options.messages));
        yield* toolStream([{id: 'done', name: 'submit_review', arguments: {operations: [], summary: 'ok'}}])();
      } else if (!awaitingTool) {
        awaitingTool = true;
        const text = `DRAFT_${++round}: choose red. ` + 'x'.repeat(5000);
        yield {type: 'block-start', index: 0, blockType: 'text'};
        yield {type: 'text-delta', index: 0, text};
        yield {type: 'block-end', index: 0, block: {type: 'text', text}};
        for await (const chunk of toolStream([{id: `probe-${round}`, name: 'synthetic_probe'}])()) {
          yield chunk.index === undefined ? chunk : {...chunk, index: 1};
        }
      } else {
        awaitingTool = false;
        yield* textStream(`FINAL_${round}: choose blue.`)();
      }
    }
    await withNative(t, {stream, config: {activeLearning: {enabled: false}, review: {enabled: false, maxContextChars}}}, async ({ctx, send, call, workspaceId, session}) => {
      const {defineTool} = await import('@deepseek-ai/dsh-tools');
      const unregister = ctx.tools.register(defineTool({
        name: 'synthetic_probe', description: 'Synthetic probe.', parameters: {},
        output: {schema: {type: 'string'}, render: (_args, value) => [{type: 'text', text: value}]},
        execute: async () => 'PROBE_OUTPUT',
      }));
      try {
        for (const name of ['background', 'one', 'two']) await send(`Choose a colour for ${name}.`);
      } finally { unregister(); }
      await ctx.sessions.flush(session);
      const preview = await call('/memory-portal-history', 'history-read', {
        workspaceKey: workspaceId, operation: 'history-preview', input: {sessionId: session.id, limit: 10},
      });
      assert.equal(preview.ok, true);
      const turns = preview.value.value.turns.slice(1).map(({turn, startSeq, throughSeq}) => ({turn, startSeq, throughSeq}));
      assert.equal(turns.length, 2);
      const res = await call('/memory-portal-history', 'history-write', {
        workspaceKey: workspaceId, operation: 'history-distill', input: {sessionId: session.id, turns, redo: false},
        expectedRevision: preview.value.revision, confirmed: true,
      });
      assert.equal(res.value?.task?.state, 'succeeded', JSON.stringify(res));
      assert.equal(requests.length, 1);
      assert.equal(/DRAFT_|PROBE_OUTPUT/.test(JSON.stringify(requests)), false);
      const text = requests[0].find(m => m.role === 'user').content[0].text;
      const {input} = JSON.parse(text.slice(text.indexOf('{')));
      assert.equal(input.tools.length, 2);
      assert.deepEqual(input.turns.map(turn => turn.turnRef), ['S1', 'S2']);
      const replies = [...input.background, ...input.turns].map(turn => turn.events.filter(e => e.role === 'assistant'));
      assert.deepEqual(replies.map(list => list.map(e => e.text)), [1, 2, 3].map(n => [`FINAL_${n}: choose blue.`]));
      for (const [event] of replies) {
        assert.match(event.ref, /^A\d+$/);
        assert.ok(event.at > 0);
      }
    });
  });
}

test('native manual review: real installReview, same-turn foreground receipts, cross-session evidence, empty submit, unknown tokens, and clean close', {timeout: 30000}, async t => {
  let capturedPorts = null;
  let reviewMode = 'empty';
  let reviewStep = 0;
  let shareableCardId = null;
  let personalCardId = null;
  let secondSessionId = 'portal-history-evidence-session';
  let foregroundWriteDone = false;

  const stream = async function* (llmOptions) {
    const isReview = Array.isArray(llmOptions.tools) && llmOptions.tools.some(tool => tool.name === 'submit_review');
    if (!isReview) {
      if (!foregroundWriteDone && llmOptions.messages?.some(m => JSON.stringify(m).includes('SEED_FG_RECEIPTS'))) {
        foregroundWriteDone = true;
        yield* toolStream([{id: 'fg-seed-call', name: 'synthetic_fg_commit', arguments: {}}], {inputTokens: 10, outputTokens: 5})();
        return;
      }
      yield* textStream('Recorded foreground context.', {inputTokens: 10, outputTokens: 5})();
      return;
    }

    reviewStep += 1;
    if (reviewMode === 'empty') {
      // Intentionally omit usage chunk so Task.stats records inputTokens: null, outputTokens: null (never 0).
      yield* toolStream([{
        id: 'submit-empty-native',
        name: 'submit_review',
        arguments: {operations: [], summary: 'Foreground writes already capture everything needed.'},
      }], null)();
      return;
    }

    if (reviewStep === 1) {
      yield* toolStream([{
        id: 'search-history-native',
        name: 'search_history',
        arguments: {query: 'ALPHA_CROSS_REF'},
      }], {inputTokens: 40, outputTokens: 12})();
      return;
    }
    if (reviewStep === 2) {
      const hitText = lastToolText(llmOptions.messages);
      const parsed = JSON.parse(hitText);
      const hit = parsed.items?.[0];
      assert.ok(hit && typeof hit.ref === 'string', `expected cross-session history ref in ${hitText}`);
      yield* toolStream([{
        id: 'read-turn-native',
        name: 'read_turn',
        arguments: {ref: hit.ref},
      }], {inputTokens: 50, outputTokens: 15})();
      return;
    }
    // Step 3: combine cross-session evidence ref with foreground card feedback + new personal card.
    const evText = lastToolText(llmOptions.messages);
    const evJson = JSON.parse(evText);
    const crossUserRef = (evJson.items ?? evJson.events ?? []).find(item => item.role === 'user')?.ref;
    assert.ok(crossUserRef, `expected user event ref in ${evText}`);
    const initialRaw = llmOptions.messages.find(m => m.role === 'user')?.content?.[0]?.text ?? '{}';
    const initialJson = JSON.parse(initialRaw.slice(initialRaw.indexOf('{')));
    const taskInput = initialJson.input ?? initialJson;
    const taskAnchorRef = (taskInput.turns?.[0]?.events ?? []).find(ev => ev.role === 'tool' || ev.role === 'assistant')?.ref;
    assert.ok(taskAnchorRef, `expected task tool/assistant ref in ${JSON.stringify(taskInput.turns)}`);
    const writtenRef = (taskInput.cardRefs ?? []).find(entry => entry.cardId === shareableCardId)?.ref;
    assert.ok(writtenRef, `expected written cardRef for ${shareableCardId} in ${JSON.stringify(taskInput.cardRefs)}`);
    yield* toolStream([{
      id: 'submit-rich-native',
      name: 'submit_review',
      arguments: {
        operations: [
          {
            action: 'feedback',
            target: writtenRef,
            verdict: 'support',
            basis: 'user',
            comment: 'Corroborated by cross-session history evidence.',
            evidence: [taskAnchorRef, crossUserRef],
          },
          {
            action: 'add',
            shareScope: 'personal',
            kind: 'fact',
            title: 'Cross-session verified retry note',
            content: 'Use offline deterministic tests confirmed across sessions.',
            applicability: 'Local native verification.',
            sourceType: 'agent_observation',
            evidence: [taskAnchorRef, crossUserRef],
          },
        ],
        summary: 'Added cross-session corroborating feedback and personal note.',
      },
    }], {inputTokens: 60, outputTokens: 20})();
  };

  await withNative(t, {
    stream,
    config: {activeLearning: {enabled: true}, review: {enabled: false}},
    // Capture live F ports without installing B (active-learning stays empty).
    installActiveLearning: (_ctx, ports) => {
      capturedPorts = ports;
      return {available: false, close: async () => {}};
    },
  }, async ({ctx, agent, call, send, dir, workspaceId, session}) => {
    assert.ok(capturedPorts, 'expected runtime ports captured');

    // Register a test-only tool to invoke F's real write API inside a genuine open foreground turn.
    const {defineTool} = await import('@deepseek-ai/dsh-tools');
    const unregister = ctx.tools.register(defineTool({
      name: 'synthetic_fg_commit',
      description: 'Seed same-turn shareable and personal foreground receipts.',
      parameters: {},
      output: {schema: {type: 'string'}, render: (_args, value) => [{type: 'text', text: value}]},
      async execute(_args, exec) {
        const front = capturedPorts.authorize({purpose: 'foreground', exec: {agent: exec.agent, signal: exec.signal}});
        const key1 = {
          kind: 'foreground',
          sessionId: exec.agent.session.id,
          startSeq: front.startSeq,
          rootCallId: 'native-root-1',
          callId: 'native-fg-shareable',
        };
        capturedPorts.noteAttempt(front, key1, 'add');
        const r1 = await capturedPorts.commitLearning(front, {
          key: key1,
          report: {
            operations: [{
              action: 'add',
              shareScope: 'shareable',
              kind: 'fact',
              title: 'Use offline npm flag',
              content: 'Always keep npm_config_offline=true for local checks.',
              applicability: 'Workspace builds',
              sourceType: 'user_assertion',
              evidence: [{kind: 'user', quote: 'SEED_FG_RECEIPTS'}],
            }],
            summary: 'Foreground shareable write.',
          },
          settle: null,
        });
        shareableCardId = r1.items[0].cardId;

        const key2 = {
          kind: 'foreground',
          sessionId: exec.agent.session.id,
          startSeq: front.startSeq,
          rootCallId: 'native-root-2',
          callId: 'native-fg-personal',
        };
        capturedPorts.noteAttempt(front, key2, 'add');
        const r2 = await capturedPorts.commitLearning(front, {
          key: key2,
          report: {
            operations: [{
              action: 'add',
              shareScope: 'personal',
              kind: 'preference',
              title: 'Prefer concise diffs',
              content: 'Keep test diffs minimal and readable.',
              applicability: 'Reviews',
              sourceType: 'user_assertion',
              evidence: [{kind: 'user', quote: 'SEED_FG_RECEIPTS'}],
            }],
            summary: 'Foreground personal write.',
          },
          settle: null,
        });
        personalCardId = r2.items[0].cardId;
        return JSON.stringify({ok: true, shareableCardId, personalCardId});
      },
    }));
    t.after(() => { if (typeof unregister === 'function') unregister(); });

    // Create a second real persisted session in the same workspace for cross-session evidence.
    const reg = ctx.get('workspaceRegistry');
    reg.list = () => [{
      id: 'synthetic-native',
      path: dir,
      title: 'Synthetic workspace',
      sessionIds: [session.id, secondSessionId],
    }];
    const {agent: secondAgent} = await ctx.agents.create({
      sessionId: secondSessionId,
      meta: {cwd: dir},
      agentOptions: {provider: 'portal-fixture', model: 'fixture-chat'},
    });
    secondAgent.followup({
      id: 'cross-session-u1',
      role: 'user',
      content: [{type: 'text', text: 'ALPHA_CROSS_REF: Always keep npm_config_offline=true and run deterministic tests.'}],
      source: {kind: 'user'},
    });
    await secondAgent.whenIdle();

    // Primary session turn 1: triggers same-turn shareable + personal foreground receipts.
    await send('SEED_FG_RECEIPTS: Always keep npm_config_offline=true and keep diffs minimal.');
    await ctx.sessions?.flush?.(session);
    await ctx.sessions?.flush?.(secondAgent.session);
    assert.ok(shareableCardId && personalCardId);

    // 1. Preview through real owner RPC /memory-portal-history.
    const wsRes = await call('/memory-portal-history', 'history-workspaces', {});
    assert.equal(wsRes.ok, true, JSON.stringify(wsRes));
    assert.equal(wsRes.value.workspaces[0].key, workspaceId);

    const prev1 = await call('/memory-portal-history', 'history-read', {
      workspaceKey: workspaceId,
      operation: 'history-preview',
      input: {sessionId: session.id, limit: 10},
    });
    assert.equal(prev1.ok, true, JSON.stringify(prev1));
    const turn1 = prev1.value.value.turns[0];
    assert.ok(turn1, JSON.stringify(prev1));
    assert.equal(turn1.taskState, 'unreviewed');

    // 2. Manual review #1: legal empty submission (operations: []) with omitted usage (null tokens).
    reviewMode = 'empty';
    reviewStep = 0;
    const emptyRes = await call('/memory-portal-history', 'history-write', {
      workspaceKey: workspaceId,
      operation: 'history-distill',
      input: {sessionId: session.id, turns: [{turn: turn1.turn, startSeq: turn1.startSeq, throughSeq: turn1.throughSeq}], redo: false},
      expectedRevision: prev1.value.revision,
      confirmed: true,
    });
    assert.equal(emptyRes.ok, true, JSON.stringify(emptyRes));
    assert.equal(emptyRes.value.task.state, 'succeeded');
    assert.equal(emptyRes.value.task.stats.inputTokens, null);
    assert.equal(emptyRes.value.task.stats.outputTokens, null);
    assert.equal(emptyRes.value.task.stats.reviewedWrites, 2);
    assert.equal(emptyRes.value.task.stats.added, 0);

    // 3. Manual review #2 (redo: true): cross-session corroborating evidence + feedback + new personal card.
    const prev2 = await call('/memory-portal-history', 'history-read', {
      workspaceKey: workspaceId,
      operation: 'history-preview',
      input: {sessionId: session.id, limit: 10},
    });
    assert.equal(prev2.ok, true, JSON.stringify(prev2));
    assert.equal(prev2.value.value.turns[0].taskState, 'succeeded');

    reviewMode = 'rich';
    reviewStep = 0;
    const richRes = await call('/memory-portal-history', 'history-write', {
      workspaceKey: workspaceId,
      operation: 'history-distill',
      input: {sessionId: session.id, turns: [{turn: turn1.turn, startSeq: turn1.startSeq, throughSeq: turn1.throughSeq}], redo: true},
      expectedRevision: prev2.value.revision,
      confirmed: true,
    });
    assert.equal(richRes.ok, true, JSON.stringify(richRes));
    assert.equal(richRes.value.task.state, 'succeeded', JSON.stringify(richRes));
    assert.equal(richRes.value.task.redo, true);
    assert.equal(richRes.value.task.stats.modelCalls, 3);
    assert.equal(richRes.value.task.stats.toolCalls, 3);
    assert.equal(richRes.value.task.stats.inputTokens, 150);
    assert.equal(richRes.value.task.stats.outputTokens, 47);
    assert.equal(richRes.value.task.stats.reviewedWrites, 2);
    assert.equal(richRes.value.task.stats.feedbacks, 1);
    assert.equal(richRes.value.task.stats.added, 1);

    // 4. Query TaskPage back through real owner RPC /memory-portal-memory review-status.
    const statusRes = await call('/memory-portal-memory', 'review-status', {workspaceId, sessionId: session.id, limit: 10});
    assert.equal(statusRes.ok, true, JSON.stringify(statusRes));
    assert.equal(statusRes.value.items.length, 2);
    const byId = new Map(statusRes.value.items.map(item => [item.taskId, item]));
    const emptyTask = byId.get(emptyRes.value.task.taskId);
    const richTask = byId.get(richRes.value.task.taskId);
    assert.equal(emptyTask.stats.inputTokens, null);
    assert.equal(emptyTask.stats.outputTokens, null);
    assert.equal(richTask.stats.inputTokens, 150);
    assert.equal(richTask.stats.outputTokens, 47);
    assert.equal(richTask.stats.feedbacks, 1);
    assert.equal(richTask.stats.added, 1);
  });
});

test('native dual-off: activeLearning.enabled=false and review.enabled=false still allow confirmed manual review with zero external requests', {timeout: 30000}, async t => {
  const stream = async function* (llmOptions) {
    const isReview = Array.isArray(llmOptions.tools) && llmOptions.tools.some(tool => tool.name === 'submit_review');
    if (!isReview) {
      yield* textStream('Foreground reply with learning off.', {inputTokens: 8, outputTokens: 4})();
      return;
    }
    yield* toolStream([{
      id: 'submit-dual-off',
      name: 'submit_review',
      arguments: {operations: [], summary: 'Manual review allowed when both switches are off.'},
    }], null)();
  };

  await withNative(t, {
    stream,
    config: {activeLearning: {enabled: false}, review: {enabled: false}},
  }, async ({ctx, call, send, workspaceId, session, wire}) => {
    await send('Dual-off foreground turn.');
    await ctx.sessions?.flush?.(session);
    const initialStatus = await call('/memory-portal-memory', 'review-status', {workspaceId});
    assert.equal(initialStatus.ok, true, JSON.stringify(initialStatus));
    assert.equal(initialStatus.value.items.length, 0);

    const prev = await call('/memory-portal-history', 'history-read', {
      workspaceKey: workspaceId,
      operation: 'history-preview',
      input: {sessionId: session.id, limit: 10},
    });
    assert.equal(prev.ok, true, JSON.stringify(prev));
    const turn = prev.value.value.turns[0];
    assert.ok(turn, JSON.stringify({prev, events: session.snapshotEvents?.(0)}));

    const done = await call('/memory-portal-history', 'history-write', {
      workspaceKey: workspaceId,
      operation: 'history-distill',
      input: {sessionId: session.id, turns: [{turn: turn.turn, startSeq: turn.startSeq, throughSeq: turn.throughSeq}], redo: false},
      expectedRevision: prev.value.revision,
      confirmed: true,
    });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.value.task.state, 'succeeded');
    assert.equal(done.value.task.trigger, 'manual');
    assert.equal(done.value.task.stats.inputTokens, null);
    assert.equal(done.value.task.stats.outputTokens, null);

    const afterStatus = await call('/memory-portal-memory', 'review-status', {workspaceId});
    assert.equal(afterStatus.ok, true);
    assert.equal(afterStatus.value.items.length, 1);
    assert.equal(afterStatus.value.items[0].taskId, done.value.task.taskId);
    assert.ok(Array.isArray(wire));
  });
});
