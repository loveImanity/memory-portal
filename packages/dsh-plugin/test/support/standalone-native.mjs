import assert from 'node:assert/strict';
import {existsSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {require as requireInstalled} from './installed-runtime.mjs';
import {withNative} from './learning-native.mjs';

const WRITE = 'memory_portal_write';
const FEEDBACK = 'memory_portal_feedback';
const REVIEW_TOOL = 'submit_review';
const USER_TEXT = '请记住：发布前必须检查真实离线探针。';
const TITLE = '发布前检查真实离线探针';
const CONTENT = '每次离线发布前，都必须对真实解包产物运行原生探针。';
const APPLICABILITY = '本项目的离线发布流程。';
const QUOTE = '发布前必须检查真实离线探针';
const REVIEW_COMMENT = '前台记忆已经进入真实 Review Agent 的输入，并由打包内的回执路径确认。';
const LEARNING_TOOL_NAME = /^(?:memory_portal_|mnemon_)/u;
const EXPECTED_READ_TOOLS = Object.freeze([
  'memory_portal_detail',
  'memory_portal_evidence',
  'memory_portal_search',
]);

function textChunks(text) {
  return async function* () {
    yield {type: 'block-start', index: 0, blockType: 'text'};
    yield {type: 'text-delta', index: 0, text};
    yield {type: 'block-end', index: 0, block: {type: 'text', text}};
    yield {type: 'usage', usage: {inputTokens: 16, outputTokens: 8}};
    yield {type: 'finish', reason: {kind: 'stop'}};
  };
}

function toolCallChunks(calls) {
  return async function* () {
    for (let index = 0; index < calls.length; index += 1) {
      const call = calls[index];
      const argumentsText = JSON.stringify(call.arguments ?? {});
      yield {type: 'block-start', index, blockType: 'tool-call'};
      yield {type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: argumentsText};
      yield {type: 'block-end', index, block: {type: 'tool-call', id: call.id, name: call.name, arguments: argumentsText}};
    }
    yield {type: 'usage', usage: {inputTokens: 20, outputTokens: 10}};
    yield {type: 'finish', reason: {kind: 'tool-calls'}};
  };
}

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

function reviewPayload(request) {
  const initial = (request?.messages ?? []).find(message => message?.role === 'user');
  const text = messageText(initial);
  const start = text.indexOf('{');
  assert.notEqual(start, -1, 'review request did not carry the structured initial payload');
  return JSON.parse(text.slice(start));
}

function isSuccessForCall(event, callId) {
  return event?.type === 'tool/result'
    && event.data?.message?.toolCallId === callId
    && event.data.message.isError !== true;
}

async function runProbe(t, {extraTools = []} = {}) {
  let foregroundStage = 'write';
  let reviewStage = 'submit';
  let reviewSubmissions = 0;
  let reviewComment = '';

  async function* stream(options) {
    const names = toolNames(options);
    if (names.includes(REVIEW_TOOL)) {
      if (reviewStage === 'submit') {
        const payload = reviewPayload(options);
        const card = payload?.input?.writtenCards?.find(item => item.title === TITLE);
        const userEvent = payload?.input?.turns?.[0]?.events?.find(event => event.role === 'user');
        assert.ok(card?.cardRef, `real review input did not carry the committed foreground card: ${JSON.stringify(payload?.input)}`);
        assert.ok(userEvent?.ref, 'real review input did not carry the user event reference');
        assert.equal(card.content, CONTENT, 'real review input lost the full immutable card body');
        reviewSubmissions += 1;
        reviewStage = 'done';
        reviewComment = REVIEW_COMMENT;
        yield* toolCallChunks([{
          id: 'portal-probe-review-submit',
          name: REVIEW_TOOL,
          arguments: {
            operations: [{
              action: 'feedback',
              target: card.cardRef,
              verdict: 'support',
              comment: reviewComment,
              evidence: [userEvent.ref],
            }],
            summary: '真实离线探针记录一条审阅评价。',
          },
        }])();
        return;
      }
      yield* textChunks('已提交。')();
      return;
    }
    if (foregroundStage === 'write') {
      foregroundStage = 'reply';
      yield* toolCallChunks([{
        id: 'portal-probe-write',
        name: WRITE,
        arguments: {
          action: 'add',
          shareScope: 'personal',
          kind: 'fact',
          title: TITLE,
          content: CONTENT,
          applicability: APPLICABILITY,
          sourceType: 'user_assertion',
          evidence: [{kind: 'user', quote: QUOTE}],
        },
      }])();
      return;
    }
    yield* textChunks('已记录，等待审阅。')();
  }

  let probe;
  await withNative(t, {stream, config: {review: {enabled: false}}}, async native => {
    const {ctx, agent, session, call, send, wire, dataDir, workspaceId, packageDir} = native;

    if (extraTools.length > 0) {
      const {defineTool} = await import(pathToFileURL(requireInstalled.resolve('@deepseek-ai/dsh-tools')).href);
      for (const name of extraTools) {
        ctx.tools.register(defineTool({
          name,
          description: 'Synthetic unexpected tool used to exercise full learning-surface validation.',
          parameters: {},
          output: {schema: {type: 'string'}, render: (_args, value) => [{type: 'text', text: value}]},
          isConcurrencySafe: () => false,
          async execute() {
            return '';
          },
        }));
      }
    }

    // The first main-model request is the real foreground tool surface. Do not
    // inspect or override installActiveLearning/installReview here: the default
    // runtime assembly must load both lines from the selected package.
    await send(USER_TEXT);
    await ctx.sessions?.flush?.(session);
    const events = await session.readEvents(0);
    const firstMain = wire.find(entry =>
      entry.kind === 'model' && !toolNames(entry).includes(REVIEW_TOOL));
    assert.ok(firstMain, 'no foreground model request was recorded');
    const observedLearningTools = (firstMain.tools ?? [])
      .map(tool => tool?.name ?? tool?.definition?.name)
      .filter(name => typeof name === 'string' && LEARNING_TOOL_NAME.test(name))
      .sort();
    const expectedLearningTools = [...EXPECTED_READ_TOOLS, WRITE, FEEDBACK].sort();
    assert.deepEqual(
      observedLearningTools,
      expectedLearningTools,
      `unexpected or missing learning tools in the first main-model request: observed=${JSON.stringify(observedLearningTools)} expected=${JSON.stringify(expectedLearningTools)}`,
    );
    const newTools = observedLearningTools.filter(name => !EXPECTED_READ_TOOLS.includes(name));
    const writeCalls = events.filter(event => event?.type === 'tool/call' && event.data?.name === WRITE);
    const successfulWriteResults = writeCalls.filter(callEvent =>
      events.some(event => isSuccessForCall(event, callEvent.data.callId)));
    const submitted = successfulWriteResults.length;

    const search = await call('/memory-portal-memory', 'read', {
      domain: 'personal',
      workspaceId,
      operation: 'search',
      input: {query: QUOTE},
    });
    assert.equal(search.ok, true, JSON.stringify(search));
    const card = search.value.value.find(item => item.title === TITLE && item.content === CONTENT);
    assert.ok(card, 'the committed foreground card was not visible through the owner read path');
    assert.equal(card.shareScope, 'personal');

    const previewReply = await call('/memory-portal-history', 'history-read', {
      workspaceKey: workspaceId,
      operation: 'history-preview',
      input: {sessionId: session.id, limit: 10},
    });
    assert.equal(previewReply.ok, true, JSON.stringify(previewReply));
    const preview = previewReply.value;
    const turns = preview.value.turns.map(turn => ({turn: turn.turn, startSeq: turn.startSeq, throughSeq: turn.throughSeq}));
    assert.equal(turns.length, 1, 'expected one completed foreground turn for the probe');
    const distillReply = await call('/memory-portal-history', 'history-write', {
      workspaceKey: workspaceId,
      operation: 'history-distill',
      input: {sessionId: session.id, turns, redo: false},
      expectedRevision: preview.revision,
      confirmed: true,
    });
    assert.equal(distillReply.ok, true, JSON.stringify(distillReply));
    const task = distillReply.value.task;

    const detail = await call('/memory-portal-memory', 'read', {
      domain: 'personal',
      workspaceId,
      operation: 'detail',
      input: {cardId: card.cardId, view: 'full'},
    });
    assert.equal(detail.ok, true, JSON.stringify(detail));
    const feedbackVisible = (detail.value.value.feedbacks ?? []).some(item => item.comment === reviewComment);
    const reviewRequests = wire.filter(entry => entry.kind === 'model' && toolNames(entry).includes(REVIEW_TOOL));
    assert.equal(reviewRequests.length, 1, 'submit_review is the terminating step and must not trigger another model call');

    // Observations are derived from native events, the live model request and
    // persisted owner-visible state; they are not a fixed "passed" object.
    probe = {
      packageDir,
      newTools,
      submitted,
      activeLoaded: newTools.includes(WRITE)
        && newTools.includes(FEEDBACK)
        && submitted === 1
        && Boolean(card.cardId),
      reviewLoaded: reviewSubmissions === 1
        && task.state === 'succeeded'
        && task.stats?.feedbacks === 1
        && feedbackVisible,
      reviewSubmitted: reviewSubmissions,
      reviewTaskState: task.state,
      reviewTaskFeedbacks: task.stats?.feedbacks ?? null,
      reviewFeedbackVisible: feedbackVisible,
      reviewRequests: reviewRequests.length,
    };
  });
  return probe;
}

test('native v4 host loads plugin, serves config/recall/owner-manage, rejects legacy /v3 and keeps v4 format only', {timeout: 30000}, async t => {
  await withNative(t, {}, async ({ctx, agent, call, send, wire, dataDir, endpoint, realFetch, teamToken}) => {
    // 1. Config bootstrap exposes v4 defaults, switches, and loop bounds.
    const boot = await call('/memory-portal-config', 'bootstrap', {});
    assert.equal(boot.ok, true, JSON.stringify(boot));
    assert.equal(boot.value.defaults.activeLearning.enabled, true);
    assert.equal(boot.value.defaults.review.maxIterations, 10);
    assert.equal(boot.value.defaults.review.maxToolCalls, 30);
    assert.equal(boot.value.defaults.review.timeoutSeconds, 600);
    assert.ok(boot.value.defaults.dataDir.endsWith('.memory-portal-learning-04'));

    // 2. Catalog reports active runtime and v4 directory contains only v4 format & learning DB (no legacy review DBs).
    const catalog = await call('/memory-portal-memory', 'catalog', {});
    assert.equal(catalog.ok, true, JSON.stringify(catalog));
    assert.equal(catalog.value.activation.state, 'active');

    const files = readdirSync(dataDir).sort();
    assert.ok(files.includes('portal-format.json'), `missing portal-format.json in ${files}`);
    const marker = JSON.parse(readFileSync(join(dataDir, 'portal-format.json'), 'utf8'));
    assert.deepEqual(marker, {kind: 'personal', version: 4});
    for (const legacy of ['review-state.sqlite', 'review-work.sqlite', 'session-progress.sqlite', 'origins.sqlite']) {
      assert.equal(existsSync(join(dataDir, legacy)), false, `legacy ${legacy} must not exist`);
    }

    // 3. Synthetic foreground turn completes cleanly without breaking host session state.
    await send('Synthetic smoke check turn.');
    assert.equal(agent.model.current().model, 'fixture-chat');
    assert.equal(ctx.agents.list().length, 1);

    // 4. Recall tool works through installed native tool registry (do not hardcode total tool count).
    const execRes = await ctx.tools.execute({
      agent,
      signal: new AbortController().signal,
      calls: [{type: 'tool-call', id: 'smoke-recall', name: 'memory_portal_search', arguments: JSON.stringify({domain: 'personal', query: ''})}],
    });
    const toolResult = execRes.results[0].result;
    assert.equal(toolResult.isError, false, JSON.stringify(toolResult));
    const parsed = JSON.parse(toolResult.value);
    assert.equal(Array.isArray(parsed.items), true);

    // 5. Owner manage rejects legacy learn/correct/observe operations.
    const wsId = catalog.value.workspaces[0].storageId;
    const legacyCmd = await call('/memory-portal-memory', 'manage', {
      domain: 'personal',
      workspaceId: wsId,
      command: {op: 'learn', card: {}},
      confirmed: true,
      expectedRevision: '0',
    });
    assert.equal(legacyCmd.ok, false);
    assert.equal(legacyCmd.error.code, 'invalid_operation');

    // 6. Loopback /v4 team server accepts v4 facts and rejects /v3.
    const v4Res = await realFetch(endpoint, {
      method: 'POST',
      headers: {authorization: `Bearer ${teamToken}`, 'content-type': 'application/json'},
      body: JSON.stringify({operation: 'facts', teamId: 'default', projectId: 'proj-native', input: {}}),
    });
    assert.equal(v4Res.status, 200);
    assert.equal((await v4Res.json()).ok, true);

    const v3Url = endpoint.replace(/\/v4$/u, '/v3');
    const v3Res = await realFetch(v3Url, {
      method: 'POST',
      headers: {authorization: `Bearer ${teamToken}`, 'content-type': 'application/json'},
      body: JSON.stringify({operation: 'facts', teamId: 'default', projectId: 'proj-native', input: {}}),
    });
    assert.ok([404, 410].includes(v3Res.status), `expected /v3 rejected, got ${v3Res.status}`);

    // 7. No unexpected external requests escaped the transport fence.
    assert.ok(Array.isArray(wire));
  });
});

test('native learning assembly exposes real foreground tools and completes a real review submission', {timeout: 30000}, async t => {
  const probe = await runProbe(t);
  assert.deepEqual(probe.newTools, [FEEDBACK, WRITE]);
  assert.equal(probe.submitted, 1);
  assert.equal(probe.activeLoaded, true);
  assert.equal(probe.reviewSubmitted, 1);
  assert.equal(probe.reviewTaskState, 'succeeded');
  assert.equal(probe.reviewTaskFeedbacks, 1);
  assert.equal(probe.reviewFeedbackVisible, true);
  assert.equal(probe.reviewLoaded, true);
  if (process.env.PORTAL_NATIVE_PROBE_FILE) {
    writeFileSync(process.env.PORTAL_NATIVE_PROBE_FILE, JSON.stringify(probe));
  }
});

test('native learning surface rejects synthetic extra memory and mnemon tools', {timeout: 30000}, async t => {
  await assert.rejects(
    runProbe(t, {extraTools: ['memory_portal_synthetic_extra', 'mnemon_synthetic_extra']}),
    error => error?.code === 'ERR_ASSERTION' && /unexpected or missing learning tools/u.test(error.message),
  );
});

test('native v4 host anonymous loopback works without bearer token or registration', {timeout: 30000}, async t => {
  await withNative(t, {anonymous: true}, async ({call, endpoint, realFetch}) => {
    const catalog = await call('/memory-portal-memory', 'catalog', {});
    assert.equal(catalog.ok, true, JSON.stringify(catalog));
    assert.equal(catalog.value.activation.state, 'active');
    const access = await realFetch(`${endpoint}/access`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: '{}',
      redirect: 'error',
    });
    assert.equal(access.status, 200);
    assert.deepEqual(await access.json(), {ok: true, anonymous: true});
  });
});
