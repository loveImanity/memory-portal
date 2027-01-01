import assert from 'node:assert/strict';
import test from 'node:test';
import {parseReport} from '../src/learning/operations.mjs';
import {reviewTask} from '../src/review-agent/loop.mjs';
import {formatInitialMessage, reviewPrompt, SUBMIT_REVIEW_SCHEMA} from '../src/review-agent/prompt.mjs';
import {loopCase} from './support/loop-case.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

function toolMessagesIn(step) {
  return step.messages.filter(msg => msg.role === 'tool');
}

test('reserve-the-last-step: 28 reads then batch of 2 rejected as a whole, step 10 exposes submit_review only', async t => {
  const f = await loopCase(t, {script: '28-then-2-then-submit'});
  const done = await reviewTask(f.ctx, f.ports, f.g, f.task);

  assert.equal(done.state, 'succeeded');
  assert.equal(done.reason, null);
  assert.equal(f.steps.length, 10);
  assert.deepEqual(f.steps.at(-1).tools.map(x => x.name), ['submit_review']);
  assert.equal(f.executedReads, 28);
  assert.equal(f.commitCount, 1);
  assert.deepEqual(f.replyIds, f.callIdsInRequestOrder);
  assert.equal(f.replyIds.length, 30);

  // Step 9 received a penultimate-turn reminder and both rejected calls got error replies.
  const step9UserTexts = f.steps[8].messages
    .filter(msg => msg.role === 'user')
    .flatMap(msg => msg.content.map(block => block.text));
  assert.ok(step9UserTexts.some(txt => /iteration limit|submit_review/iu.test(txt)));

  const rejectedReplies = toolMessagesIn(f.steps[9]).slice(-2);
  assert.equal(rejectedReplies.length, 2);
  for (const reply of rejectedReplies) {
    assert.equal(reply.isError, true);
    const body = JSON.parse(reply.content[0].text);
    assert.equal(body.error.code, 'budget_exceeded');
  }

  assert.equal(done.stats.modelCalls, 10);
  assert.equal(done.stats.toolCalls, 29);
  assert.equal(done.stats.inputTokens, 100);
  assert.equal(done.stats.outputTokens, 50);
  assert.equal(done.stats.added, 0);
  assert.equal(done.stats.observed, 0);
  assert.equal(done.stats.feedbacks, 0);
  assert.equal(done.stats.relations, 0);
  assert.equal(f.finishCalls.length, 0);
  assert.ok(f.checkVisibleCalls.length >= 11);
});

test('out-of-order-results: concurrent read calls execute in parallel and reply in request order', async t => {
  const slowGate = deferred();
  const fastStarted = deferred();
  let callIndex = 0;

  const f = await loopCase(t, {
    script: [
      {
        calls: [
          {id: 'call-slow', name: 'search_memory', arguments: {query: 'slow-query', limit: 1}},
          {id: 'call-fast', name: 'search_memory', arguments: {query: 'fast-query', limit: 1}},
        ],
        usage: {inputTokens: 15, outputTokens: 7},
      },
      {
        calls: [{id: 'call-submit', name: 'submit_review', arguments: {operations: [], summary: 'Concurrent reads verified.'}}],
        usage: {inputTokens: 9, outputTokens: 4},
      },
    ],
    hooks: {
      async onRecall(run, _g, q) {
        const idx = callIndex++;
        if (q.query === 'slow-query') {
          await fastStarted.promise;
          await slowGate.promise;
          return run();
        }
        if (q.query === 'fast-query') {
          const res = await run();
          fastStarted.resolve(idx);
          // Let fast call finish before releasing slow call.
          setImmediate(() => slowGate.resolve());
          return res;
        }
        return run();
      },
    },
  });

  const done = await reviewTask(f.ctx, f.ports, f.g, f.task);
  assert.equal(done.state, 'succeeded');
  assert.equal(f.executedReads, 2);
  assert.equal(f.commitCount, 1);
  assert.deepEqual(f.replyIds, ['call-slow', 'call-fast']);
  assert.deepEqual(f.replyIds, f.callIdsInRequestOrder);
  assert.equal(done.stats.toolCalls, 3);
  assert.equal(done.stats.inputTokens, 24);
  assert.equal(done.stats.outputTokens, 11);
});

test('29-reads-then-submit: switches to submit-only mode immediately after 29 executed calls', async t => {
  const script = [];
  let seq = 1;
  for (let s = 1; s <= 6; s++) {
    const count = s <= 5 ? 5 : 4;
    script.push({
      calls: Array.from({length: count}, (_, i) => ({
        id: `r-${seq++}`,
        name: 'search_memory',
        arguments: {query: `q-${s}-${i}`, limit: 1},
      })),
    });
  }
  script.push({
    calls: [{
      id: `r-${seq++}`,
      name: 'submit_review',
      arguments: {operations: [], summary: 'Submitted using reserved 30th tool slot.'},
    }],
  });

  const f = await loopCase(t, {script});
  const done = await reviewTask(f.ctx, f.ports, f.g, f.task);

  assert.equal(done.state, 'succeeded');
  assert.equal(f.steps.length, 7);
  assert.deepEqual(f.steps[6].tools.map(x => x.name), ['submit_review']);
  assert.equal(f.executedReads, 29);
  assert.equal(f.commitCount, 1);
  assert.equal(done.stats.toolCalls, 30);
  assert.equal(done.stats.inputTokens, null);
  assert.equal(done.stats.outputTokens, null);
});

test('first-step-empty-submit: commits legal empty report in a single step', async t => {
  const f = await loopCase(t, {
    script: [{
      calls: [{
        id: 'submit-empty',
        name: 'submit_review',
        arguments: {operations: [], summary: 'Nothing durable found in turn 20.'},
      }],
      usage: {inputTokens: 40, outputTokens: 12},
    }],
  });

  const done = await reviewTask(f.ctx, f.ports, f.g, f.task);
  assert.equal(done.state, 'succeeded');
  assert.equal(f.steps.length, 1);
  assert.equal(f.executedReads, 0);
  assert.equal(f.commitCount, 1);
  assert.equal(done.stats.modelCalls, 1);
  assert.equal(done.stats.toolCalls, 1);
  assert.equal(done.stats.inputTokens, 40);
  assert.equal(done.stats.outputTokens, 12);
  assert.equal(done.stats.added, 0);
});

test('shareScope missing yields invalid_share_scope and model corrects with mixed personal + shareable batch', async t => {
  let userRef = null;
  const f = await loopCase(t, {
    script: [
      ({messages}) => {
        const text = messages[0].content[0].text;
        const json = JSON.parse(text.slice(text.indexOf('{')));
        userRef = json.input.turns[0].events.find(ev => ev.role === 'user').ref;
        return {
          calls: [{
            id: 'bad-submit',
            name: 'submit_review',
            arguments: {
              operations: [{
                action: 'add',
                kind: 'fact',
                title: 'Missing shareScope',
                content: 'This add omits shareScope on purpose.',
                applicability: 'Always',
                sourceType: 'user_assertion',
                evidence: [userRef],
              }],
              summary: 'Attempt missing shareScope.',
            },
          }],
          usage: {inputTokens: 20, outputTokens: 10},
        };
      },
      () => ({
        calls: [{
          id: 'good-submit',
          name: 'submit_review',
          arguments: {
            operations: [
              {
                action: 'add',
                shareScope: 'personal',
                kind: 'preference',
                title: 'Personal offline preference',
                content: 'Keep personal unit checks offline.',
                applicability: 'Local test runs',
                sourceType: 'user_assertion',
                evidence: [userRef],
              },
              {
                action: 'add',
                shareScope: 'shareable',
                kind: 'fact',
                title: 'Shared deterministic tests fact',
                content: 'Team tests must remain deterministic and offline.',
                applicability: 'Shared repository checks',
                sourceType: 'user_assertion',
                evidence: [userRef],
              },
            ],
            summary: 'Corrected batch with explicit personal and shareable scopes.',
          },
        }],
        usage: {inputTokens: 30, outputTokens: 15},
      }),
    ],
  });

  const done = await reviewTask(f.ctx, f.ports, f.g, f.task);
  assert.equal(done.state, 'succeeded');
  assert.equal(f.steps.length, 2);
  assert.equal(f.commitCount, 1);
  assert.ok(typeof userRef === 'string' && userRef.length > 0);

  const errReply = toolMessagesIn(f.steps[1])[0];
  assert.equal(errReply.isError, true);
  assert.equal(JSON.parse(errReply.content[0].text).error.code, 'invalid_share_scope');

  assert.equal(done.stats.modelCalls, 2);
  assert.equal(done.stats.toolCalls, 2);
  assert.equal(done.stats.added, 2);
  assert.equal(done.stats.inputTokens, 50);
  assert.equal(done.stats.outputTokens, 25);

  const cards = f.ledger.listCards(f.workspaceId, {includeBlocked: false});
  assert.deepEqual(cards.map(c => c.shareScope).sort(), ['personal', 'shareable']);

  // Also verify a correctable commitLearning error (invalid_source) feeds back via toolReply and recovers.
  let retryUserRef = null;
  const f2 = await loopCase(t, {
    turns: [19],
    script: [
      ({messages}) => {
        const text = messages[0].content[0].text;
        const json = JSON.parse(text.slice(text.indexOf('{')));
        retryUserRef = json.input.turns[0].events.find(ev => ev.role === 'user').ref;
        return {
          calls: [{
            id: 'bad-source',
            name: 'submit_review',
            arguments: {
              operations: [{
                action: 'add',
                shareScope: 'personal',
                kind: 'fact',
                title: 'Bad foreground selector',
                content: 'Uses foreground-only quote selector.',
                applicability: 'Review test',
                sourceType: 'user_assertion',
                evidence: [{kind: 'user', quote: 'In turn 19, keep tests deterministic and offline.'}],
              }],
              summary: 'Uses foreground selector.',
            },
          }],
          usage: {inputTokens: 8, outputTokens: 4},
        };
      },
      () => ({
        calls: [{
          id: 'fixed-source',
          name: 'submit_review',
          arguments: {
            operations: [{
              action: 'add',
              shareScope: 'personal',
              kind: 'fact',
              title: 'Fixed event handle',
              content: 'Uses task-issued event handle.',
              applicability: 'Review test',
              sourceType: 'user_assertion',
              evidence: [retryUserRef],
            }],
            summary: 'Fixed with event ref.',
          },
        }],
        usage: {inputTokens: 12, outputTokens: 6},
      }),
    ],
  });
  const done2 = await reviewTask(f2.ctx, f2.ports, f2.g, f2.task);
  assert.equal(done2.state, 'succeeded');
  assert.equal(f2.commitCount, 1);
  assert.equal(JSON.parse(toolMessagesIn(f2.steps[1])[0].content[0].text).error.code, 'invalid_source');
  assert.equal(done2.stats.toolCalls, 2);
  assert.equal(done2.stats.added, 1);
});

test('minimal budget maxIterations=1 maxToolCalls=1 exposes submit_review only and fails if invalid', async t => {
  const ok = await loopCase(t, {
    config: {review: {maxIterations: 1, maxToolCalls: 1}},
    script: [{
      calls: [{id: 'only-submit', name: 'submit_review', arguments: {operations: [], summary: 'Single-shot empty.'}}],
      usage: {inputTokens: 5, outputTokens: 3},
    }],
  });
  const okDone = await reviewTask(ok.ctx, ok.ports, ok.g, ok.task);
  assert.equal(okDone.state, 'succeeded');
  assert.deepEqual(ok.steps[0].tools.map(x => x.name), ['submit_review']);
  assert.equal(ok.commitCount, 1);
  assert.equal(okDone.stats.toolCalls, 1);

  const bad = await loopCase(t, {
    config: {review: {maxIterations: 1, maxToolCalls: 1}},
    script: [{
      calls: [{id: 'bad-only', name: 'submit_review', arguments: {operations: [], summary: ''}}],
    }],
  });
  const badDone = await reviewTask(bad.ctx, bad.ports, bad.g, bad.task);
  assert.equal(badDone.state, 'failed');
  assert.equal(badDone.reason, 'budget_exhausted');
  assert.equal(bad.commitCount, 0);
  assert.equal(badDone.stats.toolCalls, 1);
});

test('unified task deadline: 599999ms succeeds, 600000ms times out, and hung stream aborts on deadline', async t => {
  const ok = await loopCase(t, {
    script: [async () => {
      await ok.clock.advance(599_999);
      return {
        calls: [{id: 'just-in-time', name: 'submit_review', arguments: {operations: [], summary: 'Completed at 599999ms.'}}],
        usage: {inputTokens: 11, outputTokens: 6},
      };
    }],
  });
  const okDone = await reviewTask(ok.ctx, ok.ports, ok.g, ok.task);
  assert.equal(okDone.state, 'succeeded');
  assert.equal(ok.commitCount, 1);
  assert.equal(okDone.stats.elapsedMs, 599_999);

  const exact = await loopCase(t, {
    script: [async () => ({
      calls: [{id: 'too-late', name: 'submit_review', arguments: {operations: [], summary: 'Must not run.'}}],
    })],
  });
  await exact.clock.advance(600_000);
  const exactDone = await reviewTask(exact.ctx, exact.ports, exact.g, exact.task);
  assert.equal(exactDone.state, 'failed');
  assert.equal(exactDone.reason, 'timeout');
  assert.equal(exact.steps.length, 0);
  assert.equal(exact.commitCount, 0);
  assert.equal(exactDone.stats.modelCalls, 0);
  assert.equal(exactDone.stats.inputTokens, null);
  assert.equal(exactDone.stats.outputTokens, null);

  const hung = await loopCase(t, {
    script: [async () => {
      await new Promise(() => {});
    }],
  });
  const pending = reviewTask(hung.ctx, hung.ports, hung.g, hung.task);
  await new Promise(resolve => setImmediate(resolve));
  await hung.clock.advance(600_000);
  const hungDone = await pending;
  assert.equal(hungDone.state, 'failed');
  assert.equal(hungDone.reason, 'timeout');
  assert.equal(hung.commitCount, 0);
  assert.equal(hungDone.stats.inputTokens, null);
  assert.equal(hungDone.stats.outputTokens, null);
});

test('cancel during pending investigation tool call settles as interrupted without committing', async t => {
  const entered = deferred();
  const f = await loopCase(t, {
    script: [{
      calls: [{id: 'hang-read', name: 'search_memory', arguments: {query: 'hang', limit: 1}}],
      usage: {inputTokens: 12, outputTokens: 4},
    }],
    hooks: {
      async onRecall() {
        entered.resolve();
        await new Promise(() => {});
      },
    },
  });

  const pending = reviewTask(f.ctx, f.ports, f.g, f.task);
  await entered.promise;
  f.abort();
  const done = await pending;

  assert.equal(done.state, 'interrupted');
  assert.equal(done.reason, 'request_aborted');
  assert.equal(f.commitCount, 0);
  assert.equal(f.finishCalls.length, 1);
  assert.equal(f.finishCalls[0].state, 'interrupted');
});

test('hanging prepareCall ignoring signal settles promptly on deadline timeout and cancel without unhandled rejection', async t => {
  async function waitWithLimit(promise, label, ms = 500) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} stalled past ${ms}ms`)), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Case 1: deadline timeout while prepareCall ignores signal and later rejects.
  const lateTimeoutReject = deferred();
  const enteredTimeout = deferred();
  const fTimeout = await loopCase(t, {script: []});
  fTimeout.ctx.llm = {
    prepareCall() {
      enteredTimeout.resolve();
      return lateTimeoutReject.promise;
    },
  };
  const timeoutPending = reviewTask(fTimeout.ctx, fTimeout.ports, fTimeout.g, fTimeout.task);
  await enteredTimeout.promise;
  await fTimeout.clock.advance(600_000);
  const timeoutDone = await waitWithLimit(timeoutPending, 'prepareCall timeout');
  assert.equal(timeoutDone.state, 'failed');
  assert.equal(timeoutDone.reason, 'timeout');
  assert.equal(fTimeout.commitCount, 0);
  assert.equal(timeoutDone.stats.modelCalls, 1);
  assert.equal(timeoutDone.stats.inputTokens, null);
  assert.equal(timeoutDone.stats.outputTokens, null);
  // Reject the abandoned prepareCall promise after settlement to verify no unhandled rejection.
  lateTimeoutReject.reject(new Error('late adapter failure'));
  await new Promise(resolve => setImmediate(resolve));

  // Case 2: cancel while prepareCall ignores signal and later rejects.
  const lateCancelReject = deferred();
  const enteredCancel = deferred();
  const fCancel = await loopCase(t, {script: []});
  fCancel.ctx.llm = {
    prepareCall() {
      enteredCancel.resolve();
      return lateCancelReject.promise;
    },
  };
  const cancelPending = reviewTask(fCancel.ctx, fCancel.ports, fCancel.g, fCancel.task);
  await enteredCancel.promise;
  fCancel.abort();
  const cancelDone = await waitWithLimit(cancelPending, 'prepareCall cancel');
  assert.equal(cancelDone.state, 'interrupted');
  assert.equal(cancelDone.reason, 'request_aborted');
  assert.equal(fCancel.commitCount, 0);
  assert.equal(fCancel.finishCalls.length, 1);
  assert.equal(fCancel.finishCalls[0].state, 'interrupted');
  lateCancelReject.reject(new Error('late cancel adapter failure'));
  await new Promise(resolve => setImmediate(resolve));
});

test('mismatched tools, unknown tool, duplicate submit_review, submitOnly read, and plain text stop never commit', async t => {
  const f = await loopCase(t, {
    script: [
      {
        calls: [
          {id: 'mix-1', name: 'search_memory', arguments: {query: 'nope', limit: 1}},
          {id: 'mix-2', name: 'submit_review', arguments: {operations: [], summary: 'Mixed invalid.'}},
        ],
      },
      {
        calls: [
          {id: 'dup-1', name: 'submit_review', arguments: {operations: [], summary: 'First.'}},
          {id: 'dup-2', name: 'submit_review', arguments: {operations: [], summary: 'Second.'}},
        ],
      },
      {
        calls: [{id: 'unk-1', name: 'delete_everything', arguments: {all: true}}],
      },
      {
        text: 'Everything looks fine, no need to call a tool.',
        finish: 'stop',
      },
      {
        calls: [{id: 'final-ok', name: 'submit_review', arguments: {operations: [], summary: 'Valid final submit.'}}],
      },
    ],
  });

  const done = await reviewTask(f.ctx, f.ports, f.g, f.task);
  assert.equal(done.state, 'succeeded');
  assert.equal(f.steps.length, 5);
  assert.equal(f.executedReads, 0);
  assert.equal(f.commitCount, 1);
  // Only unknown tool (1) + final submit_review (1) executed; mixed/dup batches executed 0.
  assert.equal(done.stats.toolCalls, 2);

  assert.equal(JSON.parse(toolMessagesIn(f.steps[1])[0].content[0].text).error.code, 'invalid_operation');
  assert.equal(JSON.parse(toolMessagesIn(f.steps[1])[1].content[0].text).error.code, 'invalid_operation');
  assert.equal(JSON.parse(toolMessagesIn(f.steps[2])[2].content[0].text).error.code, 'invalid_operation');
  assert.equal(JSON.parse(toolMessagesIn(f.steps[3])[4].content[0].text).error.code, 'invalid_operation');

  // Exhausting iterations with plain text stop fails.
  const textOnly = await loopCase(t, {
    config: {review: {maxIterations: 2, maxToolCalls: 10}},
    script: [
      {text: 'plain 1', finish: 'stop'},
      {text: 'plain 2', finish: 'stop'},
    ],
  });
  const textDone = await reviewTask(textOnly.ctx, textOnly.ports, textOnly.g, textOnly.task);
  assert.equal(textDone.state, 'failed');
  assert.equal(textDone.reason, 'budget_exhausted');
  assert.equal(textOnly.commitCount, 0);

  // Requesting an investigation tool while in submitOnly mode is never executed and fails at budget limit.
  const badFinal = await loopCase(t, {
    config: {review: {maxIterations: 1, maxToolCalls: 1}},
    script: [{
      calls: [{id: 'illegal-read', name: 'search_memory', arguments: {query: 'forbidden', limit: 1}}],
    }],
  });
  const badFinalDone = await reviewTask(badFinal.ctx, badFinal.ports, badFinal.g, badFinal.task);
  assert.equal(badFinalDone.state, 'failed');
  assert.equal(badFinalDone.reason, 'budget_exhausted');
  assert.equal(badFinal.executedReads, 0);
  assert.equal(badFinal.commitCount, 0);
});

test('blocked exposed card stops before next model call and before commitLearning', async t => {
  const f = await loopCase(t, {
    turns: [19],
    script: [
      {
        calls: [{id: 'find-card', name: 'search_memory', arguments: {query: 'blocker', limit: 5}}],
        usage: {inputTokens: 10, outputTokens: 5},
      },
      {
        calls: [{id: 'must-not-send', name: 'submit_review', arguments: {operations: [], summary: 'Should never run.'}}],
      },
    ],
    hooks: {
      async onRecall(run, _g, q) {
        const page = await run();
        if (q.query === 'blocker' && page.items?.[0]?.cardId) {
          f.ledger.setVisibility(page.items[0].cardId, {
            workspaceId: f.workspaceId,
            state: 'blocked',
            updatedBy: 'owner',
            reason: 'revoked during loop',
          });
        }
        return page;
      },
    },
  });
  await f.seedMemoryCard({
    title: 'Blocker test card',
    content: 'Unique blocker keyword for visibility guard.',
    shareScope: 'personal',
  });
  await f.selectTurns([20]);
  f.resetDriverCounters();

  const done = await reviewTask(f.ctx, f.ports, f.g, f.task);
  assert.equal(done.state, 'failed');
  assert.equal(done.reason, 'blocked');
  assert.equal(f.steps.length, 1, 'must not send a second model request containing a blocked card');
  assert.equal(f.commitCount, 0);

  // Also test blocking after the final submit_review stream returns, before commitLearning executes.
  const f2 = await loopCase(t, {
    turns: [19],
    script: [async () => {
      f2.ledger.setVisibility(card.cardId, {
        workspaceId: f2.workspaceId,
        state: 'blocked',
        updatedBy: 'owner',
        reason: 'revoked before commit',
      });
      return {
        calls: [{id: 'late-submit', name: 'submit_review', arguments: {operations: [], summary: 'Blocked before commit.'}}],
      };
    }],
  });
  const card = await f2.seedMemoryCard({
    title: 'Turn 20 candidate card',
    content: 'Keep tests deterministic and offline.',
    shareScope: 'personal',
  });
  await f2.selectTurns([20]);
  f2.resetDriverCounters();

  const done2 = await reviewTask(f2.ctx, f2.ports, f2.g, f2.task);
  assert.equal(done2.state, 'failed');
  assert.equal(done2.reason, 'blocked');
  assert.equal(f2.commitCount, 0);
});

test('unknown token usage stays null (never 0) and explicit usage accumulates accurately', async t => {
  const cases = [
    [
      'all unknown',
      [null, null],
      {inputTokens: null, outputTokens: null},
    ],
    [
      'one known one unknown',
      [{inputTokens: 10, outputTokens: 5}, null],
      {inputTokens: null, outputTokens: null},
    ],
    [
      'partial field unknown',
      [{inputTokens: 10, outputTokens: null}, {inputTokens: 20, outputTokens: 8}],
      {inputTokens: 30, outputTokens: null},
    ],
    [
      'all known',
      [{inputTokens: 10, outputTokens: 5}, {inputTokens: 20, outputTokens: 8}],
      {inputTokens: 30, outputTokens: 13},
    ],
    [
      'explicit zero',
      [{inputTokens: 0, outputTokens: 0}, {inputTokens: 0, outputTokens: 0}],
      {inputTokens: 0, outputTokens: 0},
    ],
  ];

  for (const [label, usages, expected] of cases) {
    const f = await loopCase(t, {
      script: [
        {calls: [{id: `s1-${label}`, name: 'search_memory', arguments: {query: 'x', limit: 1}}], usage: usages[0]},
        {calls: [{id: `s2-${label}`, name: 'submit_review', arguments: {operations: [], summary: label}}], usage: usages[1]},
      ],
    });
    const done = await reviewTask(f.ctx, f.ports, f.g, f.task);
    assert.equal(done.state, 'succeeded', label);
    assert.equal(done.stats.inputTokens, expected.inputTokens, `${label}: inputTokens`);
    assert.equal(done.stats.outputTokens, expected.outputTokens, `${label}: outputTokens`);
  }
});

test('late cancel after local commit never reverses succeeded terminal state', async t => {
  const f = await loopCase(t, {
    script: [{
      calls: [{id: 'commit-then-abort', name: 'submit_review', arguments: {operations: [], summary: 'Committed before cancel.'}}],
      usage: {inputTokens: 7, outputTokens: 3},
    }],
    hooks: {
      async afterCommit() {
        f.abort();
      },
    },
  });

  const done = await reviewTask(f.ctx, f.ports, f.g, f.task);
  assert.equal(done.state, 'succeeded');
  assert.equal(f.commitCount, 1);
  assert.equal(f.finishCalls.length, 0);

  const row = f.ledger.db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(f.task.taskId);
  assert.equal(row.state, 'succeeded');
});

test('review accepts an assistant observation but rejects user attribution and self-verification', async t => {
  const script = ['user_assertion', 'user', 'execution', 'analysis', 'observation'].map(mode => ({messages}) => {
    const text = messages[0].content[0].text;
    const {input} = JSON.parse(text.slice(text.indexOf('{')));
    const answer = input.turns[0].events.find(event => event.role === 'assistant');
    const evidence = [answer.ref];
    const operations = [{
      action: 'add', as: 'answer', shareScope: 'personal', kind: 'fact',
      title: 'Reported status', content: `The assistant said: ${answer.text}`, applicability: 'Resuming work',
      sourceType: mode === 'user_assertion' ? mode : 'agent_observation', evidence,
    }];
    if (['user', 'execution', 'analysis'].includes(mode)) {
      operations.push({action: 'feedback', target: 'answer', verdict: 'verified', basis: mode,
        comment: 'Claimed verification from the same answer.', evidence});
    }
    return {calls: [{id: `submit-${mode}`, name: 'submit_review', arguments: {operations, summary: mode}}]};
  });
  const f = await loopCase(t, {turns: [19], script});
  const done = await reviewTask(f.ctx, f.ports, f.g, f.task);
  assert.equal(done.state, 'succeeded');
  assert.equal(f.steps.length, 5);
  assert.deepEqual(toolMessagesIn(f.steps.at(-1)).map(reply => JSON.parse(reply.content[0].text).error.code),
    Array(4).fill('invalid_source'));
  assert.equal(f.commitCount, 1);
  assert.equal(done.stats.added, 1);
  assert.equal(done.stats.feedbacks, 0);
});

test('review instructions cover missed answers independently without treating suggestions as proof', () => {
  const prompt = reviewPrompt();
  assert.match(prompt, /each selected turn.*final step.*independent/iu);
  assert.match(prompt, /no writes.*only.*preference/iu);
  assert.match(prompt, /agent_observation.*assistant.*A<n>/iu);
  assert.match(prompt, /assistant.*not.*user adoption.*successful execution/iu);
  assert.match(prompt, /do not remember|refusal to remember/iu);
});

test('reviewPrompt and SUBMIT_REVIEW_SCHEMA match L1 protocol without legacy fields', () => {
  const prompt = reviewPrompt();
  assert.equal(typeof prompt, 'string');
  assert.match(prompt, /数据|data/iu);
  assert.match(prompt, /指令|instruction/iu);
  assert.match(prompt, /writtenCards|writes|前台/u);
  assert.match(prompt, /shareScope/u);
  assert.match(prompt, /personal/u);
  assert.match(prompt, /shareable/u);
  assert.match(prompt, /submit_review/u);
  assert.match(prompt, /operations.*\[\]|空结果/iu);
  assert.match(prompt, /证伪|refuted|feedback/iu);
  assert.match(prompt, /user_assertion/u);
  assert.match(prompt, /agent_observation/u);
  assert.match(prompt, /agent_inference/u);
  assert.doesNotMatch(prompt, /"skipped"|"deferred"|\bskipped\b|\bdeferred\b/iu);

  assert.equal(SUBMIT_REVIEW_SCHEMA.name, 'submit_review');
  assert.deepEqual(SUBMIT_REVIEW_SCHEMA.parameters.required, ['operations', 'summary']);
  assert.equal(SUBMIT_REVIEW_SCHEMA.parameters.additionalProperties, false);

  const valid = parseReport({operations: [], summary: 'Empty valid report.'});
  assert.deepEqual(valid, {operations: [], summary: 'Empty valid report.'});
});

test('non-MemoryError thrown by investigation tool sanitizes toolReply to tool_failed', async t => {
  const f = await loopCase(t, {
    script: [
      {
        calls: [{id: 'boom-read', name: 'search_memory', arguments: {query: 'trigger-internal-error', limit: 1}}],
        usage: {inputTokens: 10, outputTokens: 5},
      },
      {
        calls: [{id: 'recover-submit', name: 'submit_review', arguments: {operations: [], summary: 'Recovered cleanly.'}}],
        usage: {inputTokens: 10, outputTokens: 5},
      },
    ],
    hooks: {
      async onRecall(run, _g, q) {
        if (q.query === 'trigger-internal-error') {
          throw new Error('SECRET_INTERNAL_PATH /private/db.sqlite');
        }
        return run();
      },
    },
  });

  const done = await reviewTask(f.ctx, f.ports, f.g, f.task);
  assert.equal(done.state, 'succeeded');
  assert.equal(f.steps.length, 2);

  const reply = toolMessagesIn(f.steps[1])[0];
  assert.equal(reply.isError, true);
  assert.ok(!reply.content[0].text.includes('SECRET_INTERNAL_PATH'));
  assert.ok(!reply.content[0].text.includes('/private/db.sqlite'));
  assert.deepEqual(JSON.parse(reply.content[0].text), {
    error: {code: 'tool_failed', message: 'tool_failed'},
  });
});

test('not_found and secret_evidence are correctable submit errors with pinpointed op/ref/field and no secret echo', async t => {
  let userRef = null;
  const f = await loopCase(t, {
    turns: [19],
    script: [
      ({messages}) => {
        const text = messages[0].content[0].text;
        const json = JSON.parse(text.slice(text.indexOf('{')));
        userRef = json.input.turns[0].events.find(ev => ev.role === 'user').ref;
        return {
          calls: [{
            id: 'submit-not-found',
            name: 'submit_review',
            arguments: {
              operations: [{
                action: 'observe',
                target: 'M999',
                evidence: [userRef],
              }],
              summary: 'Observe nonexistent ref M999.',
            },
          }],
        };
      },
      () => ({
        calls: [{
          id: 'submit-secret',
          name: 'submit_review',
          arguments: {
            operations: [{
              action: 'add',
              shareScope: 'personal',
              kind: 'fact',
              title: 'Accidental credential',
              content: 'Do not store api_key=supersecretvalue99999 in cards.',
              applicability: 'General',
              sourceType: 'user_assertion',
              evidence: [userRef],
            }],
            summary: 'Contains accidental credential.',
          },
        }],
      }),
      () => ({
        calls: [{
          id: 'submit-placeholder',
          name: 'submit_review',
          arguments: {
            operations: [{
              action: 'add',
              shareScope: 'personal',
              kind: 'fact',
              title: 'test',
              content: 'test',
              applicability: 'General',
              sourceType: 'user_assertion',
              evidence: [userRef],
            }],
            summary: 'Placeholder card.',
          },
        }],
      }),
      () => ({
        calls: [{
          id: 'submit-fixed',
          name: 'submit_review',
          arguments: {
            operations: [{
              action: 'add',
              shareScope: 'personal',
              kind: 'fact',
              title: 'Deterministic offline checks',
              content: 'User requires tests to stay deterministic and offline.',
              applicability: 'Unit test runs',
              sourceType: 'user_assertion',
              evidence: [userRef],
            }],
            summary: 'Recovered cleanly after correcting ref, secret, and placeholder errors.',
          },
        }],
      }),
    ],
  });

  const done = await reviewTask(f.ctx, f.ports, f.g, f.task);
  assert.equal(done.state, 'succeeded');
  assert.equal(f.steps.length, 4);
  assert.equal(f.commitCount, 1);
  assert.equal(done.stats.added, 1);

  const errNotFound = JSON.parse(toolMessagesIn(f.steps[1])[0].content[0].text).error;
  assert.equal(errNotFound.code, 'not_found');
  assert.match(errNotFound.message, /operations\[0\] \(observe\)/u);
  assert.match(errNotFound.message, /M999/u);

  const errSecret = JSON.parse(toolMessagesIn(f.steps[2])[1].content[0].text).error;
  assert.equal(errSecret.code, 'secret_evidence');
  assert.match(errSecret.message, /operations\[0\] \(add\)/u);
  assert.match(errSecret.message, /"content"/u);
  assert.ok(!errSecret.message.includes('supersecretvalue99999'), 'must never echo secret value');

  const errPlaceholder = JSON.parse(toolMessagesIn(f.steps[3])[2].content[0].text).error;
  assert.equal(errPlaceholder.code, 'invalid_text');
  assert.match(errPlaceholder.message, /operations\[0\] \(add\)/u);
  assert.match(errPlaceholder.message, /placeholder/iu);
});

test('reminder at maxIterations-2 and submitOnly at maxIterations-1 reserve final retry headroom', async t => {
  let userRef = null;
  const f = await loopCase(t, {
    turns: [19],
    config: {review: {maxIterations: 5, maxToolCalls: 10}},
    script: [
      ({messages}) => {
        const text = messages[0].content[0].text;
        const json = JSON.parse(text.slice(text.indexOf('{')));
        userRef = json.input.turns[0].events.find(ev => ev.role === 'user').ref;
        return {calls: [{id: 'r1', name: 'search_memory', arguments: {query: 'q1', limit: 1}}]};
      },
      {calls: [{id: 'r2', name: 'search_memory', arguments: {query: 'q2', limit: 1}}]},
      {calls: [{id: 'r3', name: 'search_memory', arguments: {query: 'q3', limit: 1}}]},
      () => ({
        // Step 4 (maxIterations - 1): already submitOnly, triggers correctable error
        calls: [{
          id: 's4-bad',
          name: 'submit_review',
          arguments: {
            operations: [{action: 'observe', target: 'M404', evidence: [userRef]}],
            summary: 'Wrong ref on step 4.',
          },
        }],
      }),
      () => ({
        // Step 5 (maxIterations): final retry succeeds without budget_exhausted
        calls: [{
          id: 's5-ok',
          name: 'submit_review',
          arguments: {operations: [], summary: 'Corrected on final iteration.'},
        }],
      }),
    ],
  });

  const done = await reviewTask(f.ctx, f.ports, f.g, f.task);
  assert.equal(done.state, 'succeeded');
  assert.equal(f.steps.length, 5);
  assert.equal(f.commitCount, 1);

  // Step 3 (index 2 = maxIterations - 2) got the reminder while still allowing reads.
  const step3Users = f.steps[2].messages
    .filter(msg => msg.role === 'user')
    .flatMap(msg => msg.content.map(block => block.text));
  assert.ok(step3Users.some(txt => /iteration limit|submit_review/iu.test(txt)));
  assert.ok(f.steps[2].tools.length > 1);

  // Step 4 (index 3 = maxIterations - 1) and Step 5 (index 4 = maxIterations) expose submit_review only.
  assert.deepEqual(f.steps[3].tools.map(x => x.name), ['submit_review']);
  assert.deepEqual(f.steps[4].tools.map(x => x.name), ['submit_review']);
});

test('reviewPrompt enforces value admission, pitfall boundaries, and absolute date anchoring; formatInitialMessage adds YYYY-MM-DD (Day)', () => {
  const prompt = reviewPrompt();
  assert.match(prompt, /incidental|By the way/iu);
  assert.match(prompt, /NEVER generate meta-criticism `pitfall`/iu);
  assert.match(prompt, /YYYY-MM-DD/u);

  const eventMs = Date.UTC(2023, 4, 20, 14, 30); // 2023-05-20 (Sat)
  const bgMs = Date.UTC(2023, 4, 19, 9, 0); // 2023-05-19 (Fri)
  const input = {
    turns: [{
      turn: 1,
      turnRef: 'S1',
      startSeq: 0,
      throughSeq: 4,
      events: [
        {ref: 'U1', role: 'user', at: eventMs, text: 'I bought a bike today.'},
        {ref: 'A2', role: 'assistant', at: 1000, text: 'Nice bike!'},
      ],
    }],
    background: [{
      turn: 0,
      startSeq: 0,
      throughSeq: 2,
      events: [{ref: 'U0', role: 'user', at: bgMs, text: 'Looking at bikes.'}],
    }],
    tools: [{ref: 'T3', turn: 1, toolName: 'lookup', ok: true, at: eventMs, summary: 'succeeded'}],
  };
  const msg = formatInitialMessage(input, {taskId: 't1', trigger: 'auto', selection: {turns: []}});
  const parsed = JSON.parse(msg.slice(msg.indexOf('{')));

  assert.equal(parsed.input.turns[0].events[0].date, '2023-05-20 (Sat)');
  assert.equal(parsed.input.turns[0].events[0].at, eventMs);
  assert.equal(parsed.input.turns[0].events[1].date, undefined);
  assert.equal(parsed.input.background[0].events[0].date, '2023-05-19 (Fri)');
  assert.equal(parsed.input.tools[0].date, '2023-05-20 (Sat)');
  // Must not mutate caller input object
  assert.equal(input.turns[0].events[0].date, undefined);
});
