import {check, MemoryError, noSecrets, object} from '../domain.mjs';
import {OMITTED, SECRET} from '../history.mjs';

const MAX_EVENT_PAGE_LIMIT = 100;
const MAX_TRAJECTORY_PAGES = 512;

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

function resolveHistory(portsOrCtx, options) {
  if (typeof portsOrCtx?.history?.readEvents === 'function') {
    return portsOrCtx.history;
  }
  if (typeof options?.ports?.history?.readEvents === 'function') {
    return options.ports.history;
  }
  throw new MemoryError('history_storage_unavailable');
}

function sanitizeEventView(raw) {
  check(object(raw), 'invalid_response');
  check(raw.role === 'user' || raw.role === 'assistant' || raw.role === 'tool', 'invalid_response');
  check(typeof raw.ref === 'string' && raw.ref.length > 0, 'invalid_response');
  const sensitive = typeof raw.text !== 'string' || containsSensitive(raw.text);
  const text = sensitive ? '[omitted]' : raw.text;
  const omitted = raw.omitted === true || sensitive;
  const view = {
    ref: raw.ref,
    role: raw.role,
    at: Number.isSafeInteger(raw.at) && raw.at >= 0 ? raw.at : null,
    text,
  };
  if (raw.role === 'tool') {
    const rawName = typeof raw.toolName === 'string' && raw.toolName.length > 0 ? raw.toolName : 'tool';
    view.toolName = containsSensitive(rawName) ? '[omitted]' : rawName;
    if (typeof raw.ok === 'boolean') view.ok = raw.ok;
  }
  if (omitted) view.omitted = true;
  return view;
}

/**
 * Paginate an entire turn trajectory through `ports.history.readEvents`,
 * calling `g.assert('read')` before every page and applying defensive
 * secret/omitted filtering to each returned EventView.
 */
export async function readTrajectory(portsOrCtx, g, turn, options = {}) {
  check(g && typeof g.assert === 'function', 'forbidden');
  check(object(turn), 'invalid_shape');
  check(object(options), 'invalid_shape');
  const history = resolveHistory(portsOrCtx, options);

  const sessionId = turn.sessionId ?? options.sessionId ?? g.sessionId;
  check(typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 128, 'invalid_scope');
  check(Number.isSafeInteger(turn.startSeq) && turn.startSeq >= 0, 'invalid_shape');
  check(Number.isSafeInteger(turn.throughSeq) && turn.throughSeq >= turn.startSeq, 'invalid_shape');
  if (turn.turn !== undefined) {
    check(Number.isSafeInteger(turn.turn) && turn.turn >= 0, 'invalid_shape');
  }

  const limit = options.limit === undefined ? MAX_EVENT_PAGE_LIMIT : options.limit;
  check(Number.isInteger(limit) && limit >= 1 && limit <= MAX_EVENT_PAGE_LIMIT, 'invalid_limit');

  const range = {
    sessionId,
    startSeq: turn.startSeq,
    throughSeq: turn.throughSeq,
    ...(turn.turn !== undefined ? {turn: turn.turn} : {}),
  };

  const items = [];
  const seenCursors = new Set();
  let cursor;

  for (let pageNo = 0; pageNo < MAX_TRAJECTORY_PAGES; pageNo++) {
    g.assert('read');
    const pageOpts = cursor === undefined ? {limit} : {limit, cursor};
    if (options.finalStepOnly) pageOpts.finalStepOnly = true;
    const page = await history.readEvents(g, range, pageOpts);
    check(object(page) && Array.isArray(page.items), 'invalid_response');
    for (const raw of page.items) {
      items.push(sanitizeEventView(raw));
    }
    if (page.nextCursor === null || page.nextCursor === undefined) {
      return items;
    }
    check(typeof page.nextCursor === 'string' && page.nextCursor.length > 0 && !seenCursors.has(page.nextCursor), 'invalid_cursor');
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  throw new MemoryError('too_large');
}
