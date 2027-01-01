import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {canonical, check, digest, MemoryError, noSecrets, object} from '../domain.mjs';
import {OMITTED, SECRET} from '../history.mjs';
import {isMemoryToolName} from './context.mjs';

export const MEMORY_TOOL_PLACEHOLDER = '[memory tool output omitted; re-project via listTurnWrites/recall]';

const MAX_CURSOR_LEN = 2048;
const MAX_LIST_PAGES = 20;
const MAX_EVENT_PAGES = 512;
const MAX_PREVIEW_PAGES = 256;
const MAX_SNIPPET_CHARS = 240;
const MAX_QUERY_CHARS = 512;
const EVENT_PAGE_LIMIT = 100;
const LIST_PAGE_LIMIT = 50;
const DEFAULT_SEARCH_LIMIT = 5;
const MAX_SEARCH_LIMIT = 10;

const SKIPPABLE_HISTORY_CODES = new Set([
  'history_session_unavailable',
  'history_session_ineligible',
  'history_log_invalid',
  'history_log_too_large',
  'history_turn_not_found',
]);

/** Clip a string to at most `limit` UTF-16 code units without splitting surrogate pairs. */
export function clipText(value, limit) {
  if (typeof value !== 'string' || value.length <= limit) return value;
  let end = Math.max(0, limit - 1);
  if (
    end > 0 &&
    end < value.length &&
    /[\uD800-\uDBFF]/u.test(value[end - 1]) &&
    /[\uDC00-\uDFFF]/u.test(value[end])
  ) {
    end--;
  }
  return value.slice(0, end) + '…';
}

/** Combine grant and per-call abort signals without mutating either signal. */
export function combineSignals(grantSignal, callSignal) {
  const list = [grantSignal, callSignal].filter(Boolean);
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  return AbortSignal.any(list);
}

/** Verify neither signal is aborted, then re-assert the required grant capability. */
export function assertLive(g, signal, mode = 'read') {
  if (signal?.aborted || g?.signal?.aborted) {
    throw new MemoryError('request_aborted');
  }
  g.assert(mode);
}

/** Create a per-task HMAC-SHA256 cursor codec that rejects tampering or cross-task replay. */
export function createCursorCodec({taskId, workspaceId, sessionId}) {
  const key = randomBytes(32);

  function sign(payload) {
    const encoded = Buffer.from(canonical(payload), 'utf8').toString('base64url');
    const mac = createHmac('sha256', key).update(encoded).digest('base64url');
    return `${encoded}.${mac}`;
  }

  function verify(cursor, expected) {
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
    const fullExpected = {v: 1, taskId, workspaceId, sessionId, ...expected};
    for (const [k, v] of Object.entries(fullExpected)) {
      check(parsed[k] === v, 'invalid_cursor');
    }
    return parsed;
  }

  return {sign, verify};
}

function containsSensitive(value) {
  if (typeof value !== 'string') return false;
  if (OMITTED.test(value) || SECRET.test(value)) return true;
  try {
    noSecrets(value);
  } catch (error) {
    if (error?.code === 'secret_evidence') return true;
    throw error;
  }
  return false;
}

/**
 * Defensively project an EventView from `ports.history.readEvents`, masking
 * legacy memory tool output and redacting sensitive text before exposure or search.
 */
export function projectEvent(raw) {
  check(object(raw), 'invalid_response');
  check(raw.role === 'user' || raw.role === 'assistant' || raw.role === 'tool', 'invalid_response');
  check(typeof raw.ref === 'string' && raw.ref.length > 0, 'invalid_response');

  const at = Number.isSafeInteger(raw.at) && raw.at >= 0 ? raw.at : null;
  if (raw.role === 'tool') {
    const rawName = typeof raw.toolName === 'string' && raw.toolName.length > 0 ? raw.toolName : 'tool';
    const toolName = containsSensitive(rawName) ? '[omitted]' : rawName;
    if (isMemoryToolName(rawName)) {
      return {
        ref: raw.ref,
        role: 'tool',
        at,
        text: MEMORY_TOOL_PLACEHOLDER,
        toolName,
        ...(typeof raw.ok === 'boolean' ? {ok: raw.ok} : {}),
        omitted: true,
        reprojectRequired: true,
      };
    }
    const sensitive = typeof raw.text !== 'string' || containsSensitive(raw.text);
    const omitted = raw.omitted === true || sensitive;
    return {
      ref: raw.ref,
      role: 'tool',
      at,
      text: sensitive ? '[omitted]' : raw.text,
      toolName,
      ...(typeof raw.ok === 'boolean' ? {ok: raw.ok} : {}),
      ...(omitted ? {omitted: true} : {}),
    };
  }

  const sensitive = typeof raw.text !== 'string' || containsSensitive(raw.text);
  const omitted = raw.omitted === true || sensitive;
  return {
    ref: raw.ref,
    role: raw.role,
    at,
    text: sensitive ? '[omitted]' : raw.text,
    ...(omitted ? {omitted: true} : {}),
  };
}

function validateQuery(raw) {
  check(typeof raw === 'string' && raw.trim().length > 0 && raw.length <= MAX_QUERY_CHARS, 'invalid_query');
  return raw.trim();
}

function validateLimit(raw) {
  if (raw === undefined) return DEFAULT_SEARCH_LIMIT;
  check(Number.isInteger(raw) && raw >= 1 && raw <= MAX_SEARCH_LIMIT, 'invalid_limit');
  return raw;
}

function isSearchableEvent(ev) {
  if (!ev || ev.reprojectRequired === true) return false;
  if (ev.role === 'tool' && isMemoryToolName(ev.toolName)) return false;
  if (ev.text === '[omitted]' || ev.text === MEMORY_TOOL_PLACEHOLDER) return false;
  return typeof ev.text === 'string' && ev.text.length > 0;
}

function makeSnippet(text, needleLower) {
  if (text.length <= MAX_SNIPPET_CHARS) return text;
  const idx = text.toLowerCase().indexOf(needleLower);
  if (idx < 0) return clipText(text, MAX_SNIPPET_CHARS);
  const half = Math.floor((MAX_SNIPPET_CHARS - needleLower.length) / 2);
  let start = Math.max(0, idx - Math.max(0, half));
  let end = Math.min(text.length, start + MAX_SNIPPET_CHARS - 2);
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(text[start])) start--;
  if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

/**
 * List completed eligible turns in a single authorized session, never returning open turns.
 */
export async function listCompletedTurns(ports, g, sessionId, signal, openTurnStartSeq = null) {
  const activeSignal = combineSignals(g.signal, signal);
  const history = ports.history;
  const isCrossSession = sessionId !== g.sessionId;
  const guard = () => {
    assertLive(g, activeSignal, 'read');
    if (isCrossSession) check(ports.getConfig?.()?.historyEnabled !== false, 'forbidden');
  };

  if (typeof history?.inspect === 'function') {
    guard();
    const info = await history.inspect(g.workspaceId, sessionId, {signal: activeSignal});
    guard();
    const eligible = Array.isArray(info?.eligible) ? info.eligible : [];
    const filtered = eligible
      .filter(t =>
        Number.isSafeInteger(t?.turn) && t.turn >= 0 &&
        Number.isSafeInteger(t?.startSeq) && t.startSeq >= 0 &&
        Number.isSafeInteger(t?.throughSeq) && t.throughSeq >= t.startSeq &&
        (openTurnStartSeq === null || t.throughSeq < openTurnStartSeq),
      )
      .sort((a, b) => a.startSeq - b.startSeq || a.throughSeq - b.throughSeq);
    return {title: typeof info?.title === 'string' ? info.title : null, turns: filtered};
  }

  check(typeof history?.preview === 'function', 'history_storage_unavailable');
  const turns = [];
  const seenCursors = new Set();
  let cursor;
  for (let pageNo = 0; pageNo < MAX_PREVIEW_PAGES; pageNo++) {
    guard();
    const opts = cursor === undefined
      ? {limit: 10, signal: activeSignal}
      : {limit: 10, cursor, signal: activeSignal};
    const page = await history.preview(g.workspaceId, sessionId, opts);
    guard();
    for (const item of page?.turns ?? []) {
      if (
        Number.isSafeInteger(item?.turn) && item.turn >= 0 &&
        Number.isSafeInteger(item?.fromSeq) && item.fromSeq >= 0 &&
        Number.isSafeInteger(item?.throughSeq) && item.throughSeq >= item.fromSeq &&
        (openTurnStartSeq === null || item.throughSeq < openTurnStartSeq)
      ) {
        turns.push({turn: item.turn, startSeq: item.fromSeq, throughSeq: item.throughSeq});
      }
    }
    if (!page?.nextCursor) break;
    check(typeof page.nextCursor === 'string' && !seenCursors.has(page.nextCursor), 'invalid_cursor');
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  turns.sort((a, b) => a.startSeq - b.startSeq || a.throughSeq - b.throughSeq);
  return {title: null, turns};
}

/**
 * Paginate all events of a single completed turn via `ports.history.readEvents`,
 * asserting grant liveliness before and after every page.
 */
export async function readAllTurnEvents(ports, g, sessionId, turnRange, signal, {finalStepOnly = false} = {}) {
  const activeSignal = combineSignals(g.signal, signal);
  const isCrossSession = sessionId !== g.sessionId;
  const guard = () => {
    assertLive(g, activeSignal, 'read');
    if (isCrossSession) check(ports.getConfig?.()?.historyEnabled !== false, 'forbidden');
  };

  const range = {
    sessionId,
    turn: turnRange.turn,
    startSeq: turnRange.startSeq,
    throughSeq: turnRange.throughSeq,
  };
  const rawEvents = [];
  const projectedEvents = [];
  const seenCursors = new Set();
  let cursor;

  for (let pageNo = 0; pageNo < MAX_EVENT_PAGES; pageNo++) {
    guard();
    const pageOpts = cursor === undefined ? {limit: EVENT_PAGE_LIMIT} : {limit: EVENT_PAGE_LIMIT, cursor};
    if (finalStepOnly) pageOpts.finalStepOnly = true;
    const page = await ports.history.readEvents(g, range, pageOpts);
    guard();
    check(object(page) && Array.isArray(page.items), 'invalid_response');
    for (const raw of page.items) {
      rawEvents.push(raw);
      projectedEvents.push(projectEvent(raw));
    }
    if (page.nextCursor === null || page.nextCursor === undefined) {
      return {rawEvents, projectedEvents};
    }
    check(typeof page.nextCursor === 'string' && page.nextCursor.length > 0 && !seenCursors.has(page.nextCursor), 'invalid_cursor');
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  throw new MemoryError('too_large');
}

async function listAuthorizedSessionIds(ports, g, currentSessionId, signal) {
  const activeSignal = combineSignals(g.signal, signal);
  const guard = () => {
    assertLive(g, activeSignal, 'read');
    check(ports.getConfig?.()?.historyEnabled !== false, 'forbidden');
  };

  const ids = new Set();
  const seenCursors = new Set();
  let cursor;
  for (let pageNo = 0; pageNo < MAX_LIST_PAGES; pageNo++) {
    guard();
    const opts = cursor === undefined
      ? {limit: LIST_PAGE_LIMIT, signal: activeSignal}
      : {limit: LIST_PAGE_LIMIT, cursor, signal: activeSignal};
    const page = await ports.history.list(g.workspaceId, opts);
    guard();
    for (const entry of page?.sessions ?? []) {
      if (entry?.incognito) continue;
      if (typeof entry?.sessionId === 'string' && entry.sessionId.length > 0 && entry.sessionId !== currentSessionId) {
        ids.add(entry.sessionId);
      }
    }
    if (!page?.nextCursor) break;
    check(typeof page.nextCursor === 'string' && !seenCursors.has(page.nextCursor), 'invalid_cursor');
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return [...ids].sort();
}

/**
 * Search completed turns strictly within the current task session.
 * Skips omitted and legacy memory tool outputs before matching to prevent probing.
 */
export async function searchSessionTurns({
  ports,
  g,
  taskId,
  sessionId,
  query,
  limit,
  cursor,
  signal,
  codec,
  openTurnStartSeq = null,
  registerTurnRef,
  registerEventRef,
}) {
  const activeSignal = combineSignals(g.signal, signal);
  assertLive(g, activeSignal, 'read');
  const trimmed = validateQuery(query);
  const pageLimit = validateLimit(limit);
  const queryDigest = digest({op: 'search_session', query: trimmed.toLowerCase()});
  const binding = {op: 'search_session', queryDigest};

  let startTurnOffset = 0;
  let startEventOffset = 0;
  if (cursor !== undefined) {
    const parsed = codec.verify(cursor, binding);
    check(Number.isSafeInteger(parsed.turnOffset) && parsed.turnOffset >= 0, 'invalid_cursor');
    check(Number.isSafeInteger(parsed.eventOffset) && parsed.eventOffset >= 0, 'invalid_cursor');
    startTurnOffset = parsed.turnOffset;
    startEventOffset = parsed.eventOffset;
  }

  const {turns} = await listCompletedTurns(ports, g, sessionId, activeSignal, openTurnStartSeq);
  const needleLower = trimmed.toLowerCase();
  const items = [];
  let nextCursor = null;

  for (let tIdx = startTurnOffset; tIdx < turns.length; tIdx++) {
    const turnRange = turns[tIdx];
    const {projectedEvents} = await readAllTurnEvents(ports, g, sessionId, turnRange, activeSignal);
    const eStart = tIdx === startTurnOffset ? startEventOffset : 0;

    for (let eIdx = eStart; eIdx < projectedEvents.length; eIdx++) {
      const ev = projectedEvents[eIdx];
      if (!isSearchableEvent(ev)) continue;
      if (!ev.text.toLowerCase().includes(needleLower)) continue;

      if (items.length >= pageLimit) {
        nextCursor = codec.sign({
          v: 1,
          taskId,
          workspaceId: g.workspaceId,
          sessionId,
          ...binding,
          turnOffset: tIdx,
          eventOffset: eIdx,
        });
        return {items, nextCursor, incomplete: true};
      }

      const turnRef = registerTurnRef(sessionId, turnRange, false);
      registerEventRef(sessionId, turnRange, ev);
      items.push({
        turnRef,
        turn: turnRange.turn,
        startSeq: turnRange.startSeq,
        throughSeq: turnRange.throughSeq,
        eventRef: ev.ref,
        role: ev.role,
        ...(ev.role === 'tool' ? {toolName: ev.toolName, ...(typeof ev.ok === 'boolean' ? {ok: ev.ok} : {})} : {}),
        snippet: makeSnippet(ev.text, needleLower),
      });
    }
  }

  return {items, nextCursor: null, incomplete: false};
}

/**
 * Search other completed sessions strictly within `g.workspaceId`, enumerating
 * session IDs exclusively through `ports.history.list(g.workspaceId, ...)`.
 */
export async function searchHistorySessions({
  ports,
  g,
  taskId,
  currentSessionId,
  query,
  limit,
  cursor,
  signal,
  codec,
  registerTurnRef,
  registerEventRef,
}) {
  const activeSignal = combineSignals(g.signal, signal);
  const guard = () => {
    assertLive(g, activeSignal, 'read');
    check(ports.getConfig?.()?.historyEnabled !== false, 'forbidden');
  };
  guard();

  const trimmed = validateQuery(query);
  const pageLimit = validateLimit(limit);
  const queryDigest = digest({op: 'search_history', query: trimmed.toLowerCase()});
  const binding = {op: 'search_history', queryDigest, historyEnabled: true};

  let startSessionOffset = 0;
  let startTurnOffset = 0;
  let expectedSessionId = null;
  if (cursor !== undefined) {
    const parsed = codec.verify(cursor, binding);
    check(Number.isSafeInteger(parsed.sessionOffset) && parsed.sessionOffset >= 0, 'invalid_cursor');
    check(Number.isSafeInteger(parsed.turnOffset) && parsed.turnOffset >= 0, 'invalid_cursor');
    check(typeof parsed.cursorSessionId === 'string' && parsed.cursorSessionId.length > 0, 'invalid_cursor');
    startSessionOffset = parsed.sessionOffset;
    startTurnOffset = parsed.turnOffset;
    expectedSessionId = parsed.cursorSessionId;
  }

  const sessionIds = await listAuthorizedSessionIds(ports, g, currentSessionId, activeSignal);
  if (expectedSessionId !== null) {
    check(sessionIds[startSessionOffset] === expectedSessionId, 'invalid_cursor');
  }

  const needleLower = trimmed.toLowerCase();
  const items = [];

  for (let sIdx = startSessionOffset; sIdx < sessionIds.length; sIdx++) {
    const sid = sessionIds[sIdx];
    guard();
    let inspected;
    try {
      inspected = await listCompletedTurns(ports, g, sid, activeSignal, null);
    } catch (error) {
      if (SKIPPABLE_HISTORY_CODES.has(error?.code)) continue;
      throw error;
    }
    const tStart = sIdx === startSessionOffset ? startTurnOffset : 0;

    for (let tIdx = tStart; tIdx < inspected.turns.length; tIdx++) {
      const turnRange = inspected.turns[tIdx];
      let result;
      try {
        result = await readAllTurnEvents(ports, g, sid, turnRange, activeSignal);
      } catch (error) {
        if (SKIPPABLE_HISTORY_CODES.has(error?.code)) break;
        throw error;
      }

      const matches = result.projectedEvents.filter(ev =>
        isSearchableEvent(ev) && ev.text.toLowerCase().includes(needleLower),
      );
      if (matches.length === 0) continue;

      if (items.length >= pageLimit) {
        const nextCursor = codec.sign({
          v: 1,
          taskId,
          workspaceId: g.workspaceId,
          sessionId: currentSessionId,
          ...binding,
          sessionOffset: sIdx,
          turnOffset: tIdx,
          cursorSessionId: sid,
        });
        return {items, nextCursor, incomplete: true};
      }

      const first = matches[0];
      const turnRef = registerTurnRef(sid, turnRange, true);
      for (const ev of result.projectedEvents) {
        registerEventRef(sid, turnRange, ev);
      }
      items.push({
        ref: turnRef,
        turnRef,
        ...(inspected.title ? {title: inspected.title} : {}),
        turn: turnRange.turn,
        startSeq: turnRange.startSeq,
        throughSeq: turnRange.throughSeq,
        eventRef: first.ref,
        role: first.role,
        ...(first.role === 'tool' ? {toolName: first.toolName, ...(typeof first.ok === 'boolean' ? {ok: first.ok} : {})} : {}),
        snippet: makeSnippet(first.text, needleLower),
        matchCount: matches.length,
      });
    }
  }

  return {items, nextCursor: null, incomplete: false};
}
