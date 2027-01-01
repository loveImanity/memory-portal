import assert from 'node:assert/strict';
import test from 'node:test';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {withNative} from './learning-native.mjs';

const PACKAGE_DIR = process.env.PORTAL_PACKED_PLUGIN_DIR ?? fileURLToPath(new URL('../../', import.meta.url));
const {installActiveLearning: productionActiveLearning} = await import(
  pathToFileURL(join(PACKAGE_DIR, 'src', 'active-learning', 'index.mjs')).href
);
const {installReview: productionReview} = await import(
  pathToFileURL(join(PACKAGE_DIR, 'src', 'review-agent', 'index.mjs')).href
);
const {learningGuidance} = await import(
  pathToFileURL(join(PACKAGE_DIR, 'src', 'active-learning', 'prompt.mjs')).href
);
const GUIDANCE = learningGuidance();

const WRITE = 'memory_portal_write';
const FEEDBACK = 'memory_portal_feedback';
const READ_SEARCH = 'memory_portal_search';
const ACTIVE_TOOLS = new Set([WRITE, FEEDBACK]);
const REVIEW_TOOL = 'submit_review';
const SENTINEL = 'BLOCKED_SENTINEL';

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

function isReviewRequest(request) {
  return toolNames(request).includes(REVIEW_TOOL);
}

function reviewPayload(request) {
  if (!isReviewRequest(request)) return null;
  const initial = (request?.messages ?? []).find(message => message?.role === 'user');
  const text = messageText(initial);
  const start = text.indexOf('{');
  assert.notEqual(start, -1, 'review request did not carry the structured initial payload');
  return JSON.parse(text.slice(start));
}

/**
 * The wire payload carries write attempts by reference and full card bodies in
 * `writtenCards`. For assertion convenience this view re-attaches exactly the
 * card bodies named by each attempt's issued cardRefs; `wirePayload` is kept
 * byte-for-byte as received by the fake model adapter.
 */
function reviewInputView(payload) {
  const input = payload?.input ?? {};
  const cardsByRef = new Map((input.writtenCards ?? []).map(card => [card.cardRef, card]));
  const writes = (input.writes ?? []).map(attempt => ({
    ...attempt,
    cards: (attempt.cardRefs ?? []).map(ref => cardsByRef.get(ref)).filter(Boolean),
  }));
  return {...input, writes, wirePayload: payload};
}

function toolCallChunks(call) {
  return toolCallsChunks([call]);
}

function* toolCallsChunks(calls) {
  const usage = {inputTokens: 18, outputTokens: 9};
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index];
    const argumentsText = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {});
    yield {type: 'block-start', index, blockType: 'tool-call'};
    yield {type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: argumentsText};
    yield {type: 'block-end', index, block: {type: 'tool-call', id: call.id, name: call.name, arguments: argumentsText}};
  }
  yield {type: 'usage', usage};
  yield {type: 'finish', reason: {kind: 'tool-calls'}};
}

function* textChunks(text) {
  yield {type: 'block-start', index: 0, blockType: 'text'};
  yield {type: 'text-delta', index: 0, text};
  yield {type: 'block-end', index: 0, block: {type: 'text', text}};
  yield {type: 'usage', usage: {inputTokens: 16, outputTokens: 8}};
  yield {type: 'finish', reason: {kind: 'stop'}};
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

function lastToolResult(messages) {
  const message = [...(messages ?? [])].reverse().find(item => item?.role === 'tool');
  return message ? messageText(message) : '';
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate, {timeout = 20000, interval = 40, label = 'condition'} = {}) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${label}`);
    await sleep(interval);
  }
}

async function capture(t, config, stream, transformPorts, body) {
  let capturedPorts = null;
  await withNative(t, {
    config,
    stream,
    installReview(ctx, ports) {
      capturedPorts ??= ports;
      return productionReview(ctx, transformPorts ? transformPorts(ports) : ports);
    },
    installActiveLearning(ctx, ports) {
      capturedPorts ??= ports;
      return productionActiveLearning(ctx, transformPorts ? transformPorts(ports) : ports);
    },
  }, async native => body(native, {ports: capturedPorts}));
}

function openOracle(dataDir) {
  const db = new DatabaseSync(join(dataDir, 'personal.sqlite'), {readOnly: true});
  db.exec('PRAGMA busy_timeout=5000;');
  return db;
}

function readDatabase(dataDir, workspaceId, sessionId) {
  const db = openOracle(dataDir);
  try {
    const cards = db.prepare('SELECT * FROM cards ORDER BY created_at, card_id').all();
    const attempts = db.prepare(`SELECT a.*, r.receipt_json FROM attempts a
      LEFT JOIN receipts r ON r.attempt_key = a.attempt_key
      WHERE a.workspace_id = ? ORDER BY a.created_at, a.attempt_key`).all(workspaceId).map(row => ({
      attemptKey: row.attempt_key,
      actorType: row.actor_type,
      actorId: row.actor_id,
      state: row.state,
      code: row.code,
      action: row.action,
      startSeq: row.start_seq,
      taskId: row.task_id,
      key: JSON.parse(row.key_json),
      receipt: row.receipt_json ? JSON.parse(row.receipt_json) : null,
    }));
    const feedbacks = db.prepare('SELECT * FROM feedbacks ORDER BY recorded_at, feedback_id').all();
    const feedbackEvidence = db.prepare(`SELECT fe.feedback_id, fe.evidence_id, fe.ord,
        eo.session_id, eo.turn, eo.start_seq, eo.through_seq, eo.seq, eo.role, eo.tool_call_id,
        eo.tool_name, eo.ordinal AS tool_ordinal, e.excerpt, e.source_kind, e.observed_at
      FROM feedback_evidence fe
      JOIN evidence e ON e.evidence_id = fe.evidence_id
      LEFT JOIN evidence_origins eo ON eo.evidence_id = fe.evidence_id
      ORDER BY fe.feedback_id, fe.ord`).all();
    const relations = db.prepare('SELECT * FROM relations ORDER BY recorded_at, relation_id').all();
    const cardEvidence = db.prepare(`SELECT card_id, evidence_id, attached_by_type, attached_by_id
      FROM card_evidence ORDER BY card_id, attached_at, evidence_id`).all();
    const tasks = db.prepare('SELECT * FROM tasks ORDER BY started_at, task_id').all().map(row => ({
      taskId: row.task_id,
      workspaceId: row.workspace_id,
      sessionId: row.session_id,
      trigger: row.trigger,
      redo: row.redo === 1,
      state: row.state,
      reason: row.reason,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      stats: row.stats_json ? JSON.parse(row.stats_json) : null,
      selection: JSON.parse(row.selection_json),
    }));
    const foreground = attempts.filter(row => row.key?.kind === 'foreground' && row.key?.sessionId === sessionId);
    const receipts = foreground.filter(row => row.state === 'committed' && row.receipt).map(row => ({
      attemptKey: row.attemptKey,
      key: row.key,
      state: row.state,
      action: row.action,
      startSeq: row.startSeq,
      actorType: row.actorType,
      actorId: row.actorId,
      receipt: row.receipt,
    }));
    return {cards, attempts, foreground, receipts, feedbacks, feedbackEvidence, relations, cardEvidence, tasks};
  } finally {
    db.close();
  }
}

function nativeForeground(events) {
  const nativeCalls = [];
  const nativeResults = [];
  for (const event of events) {
    if (event?.type === 'tool/call' && ACTIVE_TOOLS.has(event.data?.name)) {
      nativeCalls.push({
        seq: event.seq,
        callId: event.data.callId,
        name: event.data.name,
        arguments: event.data.arguments,
      });
    } else if (event?.type === 'tool/result') {
      const message = event.data?.message;
      if (!message || typeof message.toolCallId !== 'string') continue;
      if (!nativeCalls.some(call => call.callId === message.toolCallId)) continue;
      nativeResults.push({
        seq: event.seq,
        callId: message.toolCallId,
        isError: message.isError === true,
        text: messageText(message),
        surfaceOp: event.surfaceOp,
        sourceEventSeqs: event.sourceEventSeqs,
      });
    }
  }
  return {nativeCalls, nativeResults};
}

/**
 * Read-only reconciliation between real native tool/call events, stored local
 * receipts and local card rows. Any discrepancy is data for a negative control;
 * the helper never repairs or writes state.
 */
function auditForeground({nativeCalls, receipts, cards}) {
  const violations = [];
  const byCallId = new Map();
  for (const receipt of receipts) {
    const callId = receipt.key?.callId;
    if (!byCallId.has(callId)) byCallId.set(callId, []);
    byCallId.get(callId).push(receipt);
    if (receipt.state !== 'committed' || receipt.receipt?.items?.some(item => item.local !== 'committed')) {
      violations.push({code: 'receipt_not_committed', callId});
    }
  }
  for (const [callId, rows] of byCallId) {
    if (callId === undefined) continue;
    if (rows.length > 1) violations.push({code: 'duplicate_receipt', callId});
  }
  const nativeCallIds = new Set(nativeCalls.map(call => call.callId));
  for (const call of nativeCalls) {
    if (!byCallId.has(call.callId)) violations.push({code: 'missing_receipt', callId: call.callId, name: call.name});
  }
  for (const callId of byCallId.keys()) {
    if (!nativeCallIds.has(callId)) violations.push({code: 'receipt_without_native_call', callId});
  }
  const bodies = new Map();
  for (const card of cards) {
    const key = `${card.title}\u0000${card.content}`;
    if (!bodies.has(key)) bodies.set(key, []);
    bodies.get(key).push(card.card_id);
  }
  for (const ids of bodies.values()) {
    if (ids.length > 1) violations.push({code: 'duplicate_add_payload', cardIds: ids});
  }
  return violations;
}

function assertAuditClean({nativeCalls, receipts, cards}) {
  const violations = auditForeground({nativeCalls, receipts, cards});
  assert.deepEqual(violations, [], `foreground audit failed: ${JSON.stringify(violations)}`);
}

function activeGuidanceIn(request) {
  const system = [...(request?.messages ?? [])].reverse().find(message => message?.role === 'system');
  const text = system ? messageText(system) : '';
  return text.includes(GUIDANCE);
}

async function sendTurn(native, text) {
  const before = await native.session.readEvents(0);
  const minSeq = before.length === 0 ? 0 : before.at(-1).seq + 1;
  await native.send(text);
  await native.ctx.sessions?.flush?.(native.session);
  const all = await native.session.readEvents(0);
  return all.filter(event => event.seq >= minSeq);
}

async function preview(native, limit = 10) {
  const response = await native.call('/memory-portal-history', 'history-read', {
    workspaceKey: native.workspaceId,
    operation: 'history-preview',
    input: {sessionId: native.session.id, limit},
  });
  assert.equal(response.ok, true, JSON.stringify(response));
  return response.value;
}

async function allTurns(native) {
  const turns = [];
  let cursor;
  let revision;
  let nextCursor = null;
  do {
    const response = await native.call('/memory-portal-history', 'history-read', {
      workspaceKey: native.workspaceId,
      operation: 'history-preview',
      input: {sessionId: native.session.id, limit: 10, ...(cursor === undefined ? {} : {cursor})},
    });
    assert.equal(response.ok, true, JSON.stringify(response));
    revision = response.value.revision;
    turns.push(...response.value.value.turns);
    nextCursor = response.value.value.nextCursor ?? null;
    cursor = nextCursor ?? undefined;
  } while (nextCursor);
  return {revision, value: {turns, nextCursor: null}};
}

async function distill(native, turns, redo) {
  const current = await preview(native);
  const response = await native.call('/memory-portal-history', 'history-write', {
    workspaceKey: native.workspaceId,
    operation: 'history-distill',
    input: {sessionId: native.session.id, turns, redo},
    expectedRevision: current.revision,
    confirmed: true,
  });
  assert.equal(response.ok, true, JSON.stringify(response));
  return response.value.task;
}

function turnRef(turn) {
  return {turn: turn.turn, startSeq: turn.startSeq, throughSeq: turn.throughSeq};
}

async function statusTasks(native) {
  const response = await native.call('/memory-portal-memory', 'review-status', {
    workspaceId: native.workspaceId,
    sessionId: native.session.id,
    limit: 200,
  });
  assert.equal(response.ok, true, JSON.stringify(response));
  return response.value.items;
}

function receiptCardId(receipt) {
  const item = receipt?.items?.find(entry => entry.cardId);
  assert.ok(item?.cardId, `receipt has no cardId: ${JSON.stringify(receipt)}`);
  return item.cardId;
}

function addOperation({
  title,
  content,
  applicability = '本项目',
  shareScope = 'personal',
  kind = 'fact',
  sourceType = 'user_assertion',
  quote,
}) {
  return {
    action: 'add',
    shareScope,
    kind,
    title,
    content,
    applicability,
    sourceType,
    evidence: [{kind: 'user', quote}],
  };
}

const FRONT_TWO = Object.freeze({
  title: '发布前运行离线冒烟套件',
  body: '发布前必须运行离线冒烟套件，通过后再打包。',
  extra: '上次发布因跳过冒烟测试而失败。',
});

async function scenarioFrontTwoReviewEmpty(t) {
  const userText = `请记住这条项目经验并补充证据：${FRONT_TWO.body} ${FRONT_TWO.extra}`;
  const add = addOperation({
    title: FRONT_TWO.title,
    content: FRONT_TWO.body,
    applicability: '本项目发布流程',
    quote: '发布前必须运行离线冒烟套件',
  });
  let stage = 'add';
  async function* stream(options) {
    if (isReviewRequest(options)) {
      yield* toolCallChunks({
        id: 'review-empty-1',
        name: REVIEW_TOOL,
        arguments: {operations: [], summary: '前台已经保存完整正文并补齐证据，无需重复新增。'},
      });
      return;
    }
    if (stage === 'add') {
      stage = 'observe';
      yield* toolCallChunks({id: 'front-add-1', name: WRITE, arguments: add});
      return;
    }
    if (stage === 'observe') {
      const cardId = cardIdFromToolMessages(options.messages);
      assert.ok(cardId, 'first foreground tool result did not expose the stored cardId');
      stage = 'complete';
      yield* toolCallChunks({
        id: 'front-observe-1',
        name: WRITE,
        arguments: {
          action: 'observe',
          target: {domain: 'personal', cardId},
          evidence: [{kind: 'tool', ordinal: 1, quote: '"local":"committed"'}],
        },
      });
      return;
    }
    yield* textChunks('已记录并补充证据。');
  }

  let observed;
  await capture(t, {review: {idleMs: 5000, minIntervalMs: 5000, fallbackMs: 5000}}, stream, null, async native => {
    const turnEvents = await sendTurn(native, userText);
    const search = await native.call('/memory-portal-memory', 'read', {
      domain: 'personal',
      workspaceId: native.workspaceId,
      operation: 'search',
      input: {query: '离线冒烟套件'},
    });
    assert.equal(search.ok, true, JSON.stringify(search));
    const searchable = search.value.value.some(card => card.content === FRONT_TWO.body);
    const tasks = await waitFor(async () => {
      const items = await statusTasks(native);
      if (items.length === 0) return null;
      return items.every(task => task.state !== 'running') ? items : null;
    }, {timeout: 15000, label: 'automatic empty review completion'});
    const task = tasks.find(item => item.trigger === 'auto');
    assert.ok(task, `expected an automatic review task: ${JSON.stringify(tasks)}`);
    const model = native.wire.filter(entry => entry.kind === 'model');
    const reviewRequests = model.filter(isReviewRequest);
    const payloads = reviewRequests.map(reviewPayload).filter(Boolean);
    const db = readDatabase(native.dataDir, native.workspaceId, native.session.id);
    const events = await native.session.readEvents(0);
    const nativeView = nativeForeground(events);
    const audit = auditForeground({...nativeView, receipts: db.receipts, cards: db.cards});
    observed = {
      name: 'front-two-review-empty',
      expectedBody: FRONT_TWO.body,
      frontReceipts: db.receipts,
      reviewInputs: payloads.map(reviewInputView),
      reviewPayloads: payloads,
      task,
      tasks,
      localCardCount: db.cards.length,
      cards: db.cards,
      cardEvidence: db.cardEvidence,
      feedbacks: db.feedbacks,
      relations: db.relations,
      searchable,
      turnEvents,
      ...nativeView,
      audit,
      auditInput: {...nativeView, receipts: db.receipts, cards: db.cards},
      reviewRequests,
    };
  });
  return observed;
}

async function scenarioCommittedBeforeAbort(t) {
  const userText = `请记住这条项目经验并补充证据：${FRONT_TWO.body} ${FRONT_TWO.extra}`;
  const add = addOperation({
    title: FRONT_TWO.title,
    content: FRONT_TWO.body,
    applicability: '本项目发布流程',
    quote: '发布前必须运行离线冒烟套件',
  });
  let stage = 'add';
  async function* stream(options) {
    if (isReviewRequest(options)) {
      yield* textChunks('An aborted foreground turn must not reach automatic review.');
      return;
    }
    if (stage === 'add') {
      stage = 'observe';
      yield* toolCallChunks({id: 'abort-add-1', name: WRITE, arguments: add});
      return;
    }
    if (stage === 'observe') {
      const cardId = cardIdFromToolMessages(options.messages);
      assert.ok(cardId, 'first foreground tool result did not expose the stored cardId');
      stage = 'complete';
      yield* toolCallChunks({
        id: 'abort-observe-1',
        name: WRITE,
        arguments: {
          action: 'observe',
          target: {domain: 'personal', cardId},
          evidence: [{kind: 'tool', ordinal: 1, quote: '"local":"committed"'}],
        },
      });
      return;
    }
    yield* textChunks('unexpected continuation after cancellation');
  }

  const control = {agent: null, commits: 0, cancelled: false};
  const transformPorts = ports => ({
    ...ports,
    async commitLearning(grant, request) {
      const receipt = await ports.commitLearning(grant, request);
      if (request?.key?.kind === 'foreground') {
        control.commits += 1;
        if (control.commits === 2 && !control.cancelled) {
          control.cancelled = true;
          control.agent.cancel({kind: 'user'});
        }
      }
      return receipt;
    },
  });

  let observed;
  await capture(t, {review: {idleMs: 5000, minIntervalMs: 5000, fallbackMs: 5000}}, stream, transformPorts, async native => {
    control.agent = native.agent;
    const turnEvents = await sendTurn(native, userText);
    // One full idle interval: the aborted turn must not enqueue or start any review.
    await sleep(5400);
    const tasks = await statusTasks(native);
    const model = native.wire.filter(entry => entry.kind === 'model');
    const reviewRequests = model.filter(isReviewRequest);
    const db = readDatabase(native.dataDir, native.workspaceId, native.session.id);
    const events = await native.session.readEvents(0);
    const nativeView = nativeForeground(events);
    const audit = auditForeground({...nativeView, receipts: db.receipts, cards: db.cards});
    const turnEnd = turnEvents.find(event => event.type === 'turn/end');
    observed = {
      name: 'committed-before-abort',
      frontReceipts: db.receipts,
      attempts: db.attempts,
      cards: db.cards,
      localCardCount: db.cards.length,
      cardEvidence: db.cardEvidence,
      expectedBody: FRONT_TWO.body,
      task: null,
      tasks,
      reviewRequests,
      turnEvents,
      turnEnd,
      ...nativeView,
      audit,
      auditInput: {...nativeView, receipts: db.receipts, cards: db.cards},
    };
  });
  return observed;
}

async function scenarioLostReturnCompleted(t) {
  const rule = Object.freeze({
    title: '丢返回后仍已提交的规则',
    body: '写工具丢返回时，已提交的本地规则也必须被后台复盘。',
    extra: '写工具丢返回不代表没有保存。',
  });
  const userText = `请记住：${rule.body} ${rule.extra}`;
  const add = addOperation({
    title: rule.title,
    content: rule.body,
    applicability: '丢返回验收',
    quote: '写工具丢返回时',
  });
  let foregroundStage = 'add';
  async function* stream(options) {
    if (isReviewRequest(options)) {
      yield* toolCallChunks({
        id: 'lost-return-review-empty',
        name: REVIEW_TOOL,
        arguments: {operations: [], summary: '两条前台写入均已提交且正文完整，无需重复新增。'},
      });
      return;
    }
    if (foregroundStage === 'add') {
      foregroundStage = 'search';
      yield* toolCallChunks({id: 'lost-return-add-1', name: WRITE, arguments: add});
      return;
    }
    if (foregroundStage === 'search') {
      foregroundStage = 'observe';
      yield* toolCallChunks({
        id: 'lost-return-search-1',
        name: READ_SEARCH,
        arguments: {domain: 'personal', query: '写工具丢返回', limit: 5},
      });
      return;
    }
    if (foregroundStage === 'observe') {
      const searchText = lastToolResult(options.messages);
      let cardId;
      try {
        const page = JSON.parse(searchText);
        cardId = (page.items ?? []).find(item => typeof item?.cardId === 'string')?.cardId;
      } catch {
        cardId = undefined;
      }
      assert.ok(cardId, `real foreground read did not reveal the committed cardId: ${searchText}`);
      foregroundStage = 'reply';
      yield* toolCallChunks({
        id: 'lost-return-observe-1',
        name: WRITE,
        arguments: {
          action: 'observe',
          target: {domain: 'personal', cardId},
          evidence: [{kind: 'tool', ordinal: 2, quote: rule.title}],
        },
      });
      return;
    }
    yield* textChunks('已通过真实查询找回卡片并补充证据。');
  }

  const control = {thrown: false};
  const transformPorts = ports => ({
    ...ports,
    async commitLearning(grant, request) {
      const receipt = await ports.commitLearning(grant, request);
      if (request?.key?.kind === 'foreground' && !control.thrown) {
        control.thrown = true;
        // The row and receipt are already committed by the real call. Throw only
        // in this observer boundary to emulate a cancelled/lost tool return.
        throw new Error('simulated lost return after local commit');
      }
      return receipt;
    },
  });

  let observed;
  await capture(t, {review: {idleMs: 5000, minIntervalMs: 5000, fallbackMs: 5000}}, stream, transformPorts, async native => {
    const turnEvents = await sendTurn(native, userText);
    const turnEnd = turnEvents.find(event => event.type === 'turn/end');
    assert.equal(turnEnd?.data?.reason?.kind, 'completed');
    const tasks = await waitFor(async () => {
      const items = await statusTasks(native);
      if (items.length === 0) return null;
      return items.every(task => task.state !== 'running') ? items : null;
    }, {timeout: 15000, label: 'review after a lost tool return'});
    const task = tasks.find(item => item.trigger === 'auto' && item.state === 'succeeded');
    assert.ok(task, `expected automatic empty review success: ${JSON.stringify(tasks)}`);
    const model = native.wire.filter(entry => entry.kind === 'model');
    const reviewRequests = model.filter(isReviewRequest);
    const payloads = reviewRequests.map(reviewPayload).filter(Boolean);
    const db = readDatabase(native.dataDir, native.workspaceId, native.session.id);
    const allEvents = await native.session.readEvents(0);
    const nativeView = nativeForeground(allEvents);
    const audit = auditForeground({...nativeView, receipts: db.receipts, cards: db.cards});
    const turnToolResults = turnEvents.filter(event => event.type === 'tool/result').map(event => ({
      seq: event.seq,
      callId: event.data?.message?.toolCallId,
      isError: event.data?.message?.isError === true,
      text: messageText(event.data?.message),
    }));
    observed = {
      name: 'lost-return-completed',
      expectedBody: rule.body,
      expectedTitle: rule.title,
      frontReceipts: db.receipts,
      attempts: db.attempts,
      cards: db.cards,
      localCardCount: db.cards.length,
      cardEvidence: db.cardEvidence,
      task,
      tasks,
      reviewPayloads: payloads,
      reviewInputs: payloads.map(reviewInputView),
      reviewRequests,
      turnEvents,
      turnToolResults,
      turnEnd,
      ...nativeView,
      audit,
      auditInput: {...nativeView, receipts: db.receipts, cards: db.cards},
    };
  });
  return observed;
}

async function scenarioBlockedMidLoop(t) {
  const seeded = addOperation({
    title: `旧规则 ${SENTINEL}`,
    content: `${SENTINEL}：旧规则要求先改配置再构建。`,
    applicability: '禁用验收',
    quote: `${SENTINEL} 旧规则`,
  });
  let foregroundStage = 'seed';
  let reviewStep = 0;
  async function* stream(options) {
    if (isReviewRequest(options)) {
      reviewStep += 1;
      if (reviewStep === 1) {
        // The loop has already passed its pre-first-call visibility gate here.
        // Arm the owner disable so it lands after the first investigation step.
        blockArmed = true;
        yield* toolCallChunks({
          id: 'blocked-search-1',
          name: 'search_memory',
          arguments: {query: SENTINEL},
        });
        return;
      }
      yield* toolCallChunks({
        id: 'blocked-submit-1',
        name: REVIEW_TOOL,
        arguments: {operations: [], summary: '调查后无需补充。'},
      });
      return;
    }
    if (foregroundStage === 'seed') {
      foregroundStage = 'seed-reply';
      yield* toolCallChunks({id: 'blocked-seed-1', name: WRITE, arguments: seeded});
      return;
    }
    if (foregroundStage === 'seed-reply') {
      foregroundStage = 'done';
      yield* textChunks('旧规则已记下。');
      return;
    }
    yield* textChunks('请核对旧规则。');
  }

  let sentinelCardId;
  let sentinelRevision;
  let ownerCall;
  let wire;
  let blockArmed = false;
  let blockApplied = false;
  let blockReply = null;
  let modelCountAtBlock = 0;
  const transformPorts = ports => ({
    ...ports,
    async checkVisible(grant, refs) {
      if (blockArmed && Array.isArray(refs) && refs.some(ref => ref?.cardId === sentinelCardId)) {
        blockArmed = false;
        const manage = await ownerCall('/memory-portal-memory', 'manage', {
          domain: 'personal',
          workspaceId: grant.workspaceId,
          command: {
            action: 'visibility',
            cardId: sentinelCardId,
            state: 'blocked',
            expectedStateVersion: 0,
            reason: `${SENTINEL} owner disables card between review steps`,
          },
          confirmed: true,
          expectedRevision: sentinelRevision,
        });
        blockReply = manage;
        assert.equal(manage.ok, true, JSON.stringify(manage));
        blockApplied = true;
        modelCountAtBlock = wire.filter(entry => entry.kind === 'model').length;
      }
      return ports.checkVisible(grant, refs);
    },
  });

  let observed;
  await capture(t, {review: {enabled: true}}, stream, transformPorts, async native => {
    ownerCall = native.call;
    wire = native.wire;
    const seedEvents = await sendTurn(native, `请记住 ${SENTINEL} 旧规则：先改配置再构建。`);
    const seedResult = seedEvents.find(event => event.type === 'tool/result');
    assert.ok(seedResult, 'seeding foreground write did not produce a native tool result');
    const receipt = JSON.parse(messageText(seedResult.data.message));
    sentinelCardId = receiptCardId(receipt);
    const before = await preview(native);
    const read = await native.call('/memory-portal-memory', 'read', {
      domain: 'personal',
      workspaceId: native.workspaceId,
      operation: 'detail',
      input: {cardId: sentinelCardId, view: 'full'},
    });
    assert.equal(read.ok, true, JSON.stringify(read));
    sentinelRevision = read.value.revision;
    const turn = before.value.turns.find(item => item.turn === before.value.turns.at(-1).turn);
    assert.ok(turn, JSON.stringify(before));
    // Turn 2 is the normally completed turn under review; the seed turn stays unreviewed.
    const secondEvents = await sendTurn(native, '请按正常流程调查刚才那条旧规则是否仍然适用。');
    const previewAfter = await preview(native);
    const secondTurn = previewAfter.value.turns.find(item => item.turn === turn.turn + 1);
    assert.ok(secondTurn, JSON.stringify(previewAfter));
    void secondEvents;
    const task = await distill(native, [turnRef(secondTurn)], false);
    await sleep(80);
    const model = native.wire.filter(entry => entry.kind === 'model');
    const reviewRequests = model.filter(isReviewRequest);
    const afterBlock = model.slice(modelCountAtBlock);
    const db = readDatabase(native.dataDir, native.workspaceId, native.session.id);
    const visibility = new DatabaseSync(join(native.dataDir, 'personal.sqlite'), {readOnly: true});
    let visibilityRow;
    try {
      visibilityRow = visibility.prepare('SELECT card_id, state, state_version, updated_by, reason FROM visibility WHERE card_id = ?').get(sentinelCardId);
    } finally {
      visibility.close();
    }
    const readAfter = await native.call('/memory-portal-memory', 'read', {
      domain: 'personal',
      workspaceId: native.workspaceId,
      operation: 'search',
      input: {query: SENTINEL},
    });
    assert.equal(readAfter.ok, true, JSON.stringify(readAfter));
    const firstReview = reviewRequests[0] ?? null;
    observed = {
      name: 'blocked-mid-loop',
      seededCardId: sentinelCardId,
      task,
      tasks: await statusTasks(native),
      blockApplied,
      blockReply,
      visibility: visibilityRow,
      afterBlock,
      reviewRequests,
      firstReviewTools: firstReview ? toolNames(firstReview) : [],
      localCardCount: db.cards.length,
      cards: db.cards,
      searchAfterBlock: readAfter.value.value,
      auditInput: {...nativeForeground(await native.session.readEvents(0)), receipts: db.receipts, cards: db.cards},
    };
  });
  return observed;
}

async function scenarioFeedbackOnly(t) {
  const title = '提交前先运行相关测试';
  const content = '修改代码后先运行相关测试，确认全部通过再提交。';
  const confirmation = '我确认这个做法在本项目有效：修改代码后先运行相关测试。';
  const userText = `请记住：${content} ${confirmation}`;
  const add = addOperation({
    title,
    content,
    applicability: '本项目代码修改',
    quote: '确认全部通过再提交',
  });
  let foregroundStage = 'add';
  const reviewComment = '用户在本轮直接确认这条经验有效。';
  let reviewFeedback;
  async function* stream(options) {
    if (isReviewRequest(options)) {
      const payload = reviewPayload(options);
      const card = payload.input.writtenCards[0];
      assert.ok(card?.cardRef, 'review input is missing the foreground written card');
      const userRef = payload.input.turns[0].events.find(event => event.role === 'user')?.ref;
      assert.ok(userRef, 'review input is missing the user event reference');
      reviewFeedback = {
        action: 'feedback',
        target: card.cardRef,
        verdict: 'verified',
        basis: 'user',
        comment: reviewComment,
        evidence: [userRef],
      };
      yield* toolCallChunks({
        id: 'feedback-only-submit',
        name: REVIEW_TOOL,
        arguments: {operations: [reviewFeedback], summary: '只追加一条可定位到用户确认的评价。'},
      });
      return;
    }
    if (foregroundStage === 'add') {
      foregroundStage = 'reply';
      yield* toolCallChunks({id: 'feedback-only-add', name: WRITE, arguments: add});
      return;
    }
    yield* textChunks('已记录，等待确认性评价。');
  }

  let observed;
  await capture(t, {review: {enabled: true}}, stream, null, async native => {
    const events = await sendTurn(native, userText);
    const current = await preview(native);
    assert.equal(current.value.turns.length, 1, JSON.stringify(current));
    const task = await distill(native, [turnRef(current.value.turns[0])], false);
    const db = readDatabase(native.dataDir, native.workspaceId, native.session.id);
    const nativeView = nativeForeground(events);
    const audit = auditForeground({...nativeView, receipts: db.receipts, cards: db.cards});
    const card = db.cards[0];
    assert.ok(card, 'expected one foreground card');
    const detail = await native.call('/memory-portal-memory', 'read', {
      domain: 'personal',
      workspaceId: native.workspaceId,
      operation: 'detail',
      input: {cardId: card.card_id, view: 'full'},
    });
    assert.equal(detail.ok, true, JSON.stringify(detail));
    const userEvent = events.find(event => event.type === 'user/message');
    observed = {
      name: 'feedback-only',
      task,
      cards: db.cards,
      localCardCount: db.cards.length,
      feedbacks: db.feedbacks,
      feedbackEvidence: db.feedbackEvidence,
      relations: db.relations,
      frontReceipts: db.receipts,
      reviewInputs: native.wire.filter(entry => entry.kind === 'model').filter(isReviewRequest).map(reviewPayload).map(reviewInputView),
      submittedFeedback: reviewFeedback,
      reviewComment,
      userEventSeq: userEvent?.seq ?? null,
      detail: detail.value.value,
      ...nativeView,
      audit,
      auditInput: {...nativeView, receipts: db.receipts, cards: db.cards},
    };
  });
  return observed;
}

async function scenarioCounterexample(t) {
  const oldTitle = '只改配置即可修复构建失败';
  const oldBody = '只改配置就能消除构建失败，不需要其他操作。';
  const badAdvice = '只改配置就能消除构建失败';
  const correction = '更正：只改配置不能修复构建失败，必须重启会话后配置才生效。';
  const newTitle = '构建配置修改后需重启会话';
  const newBody = '只改配置不能消除构建失败，必须重启会话后配置才生效。';
  const relationDescription = '旧经验遗漏了重启会话这一步，单改配置不足。';
  const oldAdd = addOperation({
    title: oldTitle,
    content: oldBody,
    applicability: '本项目构建排障',
    quote: badAdvice,
  });
  let foregroundStage = 'seed';
  let reviewSubmitted;
  async function* stream(options) {
    if (isReviewRequest(options)) {
      const payload = reviewPayload(options);
      const input = payload.input;
      const candidate = input.candidates.find(card => card.title === oldTitle)
        ?? input.cardRefs.find(entry => entry.source === 'candidate');
      assert.ok(candidate?.cardRef, `old card was not projected as a review candidate: ${JSON.stringify(input.candidates)}`);
      const userRef = input.turns[0].events.find(event => event.role === 'user')?.ref;
      assert.ok(userRef, 'missing current-turn user event reference');
      const operations = [
        {
          action: 'feedback',
          target: candidate.cardRef,
          verdict: 'refuted',
          basis: 'user',
          comment: '用户报告反例：只改配置后构建仍然失败。',
          evidence: [userRef],
        },
        {
          action: 'add',
          as: 'replacement',
          shareScope: 'personal',
          kind: 'fact',
          title: newTitle,
          content: newBody,
          applicability: '本项目构建排障',
          sourceType: 'user_assertion',
          evidence: [userRef],
        },
        {
          action: 'link',
          from: 'replacement',
          to: candidate.cardRef,
          description: relationDescription,
        },
      ];
      reviewSubmitted = {
        targetRef: candidate.cardRef,
        targetCardId: candidate.cardId,
        operations,
      };
      yield* toolCallChunks({
        id: 'counterexample-submit',
        name: REVIEW_TOOL,
        arguments: {operations, summary: '证伪旧卡一次，新增替代经验并以自然语言关联。'},
      });
      return;
    }
    if (foregroundStage === 'seed') {
      foregroundStage = 'seed-reply';
      yield* toolCallChunks({id: 'counterexample-seed-add', name: WRITE, arguments: oldAdd});
      return;
    }
    if (foregroundStage === 'seed-reply') {
      foregroundStage = 'done';
      yield* textChunks('旧经验已记下。');
      return;
    }
    yield* textChunks('已收到更正。');
  }

  let observed;
  await capture(t, {review: {enabled: true}}, stream, null, async native => {
    const firstEvents = await sendTurn(native, `请记住旧经验：${badAdvice}。`);
    const current = await preview(native);
    assert.equal(current.value.turns.length, 1);
    const oldCardId = receiptCardId(JSON.parse(messageText(firstEvents.find(event => event.type === 'tool/result').data.message)));
    const secondEvents = await sendTurn(native, `请更正此前那条旧经验：${correction}`);
    assert.ok(secondEvents.some(event => event.type === 'turn/end'));
    const beforeReview = await preview(native);
    assert.equal(beforeReview.value.turns.length, 2, JSON.stringify(beforeReview));
    const targetTurn = beforeReview.value.turns.find(item => item.turn === 2);
    assert.ok(targetTurn, JSON.stringify(beforeReview));
    const task = await distill(native, [turnRef(targetTurn)], false);
    const db = readDatabase(native.dataDir, native.workspaceId, native.session.id);
    const events = await native.session.readEvents(0);
    const nativeView = nativeForeground(events);
    const audit = auditForeground({...nativeView, receipts: db.receipts, cards: db.cards});
    const oldDetail = await native.call('/memory-portal-memory', 'read', {
      domain: 'personal',
      workspaceId: native.workspaceId,
      operation: 'detail',
      input: {cardId: oldCardId, view: 'full'},
    });
    assert.equal(oldDetail.ok, true, JSON.stringify(oldDetail));
    const newCard = db.cards.find(card => card.card_id !== oldCardId);
    assert.ok(newCard, 'counterexample did not create the replacement card');
    const newDetail = await native.call('/memory-portal-memory', 'read', {
      domain: 'personal',
      workspaceId: native.workspaceId,
      operation: 'detail',
      input: {cardId: newCard.card_id, view: 'full'},
    });
    assert.equal(newDetail.ok, true, JSON.stringify(newDetail));
    observed = {
      name: 'counterexample',
      task,
      cards: db.cards,
      localCardCount: db.cards.length,
      oldCardId,
      newCardId: newCard.card_id,
      oldTitle,
      oldBody,
      newTitle,
      newBody,
      relationDescription,
      feedbacks: db.feedbacks,
      feedbackEvidence: db.feedbackEvidence,
      relations: db.relations,
      oldDetail: oldDetail.value.value,
      newDetail: newDetail.value.value,
      reviewSubmitted,
      reviewInputs: native.wire.filter(entry => entry.kind === 'model').filter(isReviewRequest).map(reviewPayload).map(reviewInputView),
      frontReceipts: db.receipts,
      ...nativeView,
      audit,
      auditInput: {...nativeView, receipts: db.receipts, cards: db.cards},
    };
  });
  return observed;
}

async function scenarioInterruptAndManual(t) {
  const total = 20;
  let releaseHeld;
  let markHeldStarted;
  const held = new Promise(resolve => { releaseHeld = resolve; });
  const heldStarted = new Promise(resolve => { markHeldStarted = resolve; });
  const reviewPayloads = [];
  let heldTaskId = null;

  async function* stream(options) {
    if (isReviewRequest(options)) {
      const payload = reviewPayload(options);
      reviewPayloads.push(payload);
      const trigger = payload.task.trigger;
      const turns = payload.task.turns.map(turn => turn.turn);
      if (trigger === 'auto' && turns.includes(11)) {
        heldTaskId = payload.task.taskId;
        markHeldStarted(payload);
        await held;
        return;
      }
      yield* toolCallChunks({
        id: `submit-${payload.task.taskId}`,
        name: REVIEW_TOOL,
        arguments: {operations: [], summary: '本批无需新增，确认既有前台内容即可。'},
      });
      return;
    }
    yield* textChunks('已收到本轮合成会话内容。');
  }

  let observed;
  await capture(t, {review: {idleMs: 5000, minIntervalMs: 5000, fallbackMs: 5000, batchTurns: 5}}, stream, null, async native => {
    for (let index = 1; index <= 10; index += 1) {
      await sendTurn(native, `请记住第 ${index} 条合成会话笔记：TURN-${String(index).padStart(2, '0')}。`);
    }
    const firstTen = await preview(native);
    assert.equal(firstTen.value.turns.length, 10, JSON.stringify(firstTen));
    const preclaimed = await distill(native, firstTen.value.turns.map(turnRef), false);
    assert.equal(preclaimed.state, 'succeeded', JSON.stringify(preclaimed));
    for (let index = 11; index <= 15; index += 1) {
      await sendTurn(native, `请记住第 ${index} 条合成会话笔记：TURN-${String(index).padStart(2, '0')}。`);
    }
    await Promise.race([
      heldStarted,
      sleep(15000).then(() => { throw new Error('auto review task 11-15 did not start'); }),
    ]);
    const running = await waitFor(async () => {
      const items = await statusTasks(native);
      const hit = items.find(task => task.trigger === 'auto' && task.state === 'running' && task.selection.turns.some(turn => turn.turn === 11));
      return hit ?? null;
    }, {timeout: 3000, label: 'running task 11-15'});
    assert.equal(running.taskId, heldTaskId);
    await sendTurn(native, `TURN-16。请记住第 16 条合成会话笔记：TURN-16。`);
    const interrupted = await waitFor(async () => {
      const items = await statusTasks(native);
      return items.find(task => task.taskId === heldTaskId && task.state === 'interrupted') ?? null;
    }, {timeout: 8000, label: 'task 11-15 interruption'});
    releaseHeld();
    for (let index = 17; index <= 20; index += 1) {
      await sendTurn(native, `请记住第 ${index} 条合成会话笔记：TURN-${String(index).padStart(2, '0')}。`);
    }
    const autoAfter = await waitFor(async () => {
      const items = await statusTasks(native);
      const hit = items.find(task => task.trigger === 'auto' && task.state === 'succeeded'
        && task.selection.turns.some(turn => turn.turn === 16));
      return hit ?? null;
    }, {timeout: 15000, label: 'automatic review of 16-20'});
    const beforeRedo = await allTurns(native);
    const redoTurns = beforeRedo.value.turns.filter(turn => turn.turn >= 11 && turn.turn <= 15).map(turnRef);
    assert.equal(redoTurns.length, 5, JSON.stringify(beforeRedo));
    const redo = await distill(native, redoTurns, true);
    assert.equal(redo.state, 'succeeded', JSON.stringify(redo));
    const tasks = await statusTasks(native);
    const db = readDatabase(native.dataDir, native.workspaceId, native.session.id);
    observed = {
      name: 'interrupt-and-manual',
      preclaimed,
      interrupted,
      autoAfter,
      redo,
      tasks,
      dbTasks: db.tasks,
      reviewPayloads,
      reviewInputs: reviewPayloads.map(reviewInputView),
      localCardCount: db.cards.length,
    };
  });
  return observed;
}

async function runSwitchCase(t, {active, review}) {
  let streamed;
  const autoPayloads = [];
  async function* stream(options) {
    if (isReviewRequest(options)) {
      const payload = reviewPayload(options);
      if (payload.task.trigger === 'auto') {
        autoPayloads.push(payload);
        yield* toolCallChunks({
          id: `switch-auto-${active}-${review}`,
          name: REVIEW_TOOL,
          arguments: {operations: [], summary: '自动检查无需新增。'},
        });
        return;
      }
      const userRef = payload.input.turns[0].events.find(event => event.role === 'user')?.ref;
      assert.ok(userRef, 'switch review is missing its user event ref');
      yield* toolCallChunks({
        id: `switch-review-${active}-${review}`,
        name: REVIEW_TOOL,
        arguments: {
          operations: [{
            action: 'add',
            shareScope: 'personal',
            kind: 'fact',
            title: `手动复盘可用-${active}-${review}`,
            content: `activeLearning=${active} review=${review} 时 owner 确认的手动复盘仍然成功。`,
            applicability: '开关验收',
            sourceType: 'agent_observation',
            evidence: [userRef],
          }],
          summary: '开关组合下手动复盘写入一张本地卡。',
        },
      });
      return;
    }
    const request = options;
    streamed = {
      tools: toolNames(request),
      guidance: activeGuidanceIn(request),
    };
    yield* textChunks('开关组合检查完成。');
  }

  let observed;
  await capture(t, {
    activeLearning: {enabled: active},
    review: {enabled: review, idleMs: 5000, minIntervalMs: 5000, fallbackMs: 5000},
  }, stream, null, async native => {
    const events = await sendTurn(native, `请记住开关组合检查 activeLearning=${active} review=${review}。`);
    assert.ok(streamed, 'foreground model request was not observed');
    assert.ok(events.some(event => event.type === 'turn/end'));
    let autoTask = null;
    let tasksAfterWindow = [];
    if (review) {
      const items = await waitFor(async () => {
        const current = await statusTasks(native);
        const hit = current.find(item => item.trigger === 'auto' && item.state !== 'running');
        return hit ? current : null;
      }, {timeout: 15000, label: `automatic review for activeLearning=${active},review=${review}`});
      autoTask = items.find(item => item.trigger === 'auto');
      tasksAfterWindow = items;
    } else {
      // Cross a complete idle/fallback window while automatic review is disabled.
      await sleep(5600);
      tasksAfterWindow = await statusTasks(native);
    }
    const current = await preview(native);
    assert.equal(current.value.turns.length, 1, JSON.stringify(current));
    const task = await distill(native, [turnRef(current.value.turns[0])], review);
    const tasks = await statusTasks(native);
    const db = readDatabase(native.dataDir, native.workspaceId, native.session.id);
    observed = {
      activeLearning: active,
      review,
      foregroundToolNames: streamed.tools,
      hasWriteTool: streamed.tools.includes(WRITE),
      hasFeedbackTool: streamed.tools.includes(FEEDBACK),
      hasGuidance: streamed.guidance,
      autoTask,
      tasksAfterWindow,
      autoPayloads,
      task,
      taskCount: tasks.length,
      tasks,
      localCardCount: db.cards.length,
      cards: db.cards,
      manualTrigger: task.trigger,
      manualRedo: task.redo,
    };
  });
  return observed;
}

async function scenarioFourSwitches(t) {
  const cases = [];
  for (const active of [true, false]) {
    for (const review of [true, false]) {
      await t.test(`activeLearning=${active},review=${review}`, async child => {
        cases.push(await runSwitchCase(child, {active, review}));
      });
    }
  }
  return {cases};
}

async function scenarioDuplicateNegative(t) {
  const content = '同一轮脚本故意重复记录一条相同的经验。';
  const op = addOperation({
    title: '重复写入负对照',
    content,
    applicability: '负对照',
    quote: '故意重复记录',
  });
  let stage = 'duplicate';
  async function* stream(options) {
    if (isReviewRequest(options)) {
      yield* textChunks('review disabled for negative control');
      return;
    }
    if (stage === 'duplicate') {
      stage = 'reply';
      yield* toolCallsChunks([
        {id: 'duplicate-add-1', name: WRITE, arguments: op},
        {id: 'duplicate-add-2', name: WRITE, arguments: op},
      ]);
      return;
    }
    yield* textChunks('重复写入已完成。');
  }
  let observed;
  await capture(t, {review: {enabled: false}}, stream, null, async native => {
    const events = await sendTurn(native, '请故意重复记录：同一轮脚本故意重复记录一条相同的经验。');
    await sleep(100);
    const db = readDatabase(native.dataDir, native.workspaceId, native.session.id);
    const rest = await native.session.readEvents(0);
    const nativeView = nativeForeground(rest);
    observed = {
      name: 'duplicate-write-negative',
      events,
      ...nativeView,
      cards: db.cards,
      localCardCount: db.cards.length,
      frontReceipts: db.receipts,
      audit: auditForeground({...nativeView, receipts: db.receipts, cards: db.cards}),
    };
  });
  return observed;
}

export async function runScenario(t, name) {
  switch (name) {
    case 'front-two-review-empty': return scenarioFrontTwoReviewEmpty(t);
    case 'complete-with-no-new-card': return scenarioFrontTwoReviewEmpty(t);
    case 'committed-before-abort': return scenarioCommittedBeforeAbort(t);
    case 'lost-return-completed': return scenarioLostReturnCompleted(t);
    case 'blocked-mid-loop': return scenarioBlockedMidLoop(t);
    case 'feedback-only': return scenarioFeedbackOnly(t);
    case 'counterexample': return scenarioCounterexample(t);
    case 'interrupt-and-manual': return scenarioInterruptAndManual(t);
    case 'four-switches': return scenarioFourSwitches(t);
    case 'duplicate-write-negative': return scenarioDuplicateNegative(t);
    default: throw new Error(`unknown learning e2e scenario: ${name}`);
  }
}

const SCENARIOS = new Map([
  ['front-two-review-empty', async t => {
    const r = await runScenario(t, 'front-two-review-empty');
    assert.equal(r.frontReceipts.length, 2);
    assert.equal(r.reviewInputs[0].writes[0].cards[0].content, r.expectedBody);
    assert.equal(r.reviewInputs[0].writtenCards[0].content, r.expectedBody);
    assert.equal(r.task.state, 'succeeded');
    assert.equal(r.task.stats.added, 0);
    assert.equal(r.localCardCount, 1);
    assert.equal(r.task.stats.reviewedWrites, 2);
    assert.equal(r.task.stats.feedbacks, 0);
    assert.equal(r.task.stats.relations, 0);
    assert.equal(r.feedbacks.length, 0);
    assert.equal(r.relations.length, 0);
    assert.equal(r.searchable, true);
    assert.deepEqual(r.audit, []);
    assertAuditClean(r.auditInput);
    assert.deepEqual(r.auditInput.nativeCalls.map(call => call.name), [WRITE, WRITE]);
    assert.ok(r.nativeResults.every(result => result.isError === false));
    assert.deepEqual(r.frontReceipts.map(receipt => receipt.key.callId).sort(), r.nativeCalls.map(call => call.callId).sort());
    const turnStartSeq = r.turnEvents.find(event => event.type === 'turn/start').seq;
    for (const receipt of r.frontReceipts) {
      assert.equal(receipt.state, 'committed');
      assert.equal(receipt.key.rootCallId, receipt.key.callId);
      assert.equal(receipt.key.startSeq, turnStartSeq);
      assert.equal(receipt.actorType, 'agent');
      assert.equal(receipt.actorId, 'agent:portal-learning-session');
      assert.deepEqual(receipt.receipt.items.map(item => item.local), ['committed']);
    }
    const rawSerialized = JSON.stringify(r.reviewPayloads[0]);
    assert.ok(rawSerialized.includes(r.expectedBody), 'the body actually sent to the review model was lost');
    const reviewTurn = r.reviewInputs[0].turns[0];
    assert.ok(!reviewTurn.events.some(event => event.role === 'tool'));
    const markers = r.reviewInputs[0].tools.filter(entry => entry.toolName === WRITE);
    assert.equal(markers.length, 2);
    assert.equal(new Set(markers.map(entry => entry.ref)).size, 2);
    assert.ok(markers.every(entry => entry.reprojectRequired && entry.omitted && entry.turn === reviewTurn.turn));
    assert.doesNotMatch(JSON.stringify(markers), /发布前必须/);
    assert.equal(r.reviewInputs[0].writes[0].action, 'add');
    assert.equal(r.reviewInputs[0].writes[1].action, 'observe');

    // Negative controls use the real observation and remove exactly one required receipt.
    const missing = auditForeground({...r.auditInput, receipts: r.frontReceipts.slice(0, 1)});
    assert.ok(missing.some(item => item.code === 'missing_receipt'), JSON.stringify(missing));
    assert.throws(() => assertAuditClean({...r.auditInput, receipts: r.frontReceipts.slice(0, 1)}));
    // A duplicate copy of a required receipt is also detected rather than silently counted twice.
    const doubled = auditForeground({...r.auditInput, receipts: [...r.frontReceipts, r.frontReceipts[0]]});
    assert.ok(doubled.some(item => item.code === 'duplicate_receipt'), JSON.stringify(doubled));
    // Restore the untouched observation after both negative controls; the positive remains green.
    assert.deepEqual(r.audit, []);
    assertAuditClean(r.auditInput);
  }],
  ['committed-before-abort', async t => {
    const r = await runScenario(t, 'committed-before-abort');
    assert.equal(r.frontReceipts.length, 2);
    assert.ok(r.frontReceipts.every(receipt => receipt.state === 'committed'));
    assert.deepEqual(r.frontReceipts.map(receipt => receipt.action), ['add', 'observe']);
    assert.deepEqual(r.frontReceipts.map(receipt => receipt.receipt.items[0].local), ['committed', 'committed']);
    assert.equal(r.localCardCount, 1);
    assert.equal(r.cardEvidence.length, 2);
    assert.equal(r.cards[0].content, r.expectedBody);
    assert.equal(r.turnEnd.data.reason.kind, 'aborted');
    assert.equal(r.nativeCalls.length, 2);
    assert.deepEqual(r.nativeCalls.map(call => call.name), [WRITE, WRITE]);
    assert.equal(r.nativeResults.length, 2);
    assert.notEqual(r.nativeResults[0].isError, true);
    assert.equal(r.nativeResults[1].isError, true);
    assert.match(r.nativeResults[1].text, /abort/i);
    assert.deepEqual(r.audit, []);
    assertAuditClean(r.auditInput);
    assert.deepEqual(r.reviewRequests, []);
    assert.deepEqual(r.tasks, []);
    assert.deepEqual(r.attempts.filter(row => row.key.kind === 'foreground').map(row => row.state), ['committed', 'committed']);
    assert.deepEqual(r.attempts.filter(row => row.key.kind === 'foreground').map(row => row.key.callId).sort(),
      r.nativeCalls.map(call => call.callId).sort());
    // The committed receipt wins over the terminal ABORTED presentation; both
    // foreground calls carry the same real open-turn start sequence.
    const turnStartSeq = r.turnEvents.find(event => event.type === 'turn/start').seq;
    assert.ok(r.attempts.filter(row => row.key.kind === 'foreground')
      .every(row => row.key.startSeq === turnStartSeq && row.key.rootCallId === row.key.callId));
  }],
  ['lost-return-completed', async t => {
    const r = await runScenario(t, 'lost-return-completed');
    assert.equal(r.turnEnd.data.reason.kind, 'completed', 'this case must be a normal completed foreground turn');
    assert.equal(r.frontReceipts.length, 2);
    assert.ok(r.frontReceipts.every(receipt => receipt.state === 'committed'));
    assert.deepEqual(r.frontReceipts.map(receipt => receipt.action), ['add', 'observe']);
    assert.deepEqual(r.frontReceipts.map(receipt => receipt.receipt.items[0].local), ['committed', 'committed']);
    assert.equal(r.localCardCount, 1);
    assert.equal(r.cards[0].content, r.expectedBody);
    assert.equal(r.cards[0].title, r.expectedTitle);
    assert.equal(r.cardEvidence.length, 2);
    assert.equal(r.nativeCalls.length, 2);
    assert.deepEqual(r.nativeCalls.map(call => call.name), [WRITE, WRITE]);
    assert.equal(r.nativeResults.length, 2);
    assert.equal(r.nativeResults[0].isError, true, 'the first add must present a failed native tool result after its real commit');
    assert.notEqual(r.nativeResults[1].isError, true);
    const allTurnResults = r.turnToolResults;
    assert.equal(allTurnResults.length, 3);
    assert.deepEqual(allTurnResults.map(result => result.isError), [true, false, false]);
    assert.equal(allTurnResults[1].callId, 'lost-return-search-1');
    assert.ok(allTurnResults[1].text.includes(r.expectedTitle), 'the real foreground query must find the committed card');
    const turnStartSeq = r.turnEvents.find(event => event.type === 'turn/start').seq;
    for (const receipt of r.frontReceipts) {
      assert.equal(receipt.key.startSeq, turnStartSeq);
      assert.equal(receipt.key.rootCallId, receipt.key.callId);
      assert.equal(receipt.actorType, 'agent');
      assert.equal(receipt.actorId, 'agent:portal-learning-session');
    }
    assert.deepEqual(r.audit, []);
    assertAuditClean(r.auditInput);
    assert.equal(r.task.state, 'succeeded');
    assert.equal(r.task.trigger, 'auto');
    assert.equal(r.task.stats.added, 0);
    assert.equal(r.task.stats.feedbacks, 0);
    assert.equal(r.task.stats.relations, 0);
    assert.equal(r.task.stats.reviewedWrites, 2);
    const reviewInput = r.reviewInputs[0];
    assert.equal(reviewInput.writes.length, 2, 'review must consume the committed add despite the failed native result');
    assert.deepEqual(reviewInput.writes.map(attempt => attempt.action), ['add', 'observe']);
    assert.ok(reviewInput.writes.every(attempt => attempt.state === 'committed'));
    assert.equal(reviewInput.writes[0].cards[0].content, r.expectedBody);
    assert.equal(reviewInput.writtenCards.length, 1);
    assert.equal(reviewInput.writtenCards[0].content, r.expectedBody);
    const rawReview = JSON.stringify(r.reviewPayloads[0]);
    assert.ok(rawReview.includes(r.expectedBody), 'the full committed body was not sent to the real review model');
  }],
  ['blocked-mid-loop', async t => {
    const b = await runScenario(t, 'blocked-mid-loop');
    assert.ok(b.afterBlock.every(item => !JSON.stringify(item).includes(SENTINEL)));
    assert.equal(b.blockApplied, true);
    assert.equal(b.blockReply.ok, true);
    assert.equal(b.visibility.state, 'blocked');
    assert.equal(b.task.state, 'failed');
    assert.equal(b.task.reason, 'blocked');
    assert.equal(b.task.stats.modelCalls, 1);
    assert.equal(b.task.stats.toolCalls, 1);
    assert.equal(b.reviewRequests.length, 1, `expected one review model step before blocking: ${JSON.stringify({task: b.task, blockApplied: b.blockApplied})}`);
    assert.ok(b.firstReviewTools.includes('search_memory'));
    assert.equal(b.afterBlock.length, 0);
    assert.equal(b.localCardCount, 1);
    assert.equal(b.searchAfterBlock.length, 0);
    assert.ok(b.tasks.some(item => item.taskId === b.task.taskId && item.state === 'failed'));
  }],
  ['feedback-only', async t => {
    const r = await runScenario(t, 'feedback-only');
    assert.equal(r.task.state, 'succeeded');
    assert.equal(r.task.stats.added, 0);
    assert.equal(r.task.stats.feedbacks, 1);
    assert.equal(r.task.stats.relations, 0);
    assert.equal(r.localCardCount, 1);
    assert.equal(r.feedbacks.length, 1);
    assert.equal(r.feedbacks[0].verdict, 'verified');
    assert.equal(r.feedbacks[0].basis, 'user');
    assert.equal(r.feedbacks[0].comment, r.reviewComment);
    assert.equal(r.feedbacks[0].card_id, r.cards[0].card_id);
    assert.equal(r.relations.length, 0);
    assert.equal(r.feedbackEvidence.length, 1);
    assert.equal(r.feedbackEvidence[0].role, 'user');
    assert.equal(r.feedbackEvidence[0].session_id, 'portal-learning-session');
    assert.equal(r.feedbackEvidence[0].seq, r.userEventSeq);
    assert.ok(r.feedbackEvidence[0].excerpt.includes('我确认这个做法在本项目有效'));
    assert.equal(r.detail.feedbacks.length, 1);
    assert.equal(r.detail.feedbacks[0].feedbackId, r.feedbacks[0].feedback_id);
    assert.equal(r.detail.feedbacks[0].verdict, 'verified');
    assert.deepEqual(r.audit, []);
    assertAuditClean(r.auditInput);
    assert.equal(r.reviewInputs[0].writtenCards[0].content, r.cards[0].content);
    assert.equal(r.reviewInputs[0].writtenCards[0].cardRef, r.submittedFeedback.target);
  }],
  ['counterexample', async t => {
    const r = await runScenario(t, 'counterexample');
    assert.equal(r.task.state, 'succeeded');
    assert.equal(r.task.stats.added, 1);
    assert.equal(r.task.stats.feedbacks, 1);
    assert.equal(r.task.stats.relations, 1);
    assert.equal(r.localCardCount, 2);
    assert.equal(r.cards.find(card => card.card_id === r.oldCardId).content, r.oldBody);
    assert.equal(r.cards.find(card => card.card_id === r.oldCardId).share_scope, 'personal');
    assert.equal(r.cards.find(card => card.card_id === r.newCardId).content, r.newBody);
    assert.equal(r.feedbacks.length, 1);
    assert.equal(r.feedbacks[0].card_id, r.oldCardId);
    assert.equal(r.feedbacks[0].verdict, 'refuted');
    assert.equal(r.feedbacks[0].basis, 'user');
    assert.equal(r.feedbackEvidence.length, 1);
    assert.equal(r.feedbackEvidence[0].role, 'user');
    assert.ok(r.feedbackEvidence[0].excerpt.includes('只改配置不能修复构建失败'));
    assert.equal(r.relations.length, 1);
    assert.equal(r.relations[0].from_id, r.newCardId);
    assert.equal(r.relations[0].to_id, r.oldCardId);
    assert.equal(r.relations[0].description, r.relationDescription);
    assert.equal(r.oldDetail.content, r.oldBody);
    assert.equal(r.oldDetail.title, r.oldTitle);
    assert.equal(r.oldDetail.feedbacks.length, 1);
    assert.equal(r.oldDetail.feedbacks[0].verdict, 'refuted');
    assert.equal(r.oldDetail.relations.length, 1);
    assert.equal(r.oldDetail.relations[0].fromId, r.newCardId);
    assert.equal(r.oldDetail.relations[0].toId, r.oldCardId);
    assert.equal(r.newDetail.content, r.newBody);
    assert.equal(r.newDetail.relations.length, 1);
    assert.equal(r.newDetail.relations[0].fromId, r.newCardId);
    assert.equal(r.newDetail.relations[0].toId, r.oldCardId);
    assert.equal(r.reviewSubmitted.operations.filter(op => op.action === 'feedback' && op.verdict === 'refuted').length, 1);
    assert.deepEqual(r.audit, []);
    assertAuditClean(r.auditInput);
  }],
  ['interrupt-and-manual', async t => {
    const r = await runScenario(t, 'interrupt-and-manual');
    const autos = r.tasks.filter(task => task.trigger === 'auto');
    assert.equal(autos.length, 2, JSON.stringify(r.tasks));
    const interrupted = autos.find(task => task.state === 'interrupted');
    const after = autos.find(task => task.state === 'succeeded');
    assert.ok(interrupted, JSON.stringify(autos));
    assert.ok(after, JSON.stringify(autos));
    assert.deepEqual(interrupted.selection.turns.map(turn => turn.turn), [11, 12, 13, 14, 15]);
    assert.equal(interrupted.taskId, r.interrupted.taskId);
    assert.deepEqual(after.selection.turns.map(turn => turn.turn), [16, 17, 18, 19, 20]);
    assert.equal(after.trigger, 'auto');
    assert.equal(after.state, 'succeeded');
    assert.equal(r.autoAfter.taskId, after.taskId);
    assert.equal(r.redo.trigger, 'manual');
    assert.equal(r.redo.redo, true);
    assert.equal(r.redo.state, 'succeeded');
    assert.notEqual(r.redo.taskId, interrupted.taskId);
    assert.deepEqual(r.redo.selection.turns.map(turn => turn.turn), [11, 12, 13, 14, 15]);
    assert.equal(r.tasks.filter(task => task.state === 'interrupted').length, 1);
    assert.equal(r.tasks.length, 4, JSON.stringify(r.tasks.map(task => [task.trigger, task.state, task.selection.turns.map(turn => turn.turn)])));
    const oldRecord = r.tasks.find(task => task.taskId === r.interrupted.taskId);
    assert.ok(oldRecord, 'the original interrupted task record was lost');
    assert.equal(oldRecord.state, 'interrupted');
    assert.equal(oldRecord.reason, 'request_aborted');
    assert.equal(oldRecord.stats.modelCalls, 1, 'the interrupted task should have entered its first model call');
    assert.equal(oldRecord.stats.toolCalls, 0);
    assert.ok(r.dbTasks.some(row => row.taskId === r.interrupted.taskId && row.state === 'interrupted'));
    assert.ok(r.dbTasks.some(row => row.taskId === r.redo.taskId && row.state === 'succeeded' && row.redo === true));
    const autoAfterPayload = r.reviewPayloads.find(payload => payload.task.taskId === after.taskId);
    assert.ok(autoAfterPayload, 'missing real model input for the 16-20 task');
    assert.deepEqual(autoAfterPayload.task.turns.map(turn => turn.turn), [16, 17, 18, 19, 20]);
    const manualPayload = r.reviewPayloads.find(payload => payload.task.taskId === r.redo.taskId);
    assert.ok(manualPayload, 'missing real model input for owner manual redo');
    assert.equal(manualPayload.task.trigger, 'manual');
    assert.deepEqual(manualPayload.task.turns.map(turn => turn.turn), [11, 12, 13, 14, 15]);
  }],
  ['four-switches', async t => {
    const {cases} = await runScenario(t, 'four-switches');
    assert.equal(cases.length, 4);
    const keys = cases.map(item => `${item.activeLearning}:${item.review}`).sort();
    assert.deepEqual(keys, ['false:false', 'false:true', 'true:false', 'true:true']);
    for (const item of cases) {
      assert.equal(item.hasWriteTool, item.activeLearning);
      assert.equal(item.hasFeedbackTool, item.activeLearning);
      assert.equal(item.hasGuidance, item.activeLearning);
      assert.equal(item.manualTrigger, 'manual');
      assert.equal(item.task.trigger, 'manual');
      assert.equal(item.task.state, 'succeeded');
      assert.equal(item.task.stats.added, 1);
      assert.equal(item.manualRedo, item.review === true, 'manual redo is only required after an auto task claimed the turn');
      assert.equal(item.taskCount, item.review ? 2 : 1);
      assert.equal(item.localCardCount, 1);
      assert.equal(item.autoPayloads.length, item.review ? 1 : 0);
      if (item.review) {
        assert.ok(item.autoTask, 'review=true must automatically claim across the scheduling window');
        assert.equal(item.autoTask.trigger, 'auto');
        assert.equal(item.autoTask.state, 'succeeded');
        assert.equal(item.autoTask.stats.added, 0);
        assert.equal(item.tasks.filter(task => task.trigger === 'auto').length, 1);
        assert.equal(item.tasksAfterWindow.length, 1);
      } else {
        assert.equal(item.autoPayloads.length, 0, 'review=false must never send an automatic review request');
        assert.equal(item.autoTask, null);
        assert.deepEqual(item.tasksAfterWindow, [], 'review=false must not claim within a full scheduling window');
        assert.equal(item.tasks.filter(task => task.trigger === 'auto').length, 0);
      }
    }
    const bothOff = cases.find(item => item.activeLearning === false && item.review === false);
    assert.equal(bothOff.hasWriteTool, false);
    assert.equal(bothOff.hasGuidance, false);
    assert.equal(bothOff.autoTask, null);
    assert.deepEqual(bothOff.tasksAfterWindow, []);
    assert.equal(bothOff.task.state, 'succeeded');
    assert.equal(bothOff.localCardCount, 1);
  }],
  ['duplicate-write-negative', async t => {
    const r = await runScenario(t, 'duplicate-write-negative');
    assert.equal(r.localCardCount, 2);
    assert.equal(r.frontReceipts.length, 2);
    assert.ok(r.audit.some(item => item.code === 'duplicate_add_payload'), JSON.stringify(r.audit));
    assert.throws(() => assertAuditClean(r));
  }],
]);

const only = process.env.MP_LEARNING_E2E_SCENARIO;
for (const [name, runTest] of SCENARIOS) {
  if (only && only !== name) continue;
  test(`learning e2e: ${name}`, {timeout: 45000}, async t => {
    await runTest(t);
  });
}
