import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {canonical, check, digest, MemoryError, noSecrets, object} from '../domain.mjs';
import {assertLearningGrant, getGrantBindings, getGrantEventMeta, setGrantEventMeta} from '../dsh/authority.mjs';
import {OMITTED, SECRET} from '../history.mjs';
import {finalAssistantSeqs} from './final-step.mjs';
import {MAX_EVIDENCE, MAX_QUOTE} from './operations.mjs';

const DEFAULT_EVENT_LIMIT = 20;
const MAX_EVENT_LIMIT = 100;
const MAX_EVENT_PAGE_CHARS = 24_000;
const MAX_EVENT_VIEW_TEXT = 4_000;
const MAX_CURSOR_LEN = 2_048;
const NON_TEXT_BLOCKS = new Set(['reasoning', 'image', 'file', 'tool-call', 'tool-addition', 'tool-removal']);

const isOmittedFlag = value =>
  value?.omitted === true ||
  value?.redacted === true ||
  value?.truncated === true ||
  value?.hidden === true ||
  value?.visibility === 'hidden';
const isSecretFlag = value => value?.secret === true || value?.sensitive === true;

function clipText(value, limit) {
  if (typeof value !== 'string' || value.length <= limit) return value;
  let end = Math.max(0, limit - 1);
  if (end > 0 && end < value.length && /[\uD800-\uDBFF]/u.test(value[end - 1]) && /[\uDC00-\uDFFF]/u.test(value[end])) {
    end--;
  }
  return value.slice(0, end) + '…';
}

function containsSensitiveOrOmitted(samples) {
  for (const sample of samples) {
    if (typeof sample !== 'string') continue;
    if (OMITTED.test(sample) || SECRET.test(sample)) return true;
    try {
      noSecrets(sample);
    } catch (error) {
      if (error?.code === 'secret_evidence') return true;
      throw error;
    }
  }
  return false;
}

function extractTextBlocks(content) {
  if (!Array.isArray(content)) return {blocks: [], hadUnknown: false, hadSecret: false};
  const blocks = [];
  let hadUnknown = false;
  let hadSecret = false;
  for (const block of content) {
    if (!object(block) || typeof block.type !== 'string') {
      hadUnknown = true;
      continue;
    }
    if (NON_TEXT_BLOCKS.has(block.type)) continue;
    if (isSecretFlag(block)) {
      hadSecret = true;
      continue;
    }
    if (block.type !== 'text' || isOmittedFlag(block) || typeof block.text !== 'string') {
      hadUnknown = true;
      continue;
    }
    blocks.push(block.text);
  }
  return {blocks, hadUnknown, hadSecret};
}

function argsToText(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return '';
  if (typeof rawArgs === 'string') return rawArgs;
  try {
    return JSON.stringify(rawArgs);
  } catch {
    return '';
  }
}

function deriveToolOk(data, message) {
  if (data?.ok === false || message?.isError === true || data?.isError === true || data?.error != null) return false;
  if (typeof data?.ok === 'boolean') return data.ok;
  if (typeof message?.isError === 'boolean') return !message.isError;
  if (typeof data?.isError === 'boolean') return !data.isError;
  return true;
}

function sanitizeToolName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 128) return 'tool';
  if (containsSensitiveOrOmitted([name])) return '[omitted]';
  return name;
}

function signCursor(key, payload) {
  const encoded = Buffer.from(canonical(payload), 'utf8').toString('base64url');
  const mac = createHmac('sha256', key).update(encoded).digest('base64url');
  return `${encoded}.${mac}`;
}

function verifyCursor(key, cursor, expected) {
  check(typeof cursor === 'string' && cursor.length > 0 && cursor.length <= MAX_CURSOR_LEN, 'invalid_cursor');
  const parts = cursor.split('.');
  check(parts.length === 2, 'invalid_cursor');
  const [encoded, mac] = parts;
  const expectedMac = createHmac('sha256', key).update(encoded).digest('base64url');
  const actualBuf = Buffer.from(mac, 'utf8');
  const expectedBuf = Buffer.from(expectedMac, 'utf8');
  check(actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf), 'invalid_cursor');
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw new MemoryError('invalid_cursor');
  }
  check(object(parsed), 'invalid_cursor');
  for (const [k, v] of Object.entries(expected)) {
    check(parsed[k] === v, 'invalid_cursor');
  }
  check(Number.isSafeInteger(parsed.offset) && parsed.offset >= 0, 'invalid_cursor');
  return parsed.offset;
}

function eventViewRef(role, seq, sessionId, primarySessionId) {
  const prefix = role === 'user' ? 'U' : role === 'tool' ? 'T' : 'A';
  if (typeof sessionId === 'string' && sessionId.length > 0 && sessionId !== primarySessionId) {
    return `${prefix}${digest(sessionId).slice(0, 12)}_${seq}`;
  }
  return `${prefix}${seq}`;
}

/**
 * Project persisted session events into committed EventViews, pairing tool/call and
 * tool/result by original callId and excluding reasoning, discarded attempts,
 * unpaired tool calls, uncommitted open-turn events (unless allowOpen), and secrets.
 */
export function buildEventViews(rawEvents, {sessionId, primarySessionId, turn, startSeq = 0, throughSeq, allowOpen = false} = {}) {
  const turnStates = new Map();
  const openCalls = new Map();
  const candidates = [];
  let callOrderCounter = 0;
  let currentTurn = null;
  let currentStartSeq = null;

  for (const event of rawEvents) {
    if (!object(event) || !Number.isSafeInteger(event.seq) || event.seq < 0) continue;
    const {seq, time, type, data} = event;

    if (type === 'turn/start') {
      const nextTurn = data?.turn;
      if (Number.isSafeInteger(nextTurn) && nextTurn >= 0) {
        currentTurn = nextTurn;
        currentStartSeq = seq;
        turnStates.set(nextTurn, {startSeq: seq, endSeq: null, completed: false});
      }
      continue;
    }

    if (type === 'turn/end') {
      const endTurn = data?.turn;
      if (Number.isSafeInteger(endTurn) && endTurn >= 0) {
        const st = turnStates.get(endTurn) ?? {startSeq: currentStartSeq ?? seq, endSeq: null, completed: false};
        st.endSeq = seq;
        st.completed = data?.reason?.kind === 'completed';
        turnStates.set(endTurn, st);
      }
      currentTurn = null;
      currentStartSeq = null;
      continue;
    }

    if (type === 'tool/call') {
      const callId = data?.callId;
      if (typeof callId === 'string' && callId.length > 0 && typeof data?.name === 'string' && data.name.length > 0) {
        openCalls.set(callId, {
          callEvent: event,
          name: data.name,
          argsText: argsToText(data.arguments),
          turn: Number.isSafeInteger(data.turn) ? data.turn : currentTurn,
          startSeq: currentStartSeq,
          callOrder: ++callOrderCounter,
        });
      }
      continue;
    }

    if (type === 'tool/result') {
      const message = data?.message;
      const callId = message?.toolCallId;
      if (typeof callId !== 'string' || !openCalls.has(callId)) continue;
      if (message?.source?.kind !== 'tool' || message.source.callId !== callId) continue;
      const call = openCalls.get(callId);
      openCalls.delete(callId);

      const eventTurn = Number.isSafeInteger(data?.turn) ? data.turn : call.turn ?? currentTurn;
      const ok = deriveToolOk(data, message);
      const {blocks, hadUnknown, hadSecret} = extractTextBlocks(message.content);
      const resultText = blocks.join('\n');
      const resultJoined = blocks.join('');
      const flagged =
        hadSecret ||
        isOmittedFlag(call.callEvent) ||
        isOmittedFlag(call.callEvent.data) ||
        isSecretFlag(call.callEvent) ||
        isSecretFlag(call.callEvent.data) ||
        isOmittedFlag(event) ||
        isOmittedFlag(data) ||
        isOmittedFlag(message) ||
        isSecretFlag(event) ||
        isSecretFlag(data) ||
        isSecretFlag(message) ||
        data?.interrupted === true ||
        containsSensitiveOrOmitted([call.name, call.argsText, resultText, resultJoined]);

      const rawCombined = call.argsText ? `input: ${call.argsText}\nresult: ${resultText}` : resultText;
      const omitted = flagged || hadUnknown;
      const clipped = !omitted && rawCombined.length > MAX_EVENT_VIEW_TEXT;
      const viewText = omitted ? '[omitted]' : clipped ? clipText(rawCombined, MAX_EVENT_VIEW_TEXT) : rawCombined;
      const toolName = sanitizeToolName(call.name);
      const textDigest = digest(omitted ? '[omitted]' : rawCombined);
      const ref = eventViewRef('tool', seq, sessionId, primarySessionId);

      candidates.push({
        ref,
        seq,
        turn: eventTurn,
        startSeq: call.startSeq ?? currentStartSeq,
        role: 'tool',
        at: Number.isSafeInteger(time) && time >= 0 ? time : null,
        text: viewText,
        inputText: omitted ? '' : call.argsText,
        resultText: omitted ? '' : resultText,
        rawText: omitted ? '' : rawCombined,
        toolCallId: callId,
        toolName,
        ok,
        callOrder: call.callOrder,
        ordinal: null,
        omitted: omitted || clipped,
        hardOmitted: omitted,
        textDigest,
        locator: `session:${sessionId}:${seq}`,
      });
      continue;
    }

    if (type !== 'user/message' && type !== 'assistant/message') continue;
    if (event.surfaceOp !== 'append' || (event.sourceEventSeqs?.length ?? 0) > 0) continue;

    const role = type === 'user/message' ? 'user' : 'assistant';
    const message = role === 'user' ? data : data?.message;
    if (!object(message) || message.role !== role || !object(message.source)) continue;
    if (message.source.kind !== (role === 'user' ? 'user' : 'model')) continue;

    const {blocks, hadUnknown, hadSecret} = extractTextBlocks(message.content);
    if (blocks.length === 0 && !hadUnknown && !hadSecret) continue;

    const joined = blocks.join('\n');
    const concatenated = blocks.join('');
    const flagged =
      hadSecret ||
      isOmittedFlag(event) ||
      isOmittedFlag(data) ||
      isOmittedFlag(message) ||
      isSecretFlag(event) ||
      isSecretFlag(data) ||
      isSecretFlag(message) ||
      data?.interrupted === true ||
      containsSensitiveOrOmitted([joined, concatenated]);

    const omitted = flagged || hadUnknown;
    const clipped = !omitted && joined.length > MAX_EVENT_VIEW_TEXT;
    const viewText = omitted ? '[omitted]' : clipped ? clipText(joined, MAX_EVENT_VIEW_TEXT) : joined;
    const eventTurn = Number.isSafeInteger(data?.turn) ? data.turn : currentTurn;
    const textDigest = digest(omitted ? '[omitted]' : joined);
    const ref = eventViewRef(role, seq, sessionId, primarySessionId);

    candidates.push({
      ref,
      seq,
      turn: eventTurn,
      startSeq: currentStartSeq,
      role,
      at: Number.isSafeInteger(time) && time >= 0 ? time : null,
      text: viewText,
      rawText: omitted ? '' : joined,
      omitted: omitted || clipped,
      hardOmitted: omitted,
      textDigest,
      locator: `session:${sessionId}:${seq}`,
    });
  }

  const out = [];
  for (const item of candidates) {
    if (item.seq < startSeq) continue;
    if (throughSeq !== undefined && item.seq > throughSeq) continue;
    if (turn !== undefined && item.turn !== turn) continue;
    const tState = item.turn !== null ? turnStates.get(item.turn) : undefined;
    if (!allowOpen) {
      if (!tState || !tState.completed) continue;
    }
    out.push({
      ...item,
      startSeq: tState?.startSeq ?? item.startSeq ?? null,
      throughSeq: tState?.endSeq ?? null,
    });
  }
  const toolsByTurn = new Map();
  for (const item of out) {
    if (item.role !== 'tool') continue;
    const ordKey = item.turn ?? '__open__';
    let list = toolsByTurn.get(ordKey);
    if (!list) {
      list = [];
      toolsByTurn.set(ordKey, list);
    }
    list.push(item);
  }
  for (const list of toolsByTurn.values()) {
    list.sort((a, b) => (a.callOrder ?? 0) - (b.callOrder ?? 0) || a.seq - b.seq);
    for (let idx = 0; idx < list.length; idx++) {
      list[idx].ordinal = idx + 1;
    }
  }
  return out;
}

function toPublicEventView(item) {
  const view = {
    ref: item.ref,
    role: item.role,
    at: item.at,
    text: item.text,
  };
  if (item.role === 'tool') {
    view.toolName = item.toolName;
    view.ok = item.ok;
  }
  if (item.omitted) view.omitted = true;
  return view;
}

function ensureMemberOrForbidden(reader, workspaceId, sessionId) {
  check(typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 128, 'forbidden');
  try {
    reader.assertMembership(workspaceId, sessionId);
  } catch {
    throw new MemoryError('forbidden');
  }
}

/**
 * Freeze the L1 `ports.history` facade and attach gated `readEvents` backed by
 * `g.workspaceId`, membership checks, and page-level `g.assert('read')`.
 */
export function createScopedHistory({reader, getConfig = () => ({}), ledger} = {}) {
  let baseKey;
  try {
    const row = ledger?.db?.prepare?.('SELECT secret FROM identity WHERE k = 1')?.get?.();
    if (typeof row?.secret === 'string' && /^[a-f0-9]{64}$/u.test(row.secret)) {
      baseKey = Buffer.from(row.secret, 'hex');
    }
  } catch {
    baseKey = undefined;
  }
  const cursorKey = createHmac('sha256', baseKey ?? randomBytes(32)).update('history-events-cursor-v4').digest();

  async function readEvents(g, range, options = {}) {
    assertLearningGrant(g);
    g.assert('read');
    check(object(range), 'invalid_shape');
    const {sessionId, turn, startSeq, throughSeq} = range;
    check(typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 128, 'invalid_scope');
    const isCrossSession = !g.sessionId || sessionId !== g.sessionId;
    if (isCrossSession) check(getConfig()?.historyEnabled !== false, 'forbidden');
    check(Number.isSafeInteger(startSeq) && startSeq >= 0, 'invalid_shape');
    check(Number.isSafeInteger(throughSeq) && throughSeq >= startSeq, 'invalid_shape');
    if (turn !== undefined) check(Number.isSafeInteger(turn) && turn >= 0, 'invalid_shape');

    check(object(options), 'invalid_shape');
    const limit = options.limit === undefined ? DEFAULT_EVENT_LIMIT : options.limit;
    check(Number.isInteger(limit) && limit >= 1 && limit <= MAX_EVENT_LIMIT, 'invalid_limit');

    ensureMemberOrForbidden(reader, g.workspaceId, sessionId);
    check(typeof reader.readRawEvents === 'function', 'history_storage_unavailable');

    const raw = await reader.readRawEvents(g.workspaceId, sessionId, {
      startSeq: 0,
      throughSeq,
      allowOpen: false,
      signal: g.signal,
    });
    g.assert('read');
    if (isCrossSession) check(getConfig()?.historyEnabled !== false, 'forbidden');
    ensureMemberOrForbidden(reader, g.workspaceId, sessionId);

    const finalStepOnly = options.finalStepOnly === true;
    const oneAssistant = options.oneAssistant === true;
    const assistantRef = options.assistantRef ?? null;
    const expectedCursor = {
      v: 1,
      workspaceId: g.workspaceId,
      sessionId,
      finalStepOnly, oneAssistant, assistantRef,
      turn: turn ?? null,
      startSeq,
      throughSeq,
      revision: raw.revision,
    };
    const startOffset = options.cursor !== undefined ? verifyCursor(cursorKey, options.cursor, expectedCursor) : 0;

    const selected = finalStepOnly ? finalAssistantSeqs(raw.events) : null;
    const events = selected ? raw.events.filter(ev => ev.type !== 'assistant/message' || selected.has(ev.seq)) : raw.events;
    const allViews = buildEventViews(events, {sessionId, primarySessionId: g.sessionId, turn, startSeq, throughSeq, allowOpen: false});
    if (assistantRef !== null) {
      const bound = getGrantBindings(g).get(assistantRef);
      check(bound?.type === 'event' && bound.sessionId === sessionId && bound.role === 'assistant', 'invalid_ref');
      const record = allViews.find(item => item.ref === assistantRef && item.role === 'assistant');
      check(record && record.textDigest === bound.digest && record.seq === bound.seq, 'invalid_source');
      if (record.hardOmitted) return {items: [toPublicEventView(record)], nextCursor: null, incomplete: false};
      const text = record.rawText;
      check(startOffset <= text.length, 'invalid_cursor');
      let end = Math.min(text.length, startOffset + MAX_EVENT_VIEW_TEXT);
      if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
      const nextCursor = end < text.length ? signCursor(cursorKey, {...expectedCursor, offset: end}) : null;
      const item = toPublicEventView({...record, text: text.slice(startOffset, end), omitted: false});
      return {items: [item], nextCursor, incomplete: nextCursor !== null};
    }
    const items = [];
    const emittedRecords = [];
    let index = startOffset;
    let chars = 0;
    let incomplete = false;

    while (index < allViews.length && items.length < limit) {
      const record = allViews[index];
      const pub = toPublicEventView(record);
      const size = JSON.stringify(pub).length;
      if (items.length > 0 && chars + size > MAX_EVENT_PAGE_CHARS) {
        incomplete = true;
        break;
      }
      items.push(pub);
      emittedRecords.push(record);
      chars += size;
      index++;
      if (oneAssistant && record.role === 'assistant') break;
    }

    const nextCursor = index < allViews.length
      ? signCursor(cursorKey, {...expectedCursor, offset: index})
      : null;
    if (nextCursor !== null) incomplete = true;

    for (const record of emittedRecords) {
      // Bind omitted events too with an unquotable marker so callers cannot rebind their ref,
      // while resolveEvidence rejects citing hard-omitted events with invalid_source.
      g.bind(record.ref, {
        type: 'event',
        sessionId,
        seq: record.seq,
        role: record.role,
        digest: record.textDigest,
      });
      setGrantEventMeta(g, record.ref, {
        workspaceId: g.workspaceId,
        sessionId,
        turn: record.turn,
        startSeq: record.startSeq,
        throughSeq: record.throughSeq,
        seq: record.seq,
        role: record.role,
        at: record.at,
        text: record.rawText,
        toolCallId: record.toolCallId ?? null,
        toolName: record.toolName ?? null,
        ordinal: record.ordinal ?? null,
        textDigest: record.textDigest,
        locator: record.locator,
        hardOmitted: record.hardOmitted === true,
      });
    }

    return {items, nextCursor, incomplete};
  }

  return Object.freeze({
    list: (workspaceId, options) => reader.list(workspaceId, options),
    preview: (workspaceId, sessionId, options) => reader.preview(workspaceId, sessionId, options),
    inspect: (workspaceId, sessionId, options) => reader.inspect(workspaceId, sessionId, options),
    readTurn: (workspaceId, sessionId, selection) => reader.readTurn(workspaceId, sessionId, selection),
    sessionIds: workspaceId => reader.sessionIds(workspaceId),
    assertMembership: (workspaceId, sessionId) => reader.assertMembership(workspaceId, sessionId),
    readEvents,
  });
}

function sourceKindForRole(role) {
  if (role === 'user') return 'user_assertion';
  if (role === 'tool') return 'tool_execution';
  return 'agent_observation';
}

function evidenceFromEventRecord(workspaceId, sessionId, record, ref) {
  check(!record.hardOmitted, 'invalid_source');
  const excerptSource = record.rawText || record.text;
  check(typeof excerptSource === 'string' && excerptSource.trim().length > 0, 'invalid_source');
  const excerpt = clipText(excerptSource, MAX_QUOTE);
  noSecrets(excerpt);
  const evidenceId = `ev_${digest(['ev-v4', workspaceId, sessionId, record.seq, record.role, record.textDigest]).slice(0, 32)}`;
  const observedAt = Number.isSafeInteger(record.at) && record.at >= 0 ? record.at : null;
  const origin = {
    workspaceId,
    sessionId,
    turn: Number.isSafeInteger(record.turn) ? record.turn : null,
    startSeq: Number.isSafeInteger(record.startSeq) ? record.startSeq : null,
    throughSeq: Number.isSafeInteger(record.throughSeq) ? record.throughSeq : null,
    seq: record.seq,
    role: record.role,
    toolCallId: record.toolCallId ?? null,
    toolName: record.toolName ?? null,
    ordinal: record.ordinal ?? null,
    textDigest: record.textDigest,
    locator: record.locator ?? `session:${sessionId}:${record.seq}`,
  };
  return {
    evidenceId,
    sourceKind: sourceKindForRole(record.role),
    observedAt,
    excerpt,
    origin,
    ref: ref ?? record.ref ?? null,
  };
}

/**
 * Resolve bound refs and foreground open-turn selectors into verified Evidence[]
 * objects while enforcing role, turn-anchor, secrecy, and card-visibility invariants.
 */
export function createEvidenceResolver({reader, ctx, ledger, recall, checkVisible} = {}) {
  const evidenceFlags = new WeakMap();

  // DSH appends the model message (including the call block) before tool/call.
  // An event-level excerpt must not accidentally include text following that block.
  function foregroundAssistantFilter(events, state) {
    const {foregroundCall, startSeq, session} = state;
    const nodes = session.surface?.nodes;
    check(Array.isArray(nodes) && typeof foregroundCall?.id === 'string' && foregroundCall.id &&
      ['memory_portal_write', 'memory_portal_feedback'].includes(foregroundCall.name), 'invalid_source');
    const visible = new Set(nodes);
    const open = events.slice(startSeq);
    const turn = open[0]?.data?.turn;
    check(open[0]?.type === 'turn/start' && Number.isSafeInteger(turn) &&
      !open.slice(1).some(e => e.type === 'turn/end' || e.type === 'turn/start'), 'invalid_source');
    const calls = open.filter(e => e.type === 'tool/call' && e.data?.callId === foregroundCall.id);
    const call = calls[0];
    check(calls.length === 1 && call.data.name === foregroundCall.name && call.data.turn === turn, 'invalid_source');
    const message = open.findLast(e => e.type === 'assistant/message' && e.seq < call.seq);
    const blocks = message?.data?.message?.content;
    check(Array.isArray(blocks) && message.data.turn === turn && message.data.step === call.data.step &&
      visible.has(message.seq), 'invalid_source');
    const index = blocks.findIndex(b => b?.type === 'tool-call' && b.id === foregroundCall.id && b.name === foregroundCall.name);
    check(index >= 0, 'invalid_source');
    const hasLaterText = blocks.slice(index + 1).some(b => b?.type === 'text');
    return view => view.startSeq === startSeq && view.turn === turn && visible.has(view.seq) &&
      (view.seq < message.seq || (view.seq === message.seq && !hasLaterText));
  }

  async function readForegroundOpenViews(g, state, restrictAssistant = false) {
    check(state.purpose === 'foreground', 'invalid_source');
    check(state.sessionId && Number.isSafeInteger(state.startSeq), 'scope_changed');
    // Re-verify open turn before flushing/reading live events.
    const liveOpenSeq = state.agent?.ctx?.agents?.turnBoundaryOf?.(state.session)?.openTurnStartSeq;
    check(liveOpenSeq === state.startSeq, 'scope_changed');
    if (typeof ctx?.sessions?.flush === 'function') {
      await ctx.sessions.flush(state.session);
    }
    g.assert('read');
    check(typeof reader?.readRawEvents === 'function', 'history_storage_unavailable');
    const raw = await reader.readRawEvents(g.workspaceId, state.sessionId, {
      startSeq: 0,
      allowOpen: true,
      signal: g.signal,
    });
    g.assert('read');
    const views = buildEventViews(raw.events, {
      sessionId: state.sessionId,
      primarySessionId: state.sessionId,
      startSeq: state.startSeq,
      allowOpen: true,
    });
    if (!restrictAssistant) return views;
    const eligible = foregroundAssistantFilter(raw.events, state);
    return views.filter(view => view.role !== 'assistant' || eligible(view));
  }

  async function resolveBoundRef(g, state, ref, {knownOnly = false} = {}) {
    const bindings = getGrantBindings(g);
    const binding = bindings.get(ref);
    check(binding, 'invalid_ref');

    if (binding.type === 'event') {
      ensureMemberOrForbidden(reader, g.workspaceId, binding.sessionId);
      const allowOpen = state.purpose === 'foreground' && binding.sessionId === state.sessionId && binding.seq >= state.startSeq;
      const meta = getGrantEventMeta(g, ref);
      const raw = await reader.readRawEvents(g.workspaceId, binding.sessionId, {
        startSeq: 0,
        throughSeq: allowOpen ? undefined : (meta?.throughSeq ?? undefined),
        allowOpen,
        signal: g.signal,
      });
      g.assert('read');
      ensureMemberOrForbidden(reader, g.workspaceId, binding.sessionId);
      const views = buildEventViews(raw.events, {
        sessionId: binding.sessionId,
        primarySessionId: state.sessionId,
        startSeq: 0,
        allowOpen,
      });
      const matched = views.find(v => v.seq === binding.seq && v.role === binding.role);
      check(matched, 'invalid_source');
      check(!matched.hardOmitted, 'invalid_source');
      check(matched.textDigest === binding.digest, 'invalid_source');
      const ev = evidenceFromEventRecord(g.workspaceId, binding.sessionId, matched, ref);
      evidenceFlags.set(ev, {knownOnly, role: matched.role, ok: matched.ok});
      return ev;
    }

    // binding.type === 'card'
    await checkVisible(g, [{domain: binding.domain, cardId: binding.cardId}]);
    g.assert('read');
    const localCard = ledger.card(binding.cardId, {includeBlocked: true, workspaceId: g.workspaceId});
    let title;
    if (localCard) {
      check(localCard.visibility?.state !== 'blocked', 'blocked');
      check(localCard.revision === binding.revision, 'invalid_ref');
      if (binding.domain === 'team') check(localCard.shareScope === 'shareable', 'forbidden');
      title = localCard.title;
    } else {
      check(binding.domain === 'team', 'invalid_ref');
      const page = await recall(g, {op: 'detail', domain: 'team', cardId: binding.cardId, revision: binding.revision, view: 'summary'});
      g.assert('read');
      const found = page.items?.[0];
      check(found && found.cardId === binding.cardId, 'invalid_ref');
      title = found.title;
    }
    const excerpt = clipText(title, MAX_QUOTE);
    noSecrets(excerpt);
    const ev = {
      evidenceId: `ev_card_${digest(['ev-card-v4', g.workspaceId, binding.domain, binding.cardId, binding.revision]).slice(0, 28)}`,
      sourceKind: 'known_card',
      observedAt: null,
      excerpt,
      origin: null,
      ref,
    };
    evidenceFlags.set(ev, {knownOnly: true, role: null});
    return ev;
  }

  async function resolveEvidence(g, refs, options = {}) {
    const state = assertLearningGrant(g);
    g.assert('read');
    check(Array.isArray(refs) && refs.length >= 1 && refs.length <= MAX_EVIDENCE, 'invalid_evidence');

    let openViewsCache = null;
    const getOpenViews = async () => {
      if (openViewsCache === null) openViewsCache = await readForegroundOpenViews(g, state, refs.some(r => r?.kind === 'assistant'));
      return openViewsCache;
    };

    const resolved = [];
    for (const ref of refs) {
      if (typeof ref === 'string') {
        resolved.push(await resolveBoundRef(g, state, ref));
        continue;
      }
      check(object(ref), 'invalid_evidence');
      if (ref.kind === 'owner') {
        check(state.purpose === 'owner', 'forbidden');
        check(typeof ref.quote === 'string' && ref.quote.trim().length > 0 && ref.quote.length <= MAX_QUOTE, 'invalid_evidence');
        const excerpt = clipText(ref.quote, MAX_QUOTE);
        noSecrets(excerpt);
        const requestSeed = options.ownerRequestId ?? ref.quote;
        const targetSeed = options.ownerTargetId ?? '';
        const evidenceId = `ev_owner_${digest(['ev-owner-v4', g.workspaceId, requestSeed, targetSeed, excerpt]).slice(0, 28)}`;
        const existing = ledger?.getEvidence?.(evidenceId, {workspaceId: g.workspaceId});
        const observedAt = existing && existing.sourceKind === 'owner_action' && existing.excerpt === excerpt
          ? existing.observedAt
          : (Number.isSafeInteger(options.now) && options.now >= 0 ? options.now : null);
        const ev = {
          evidenceId,
          sourceKind: 'owner_action',
          observedAt,
          excerpt,
          origin: null,
          ref: null,
        };
        evidenceFlags.set(ev, {knownOnly: false, role: 'owner'});
        resolved.push(ev);
        continue;
      }
      if (ref.kind === 'known') {
        check(typeof ref.ref === 'string' && ref.ref.length > 0, 'invalid_ref');
        resolved.push(await resolveBoundRef(g, state, ref.ref, {knownOnly: true}));
        continue;
      }
      if (ref.kind === 'user' || ref.kind === 'assistant') {
        check(state.purpose === 'foreground', 'invalid_source');
        check(typeof ref.quote === 'string' && ref.quote.trim().length > 0 && ref.quote.length <= MAX_QUOTE, 'invalid_evidence');
        const views = (await getOpenViews()).filter(v => v.role === ref.kind && v.seq >= state.startSeq && !v.hardOmitted);
        const matches = views.filter(v => v.rawText.includes(ref.quote));
        check(matches.length > 0, 'invalid_source');
        if (matches.length > 1) {
          const err = new MemoryError('ambiguous_source');
          err.hints = matches.slice(0, 5).map(m => ({seq: m.seq, excerpt: clipText(m.rawText, 80)}));
          throw err;
        }
        const match = matches[0];
        g.bind(match.ref, {type: 'event', sessionId: state.sessionId, seq: match.seq, role: match.role, digest: match.textDigest});
        const ev = evidenceFromEventRecord(g.workspaceId, state.sessionId, match, match.ref);
        evidenceFlags.set(ev, {knownOnly: false, role: match.role});
        resolved.push(ev);
        continue;
      }
      if (ref.kind === 'tool') {
        check(state.purpose === 'foreground', 'invalid_source');
        check(Number.isSafeInteger(ref.ordinal) && ref.ordinal >= 1, 'invalid_evidence');
        check(typeof ref.quote === 'string' && ref.quote.trim().length > 0 && ref.quote.length <= MAX_QUOTE, 'invalid_evidence');
        const tools = (await getOpenViews()).filter(v => v.role === 'tool' && v.seq >= state.startSeq);
        const match = tools.find(v => v.ordinal === ref.ordinal);
        check(match && !match.hardOmitted, 'invalid_source');
        check(
          match.inputText.includes(ref.quote) ||
          match.resultText.includes(ref.quote) ||
          match.rawText.includes(ref.quote),
          'invalid_source',
        );
        g.bind(match.ref, {type: 'event', sessionId: state.sessionId, seq: match.seq, role: 'tool', digest: match.textDigest});
        const ev = evidenceFromEventRecord(g.workspaceId, state.sessionId, match, match.ref);
        evidenceFlags.set(ev, {knownOnly: false, role: 'tool', ok: match.ok});
        resolved.push(ev);
        continue;
      }
      throw new MemoryError('invalid_evidence');
    }
    return resolved;
  }

  function isTurnAnchor(ev, state, taskSelection) {
    const flags = evidenceFlags.get(ev);
    if (flags?.knownOnly) return false;
    const origin = ev.origin;
    if (!origin || origin.workspaceId !== state.workspaceId || !Number.isSafeInteger(origin.seq)) return false;
    if (state.purpose === 'foreground') {
      return origin.sessionId === state.sessionId && origin.seq >= state.startSeq;
    }
    if (state.purpose === 'auto' || state.purpose === 'manual') {
      if (!taskSelection || origin.sessionId !== taskSelection.sessionId) return false;
      return taskSelection.turns.some(t =>
        origin.seq >= t.startSeq &&
        origin.seq <= t.throughSeq &&
        (origin.turn === null || origin.turn === t.turn),
      );
    }
    if (state.purpose === 'owner') {
      return true;
    }
    return false;
  }

  function validateOperationSemantics(op, evList, state, taskSelection) {
    if (op.action === 'add' || op.action === 'observe' || (op.action === 'feedback' && state.purpose !== 'owner')) {
      check(evList.some(ev => isTurnAnchor(ev, state, taskSelection)), 'invalid_source');
    }
    if (op.action === 'add' && op.sourceType === 'user_assertion') {
      check(evList.some(ev => ev.origin?.role === 'user' || (state.purpose === 'owner' && ev.origin?.role === 'owner')), 'invalid_source');
    }
    if (op.action === 'feedback') {
      if (op.basis === 'user') {
        check(evList.some(ev => ev.origin?.role === 'user' || (state.purpose === 'owner' && (ev.origin?.role === 'owner' || ev.sourceKind === 'owner_action'))), 'invalid_source');
      }
      if (op.basis === 'execution') {
        check(evList.some(ev => ev.origin?.role === 'tool'), 'invalid_source');
      }
      if (op.verdict === 'verified') {
        check(
          (op.basis === 'execution' && evList.some(ev => ev.origin?.role === 'tool' && evidenceFlags.get(ev)?.ok === true)) ||
          (op.basis === 'user' && evList.some(ev => ev.origin?.role === 'user' || (state.purpose === 'owner' && (ev.origin?.role === 'owner' || ev.sourceKind === 'owner_action')))),
          'invalid_source',
        );
      }
      if (op.verdict === 'refuted') {
        check(evList.length >= 1 && evList.every(ev => typeof ev.excerpt === 'string' && ev.excerpt.trim().length > 0), 'invalid_source');
      }
    }
  }

  function pickAnchorView(views) {
    const usable = views.filter(v => !v.hardOmitted && typeof (v.rawText || v.text) === 'string' && (v.rawText || v.text).trim().length > 0);
    return (
      usable.find(v => v.role === 'user') ??
      usable.find(v => v.role === 'tool') ??
      usable.find(v => v.role === 'assistant') ??
      null
    );
  }

  async function resolveTurnAnchor(g, state, taskSelection) {
    g.assert('read');
    if (state.purpose === 'foreground') {
      const openViews = await readForegroundOpenViews(g, state);
      const anchor = pickAnchorView(openViews.filter(v => v.seq >= state.startSeq));
      check(anchor, 'invalid_source');
      const ev = evidenceFromEventRecord(g.workspaceId, state.sessionId, anchor, anchor.ref);
      evidenceFlags.set(ev, {knownOnly: false, role: anchor.role});
      return ev;
    }
    if (state.purpose === 'auto' || state.purpose === 'manual') {
      check(
        taskSelection &&
        typeof taskSelection.sessionId === 'string' &&
        taskSelection.sessionId === state.sessionId &&
        Array.isArray(taskSelection.turns) &&
        taskSelection.turns.length > 0,
        'invalid_source',
      );
      ensureMemberOrForbidden(reader, g.workspaceId, taskSelection.sessionId);
      check(typeof reader?.readRawEvents === 'function', 'history_storage_unavailable');
      const maxThrough = Math.max(...taskSelection.turns.map(t => t.throughSeq));
      const raw = await reader.readRawEvents(g.workspaceId, taskSelection.sessionId, {
        startSeq: 0,
        throughSeq: maxThrough,
        allowOpen: false,
        signal: g.signal,
      });
      g.assert('read');
      ensureMemberOrForbidden(reader, g.workspaceId, taskSelection.sessionId);
      const views = buildEventViews(raw.events, {
        sessionId: taskSelection.sessionId,
        primarySessionId: taskSelection.sessionId,
        startSeq: 0,
        throughSeq: maxThrough,
        allowOpen: false,
      }).filter(v => taskSelection.turns.some(t =>
        v.seq >= t.startSeq &&
        v.seq <= t.throughSeq &&
        (v.turn === null || v.turn === t.turn),
      ));
      const anchor = pickAnchorView(views);
      check(anchor, 'invalid_source');
      const ev = evidenceFromEventRecord(g.workspaceId, taskSelection.sessionId, anchor, anchor.ref);
      evidenceFlags.set(ev, {knownOnly: false, role: anchor.role});
      return ev;
    }
    throw new MemoryError('invalid_source');
  }

  return {
    resolveEvidence,
    validateOperationSemantics,
    isTurnAnchor,
    resolveTurnAnchor,
  };
}
