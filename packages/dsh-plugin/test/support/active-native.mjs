import assert from 'node:assert/strict';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {withNative} from './learning-native.mjs';

const SECTION = 'memory-portal-active-learning';
const WRITE = 'memory_portal_write';
const FEEDBACK = 'memory_portal_feedback';
const DETAIL = 'memory_portal_detail';
const USER_TEXT = '请记住这条工作规则：提交前先运行测试。';
const USER_QUOTE = '提交前先运行测试';
const FOLLOW_TEXT = '请简短确认当前状态。';
const RULE_TITLE = '提交前先运行测试';
const RULE_CONTENT = '修改代码后先运行相关测试，确认通过后再提交。';
const RULE_SCOPE = '所有代码修改任务';
const FEEDBACK_COMMENT = '用户在本轮明确要求记住这条工作规则。';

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

function requestText(request) {
  return (request?.messages ?? []).map(message => messageText(message)).join('\n');
}

function requestSystem(request) {
  // DSH keeps earlier system messages in the transcript; the latest system
  // message is the effective prompt (a removed section is marked retired).
  return (request?.messages ?? []).filter(message => message?.role === 'system').at(-1);
}

function toolNames(request) {
  return [...new Set((request?.tools ?? []).map(tool => tool?.name ?? tool?.definition?.name).filter(Boolean))];
}

function hasActiveGuidance(request, guidanceText) {
  const system = requestSystem(request);
  const sections = system?.source?.sections ?? [];
  const active = sections.some(section => section?.name === SECTION && section?.state === 'active');
  const text = system ? requestText({messages: [system]}) : '';
  return active && (!guidanceText || text.includes(guidanceText));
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

function isMainRequest(request, texts) {
  return (request?.messages ?? []).some(message =>
    message?.role === 'user' && texts.some(text => messageText(message).includes(text)));
}

function* textChunks(text) {
  yield {type: 'block-start', index: 0, blockType: 'text'};
  yield {type: 'text-delta', index: 0, text};
  yield {type: 'block-end', index: 0, block: {type: 'text', text}};
  yield {type: 'usage', usage: {inputTokens: 24, outputTokens: 12}};
  yield {type: 'finish', reason: {kind: 'stop'}};
}

function* toolCallChunks(call, text) {
  const index = text ? 1 : 0;
  if (text) {
    yield {type: 'block-start', index: 0, blockType: 'text'};
    yield {type: 'text-delta', index: 0, text};
    yield {type: 'block-end', index: 0, block: {type: 'text', text}};
  }
  const argumentsText = JSON.stringify(call.arguments);
  const block = {type: 'tool-call', id: call.id, name: call.name, arguments: argumentsText};
  yield {type: 'block-start', index, blockType: 'tool-call'};
  yield {type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: argumentsText};
  yield {type: 'block-end', index, block};
  yield {type: 'usage', usage: {inputTokens: 24, outputTokens: 12}};
  yield {type: 'finish', reason: {kind: 'stop'}};
}

function addOperation(title = RULE_TITLE, content = RULE_CONTENT) {
  return {
    action: 'add',
    shareScope: 'personal',
    kind: 'preference',
    title,
    content,
    applicability: RULE_SCOPE,
    sourceType: 'user_assertion',
    evidence: [{kind: 'user', quote: USER_QUOTE}],
  };
}

function assistantReplyFromEvents(events, turnStartSeq) {
  let reply = '';
  for (const event of events ?? []) {
    if (Number.isSafeInteger(event?.seq) && turnStartSeq !== undefined && event.seq < turnStartSeq) continue;
    if (event?.type === 'turn/end') break;
    if (event?.type !== 'assistant/message') continue;
    const message = event?.data?.message;
    if (message?.role !== 'assistant') continue;
    const text = inside(message.content).join('\n');
    if (text) reply = text;
  }
  return reply;
}

function lastAssistantReplyFromEvents(events) {
  let reply = '';
  for (const event of events ?? []) {
    if (event?.type !== 'assistant/message') continue;
    const message = event?.data?.message;
    if (message?.role !== 'assistant') continue;
    const text = inside(message.content).join('\n');
    if (text) reply = text;
  }
  return reply;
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

function packageDirectory(options) {
  return options.packageDir
    ?? process.env.PORTAL_PACKED_PLUGIN_DIR
    ?? fileURLToPath(new URL('../../', import.meta.url));
}

/**
 * Run the real installed DSH plugin with a fake model that emits native tool
 * calls. `options.installActiveLearning` is a thin observer around the
 * production entry loaded from the actual package directory (including the
 * unpacked release selected by PORTAL_PACKED_PLUGIN_DIR).
 */
export async function runActiveScenario(t, options = {}) {
  const packageDir = packageDirectory(options);
  const entryPath = join(packageDir, 'src', 'active-learning', 'index.mjs');
  const promptPath = join(packageDir, 'src', 'active-learning', 'prompt.mjs');
  const production = await import(pathToFileURL(entryPath).href);
  const {learningGuidance} = await import(pathToFileURL(promptPath).href);
  const guidanceText = learningGuidance();

  let captured;
  let installCalls = 0;
  let handleCloses = 0;
  let staleOutcome;
  let writeDefinition;
  let capturedToolStep;
  let stage = 'write';
  let cardId;
  let mainRequests = 0;
  let auxiliaryRequests = 0;
  let afterRequest;
  let beforeDisable;
  let afterDisable;
  let afterCloseDirect;
  let firstTurnReply = '';
  let streamCalls = 0;
  const finalReply = '已记录这条工作规则：提交前先运行测试。';
  const followReply = '状态正常。';
  const staleTitle = '旧定义不应写入的规则';

  const stream = async function* scriptedStream(llmOptions) {
    streamCalls++;
    if (!isMainRequest(llmOptions, [USER_TEXT, FOLLOW_TEXT])) {
      auxiliaryRequests++;
      yield* textChunks('辅助请求已忽略。');
      return;
    }
    mainRequests++;
    if (stage === 'write') {
      beforeDisable = {
        hasWrite: toolNames(llmOptions).includes(WRITE),
        hasFeedback: toolNames(llmOptions).includes(FEEDBACK),
        hasGuidance: hasActiveGuidance(llmOptions, guidanceText),
      };
      stage = 'after-write';
      yield* toolCallChunks({id: 'active-native-write-1', name: WRITE, arguments: addOperation()});
      return;
    }
    if (stage === 'after-write') {
      cardId = cardIdFromToolMessages(llmOptions.messages);
      if (!cardId) {
        stage = 'missing-write';
        yield* toolCallChunks({id: 'active-native-feedback-1', name: FEEDBACK, arguments: {}});
        return;
      }
      stage = 'after-detail';
      yield* toolCallChunks({id: 'active-native-detail-1', name: DETAIL, arguments: {domain: 'personal', cardId}});
      return;
    }
    if (stage === 'after-detail') {
      stage = 'after-feedback';
      yield* toolCallChunks({
        id: 'active-native-feedback-1',
        name: FEEDBACK,
        arguments: {
          target: {domain: 'personal', cardId},
          verdict: 'support',
          comment: FEEDBACK_COMMENT,
          basis: 'user',
          evidence: [{kind: 'known', ref: cardId}, {kind: 'user', quote: USER_QUOTE}],
        },
      });
      return;
    }
    if (stage === 'after-feedback') {
      stage = 'done';
      const handle = captured?.handle;
      if (typeof handle?.close === 'function') {
        await handle.close();
        handleCloses++;
      }
      if (captured?.tools) {
        afterCloseDirect = {
          hasWrite: captured.tools.get(WRITE, captured.agent) !== undefined,
          hasFeedback: captured.tools.get(FEEDBACK, captured.agent) !== undefined,
        };
      }
      await invokeStaleDefinition();
      yield* textChunks(finalReply);
      return;
    }
    if (stage === 'done') {
      afterRequest = llmOptions;
      stage = 'complete';
      yield* textChunks(followReply);
      return;
    }
    if (stage === 'missing-write') {
      stage = 'missing-done';
      yield* textChunks('未找到写入回执。');
      return;
    }
    stage = 'complete-followup';
    yield* textChunks(followReply);
  };

  async function invokeStaleDefinition() {
    if (!writeDefinition || !capturedToolStep || !captured) {
      staleOutcome = {
        ok: false,
        error: Object.assign(new Error('stale definition was never captured'), {code: 'NO_STALE_DEFINITION'}),
      };
      return;
    }
    let remove;
    try {
      const tools = captured.agentTools ?? captured.tools;
      remove = tools.register(writeDefinition);
      const result = await captured.tools.execute({
        agent: captured.agent,
        signal: new AbortController().signal,
        toolStep: capturedToolStep,
        calls: [{
          type: 'tool-call',
          id: 'active-native-stale-write-1',
          name: WRITE,
          arguments: JSON.stringify(addOperation(staleTitle, '旧批次持有的定义不能写入这段内容。')),
        }],
      });
      const entry = result?.results?.[0];
      const outcome = entry?.result;
      if (outcome?.isError) {
        // DSH exposes structured codes for its own HarnessError subclasses;
        // our MemoryError surfaces the stable code as the message text.
        const code = outcome.error?.info?.code
          ?? outcome.error?.code
          ?? (/^[a-z][a-z_]*$/u.test(outcome.error?.message ?? '') ? outcome.error.message : outcome.error?.name);
        staleOutcome = {
          ok: false,
          error: Object.assign(new Error(outcome.error?.message ?? 'stale definition rejected'), {code}),
        };
      } else {
        staleOutcome = {ok: true, value: outcome};
      }
    } catch (error) {
      staleOutcome = {ok: false, error};
    } finally {
      try {
        if (typeof remove === 'function') await remove();
      } catch {
        // The registry may already have removed the probe registration.
      }
    }
  }

  const {packageDir: requestedPackageDir, ...configPatch} = options;
  void requestedPackageDir;
  const withNativeOptions = {
    config: configPatch,
    packageDir,
    stream,
    installActiveLearning: (ctx, ports) => {
      installCalls++;
      let handle;
      try {
        handle = production.installActiveLearning(ctx, ports);
      } catch (error) {
        console.error('active-native install failed:', error);
        throw error;
      }
      captured = {
        ctx,
        ports,
        handle,
        tools: ctx.get?.('tools', false) ?? ctx.tools,
      };
      return handle;
    },
  };

  let result;
  await withNative(t, withNativeOptions, async native => {
    const {ctx, agent, session, send, wire} = native;
    captured.agent = agent;
    captured.session = session;
    captured.wire = wire;
    captured.tools = captured.tools ?? ctx.tools;
    captured.agentTools = agent.ctx?.get?.('tools', false) ?? agent.ctx?.tools ?? captured.tools;
    writeDefinition = captured.tools.get(WRITE, agent);
    if (writeDefinition) {
      const originalExecute = writeDefinition.execute;
      writeDefinition.execute = async function observeExec(args, exec) {
        if (exec?.name === WRITE && exec.agent === agent && exec.toolStep) capturedToolStep = exec.toolStep;
        return originalExecute.call(this, args, exec);
      };
    }
    await send(USER_TEXT);
    const eventsAfterFirst = await session.readEvents(0);
    const turnRef = turnReference(eventsAfterFirst);
    firstTurnReply = assistantReplyFromEvents(eventsAfterFirst, turnRef.startSeq);
    await send(FOLLOW_TEXT);
    const events = await session.readEvents(0);

    const readSignal = new AbortController().signal;
    const readGrant = captured.ports.authorize({
      purpose: 'read',
      exec: {agent, signal: readSignal},
      signal: readSignal,
    });
    const attempts = await captured.ports.listTurnWrites(readGrant, [turnRef]);
    const committed = attempts.filter(attempt => attempt.state === 'committed');
    const newMemoryCount = committed
      .filter(attempt => attempt.action === 'add')
      .flatMap(attempt => attempt.items)
      .filter(item => item.action === 'add').length;
    const feedbackCount = committed
      .filter(attempt => attempt.action === 'feedback')
      .flatMap(attempt => attempt.items)
      .filter(item => item.action === 'feedback').length;
    const visibleFeedbackCount = new Set(
      committed
        .flatMap(attempt => attempt.cards ?? [])
        .flatMap(card => card.feedbacks ?? [])
        .filter(feedback => feedback.comment === FEEDBACK_COMMENT)
        .map(feedback => feedback.feedbackId),
    ).size;
    const staleCardVisible = committed
      .flatMap(attempt => attempt.cards ?? [])
      .some(card => card.title === staleTitle);
    afterDisable = {
      hasWrite: afterRequest ? toolNames(afterRequest).includes(WRITE) : true,
      hasFeedback: afterRequest ? toolNames(afterRequest).includes(FEEDBACK) : true,
      hasGuidance: afterRequest ? hasActiveGuidance(afterRequest, guidanceText) : true,
    };
    const modelRequests = wire.filter(entry => entry.kind === 'model');
    const lastAssistant = lastAssistantReplyFromEvents(events);
    result = {
      newMemoryCount,
      feedbackCount,
      visibleFeedbackCount,
      committedAttempts: committed.length,
      attemptStates: attempts.map(attempt => attempt.state),
      auxiliaryRequests,
      totalModelRequests: modelRequests.length,
      mainRequests,
      streamCalls,
      beforeDisable,
      afterDisable,
      afterCloseDirect,
      cardId,
      title: RULE_TITLE,
      content: RULE_CONTENT,
      firstTurnReply,
      finalReply,
      followReply,
      lastAssistant,
      staleCardVisible,
      packageDir,
      entryPath,
      entryUrl: pathToFileURL(entryPath).href,
      installed: {
        installCalls,
        handleCloses,
        available: captured.handle?.available,
        keys: Object.keys(captured.handle ?? {}),
      },
      configAtInstall: captured.ports.getConfig(),
      staleOutcome,
      wire,
      async invokeStaleDefinition() {
        if (staleOutcome?.ok) return staleOutcome.value;
        throw staleOutcome?.error ?? Object.assign(new Error('no stale invocation'), {code: 'NO_STALE_DEFINITION'});
      },
    };
    result.agent = agent;
    result.ctx = ctx;
    result.send = send;
    result.session = session;
  });
  return result;
}

test('native assistant text precedes the tool call, but a future final answer cannot be cited', async t => {
  const recommendation = '离线构建可先查资料集 Atlas-Q7，版本未核实。';
  const future = '后续建议查看 Delta-V9。';
  let step = 0;
  let snapshot;
  const replies = [];
  await withNative(t, {
    config: {review: {enabled: false}},
    stream: async function* (request) {
      if (step) replies.push(messageText(request.messages.filter(m => m.role === 'tool').at(-1)));
      if (++step === 1) {
        yield* toolCallChunks({id: 'timing', name: WRITE, arguments: addOperation()}, recommendation);
      } else if (step <= 3) {
        const quote = step === 2 ? 'Atlas-Q7' : future;
        yield* toolCallChunks({id: `cite-${step}`, name: WRITE, arguments: {
          ...addOperation(`助手推荐 ${quote}`, `离线构建时助手曾建议查阅 ${quote}，尚未核实。`),
          kind: 'fact', sourceType: 'agent_observation', evidence: [{kind: 'assistant', quote}],
        }});
      } else yield* textChunks(future);
    },
  }, async ({ctx, agent, session, send}) => {
    const definition = ctx.tools.get(WRITE, agent);
    const execute = definition.execute;
    definition.execute = async function (args, exec) {
      if (exec.callId === 'timing') {
        await ctx.sessions.flush(session);
        snapshot = {events: await session.readEvents(0), nodes: [...session.surface.nodes]};
      }
      return execute.call(this, args, exec);
    };
    await send(USER_TEXT);
    const {events, nodes} = snapshot;
    const assistant = events.find(e => e.type === 'assistant/message');
    const call = events.find(e => e.type === 'tool/call' && e.data.callId === 'timing');
    assert.equal(messageText(assistant?.data.message), recommendation);
    assert.ok(nodes.includes(assistant.seq));
    assert.ok(assistant.seq < call?.seq, JSON.stringify(events.map(e => [e.type, e.seq])));
    assert.match(replies[1], /"cardId"/);
    assert.match(replies[2], /invalid_source/);
    assert.equal(step, 4);
  });
});

test('native-active-without-review', {timeout: 120000}, async t => {
  const f = await runActiveScenario(t, {review: {enabled: false}});
  assert.equal(f.newMemoryCount, 1);
  assert.equal(f.feedbackCount, 1);
  assert.equal(f.auxiliaryRequests, 0);
  assert.equal(f.committedAttempts, 2);
  assert.deepEqual(f.attemptStates, ['committed', 'committed']);
  assert.equal(f.afterDisable.hasWrite, false);
  assert.equal(f.afterDisable.hasGuidance, false);
  assert.deepEqual(f.afterCloseDirect, {hasWrite: false, hasFeedback: false});
  await assert.rejects(f.invokeStaleDefinition(), error => ['scope_changed', 'forbidden'].includes(error.code));
  assert.equal(f.beforeDisable.hasWrite, true);
  assert.equal(f.beforeDisable.hasFeedback, true);
  assert.equal(f.beforeDisable.hasGuidance, true);
  assert.equal(f.visibleFeedbackCount, 1);
  assert.equal(f.staleCardVisible, false);
  assert.equal(f.installed.installCalls, 1);
  assert.equal(f.installed.available, true);
  assert.equal(f.configAtInstall.review.enabled, false);
  assert.equal(f.configAtInstall.activeLearning.enabled, true);
  assert.equal(f.firstTurnReply, f.finalReply);
  assert.equal(f.lastAssistant, f.followReply);
  assert.equal(f.mainRequests, 5);
  assert.equal(f.totalModelRequests, 5);
  assert.equal(f.streamCalls, 5);
  for (const entry of f.wire.filter(item => item.kind === 'model')) {
    const names = toolNames(entry);
    assert.equal(names.includes('submit_review'), false, 'review instructions leaked into the main request');
  }
});

test('default plugin assembly mounts the effective foreground learning entry', {timeout: 120000}, async t => {
  let request;
  await withNative(t, {
    config: {review: {enabled: false}},
    stream: async function* (options) {
      request = options;
      yield* textChunks('默认装配状态正常。');
    },
  }, async ({send}) => {
    await send('请检查默认装配。');
  });
  assert.ok(request, 'expected a real native model request');
  assert.ok(toolNames(request).includes(WRITE), 'default assembly is missing memory_portal_write');
  assert.ok(toolNames(request).includes(FEEDBACK), 'default assembly is missing memory_portal_feedback');
  assert.equal(hasActiveGuidance(request, undefined), true, 'default assembly is missing active learning guidance');
});

test('activeLearning.enabled=false at startup mounts no write tools or guidance', {timeout: 120000}, async t => {
  let installs = 0;
  let request;
  await withNative(t, {
    config: {activeLearning: {enabled: false}, review: {enabled: false}},
    installActiveLearning: () => {
      installs++;
      return {available: false, close: async () => {}};
    },
    stream: async function* (options) {
      request = options;
      yield* textChunks('主动学习已关闭。');
    },
  }, async ({send}) => {
    await send('请检查关闭状态。');
  });
  assert.equal(installs, 0, 'the production installer must not be mounted when the effective config disables it');
  assert.ok(request, 'expected a real native model request');
  assert.equal(toolNames(request).includes(WRITE), false);
  assert.equal(toolNames(request).includes(FEEDBACK), false);
  assert.equal(hasActiveGuidance(request, undefined), false);
});

test('closing and reopening the installed handle does not duplicate registrations', {timeout: 120000}, async t => {
  const packageDir = packageDirectory({});
  const entryPath = join(packageDir, 'src', 'active-learning', 'index.mjs');
  const production = await import(pathToFileURL(entryPath).href);
  const {learningGuidance} = await import(pathToFileURL(join(packageDir, 'src', 'active-learning', 'prompt.mjs')).href);
  const guidanceText = learningGuidance();
  let captured;
  let stage = 'first';
  let requests = 0;
  let firstCounts;
  let disabledCounts;
  let reopenedCounts;
  let reopenedHandle;
  let postCloseCounts;

  const counts = options => {
    const names = (options?.tools ?? [])
      .map(tool => tool?.name ?? tool?.definition?.name)
      .filter(Boolean);
    const system = requestSystem(options);
    const activeSections = (system?.source?.sections ?? [])
      .filter(section => section?.name === SECTION && section?.state === 'active').length;
    const systemText = system ? inside(system.content).join('\n') : '';
    return {
      writes: names.filter(name => name === WRITE).length,
      feedbacks: names.filter(name => name === FEEDBACK).length,
      guidanceSections: activeSections,
      hasGuidance: activeSections > 0 && systemText.includes(guidanceText),
    };
  };

  await withNative(t, {
    config: {review: {enabled: false}},
    installActiveLearning: (ctx, ports) => {
      const handle = production.installActiveLearning(ctx, ports);
      captured = {ctx, ports, handle, tools: ctx.get?.('tools', false) ?? ctx.tools};
      return handle;
    },
    stream: async function* (options) {
      requests++;
      if (stage === 'first') {
        firstCounts = counts(options);
        stage = 'after-close';
      } else if (stage === 'after-close') {
        disabledCounts = counts(options);
        stage = 'after-reopen';
        reopenedHandle = production.installActiveLearning(captured.ctx, captured.ports);
      } else if (stage === 'after-reopen') {
        reopenedCounts = counts(options);
        stage = 'after-reopen-close';
        await reopenedHandle.close();
        await captured.handle.close();
      } else if (stage === 'after-reopen-close') {
        postCloseCounts = counts(options);
        stage = 'done';
      }
      yield* textChunks('运行时开关检查。');
    },
  }, async ({agent, send, ctx}) => {
    captured.agent = agent;
    captured.tools = captured.tools ?? ctx.tools;
    await send('第一轮。');
    await captured.handle.close();
    await send('第二轮。');
    await send('第三轮。');
    await send('第四轮。');
  });
  assert.equal(requests, 4);
  assert.deepEqual(firstCounts, {writes: 1, feedbacks: 1, guidanceSections: 1, hasGuidance: true});
  assert.deepEqual(disabledCounts, {writes: 0, feedbacks: 0, guidanceSections: 0, hasGuidance: false});
  assert.deepEqual(reopenedCounts, {writes: 1, feedbacks: 1, guidanceSections: 1, hasGuidance: true});
  assert.deepEqual(postCloseCounts, {writes: 0, feedbacks: 0, guidanceSections: 0, hasGuidance: false});
  await reopenedHandle.close();
  await captured.handle.close();
});
