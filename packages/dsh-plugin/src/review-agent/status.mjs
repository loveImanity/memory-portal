import {check, exact, MemoryError, object} from '../domain.mjs';
import {listConfiguredWorkspaces} from '../workspace-config.mjs';
import {isWorkspaceId} from '../workspace-identity.mjs';

const L1_FILTER_KEYS = ['workspaceId', 'sessionId', 'state', 'before', 'cursor', 'limit'];
const TASK_STATES = ['running', 'succeeded', 'failed', 'interrupted'];
const SAFE_CODES = new Set([
  'forbidden',
  'owner_required',
  'request_aborted',
  'invalid_request',
  'invalid_shape',
  'invalid_limit',
  'invalid_cursor',
  'invalid_scope',
  'disabled',
  'workspace_unavailable',
  'workspace_excluded',
  'runtime_unavailable',
  'disposed',
  'scope_changed',
  'config_changed',
]);

function boundedString(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/u.test(value);
}

function safeStatusFailure(error, signal) {
  const code = signal?.aborted ? 'request_aborted' : SAFE_CODES.has(error?.code) ? error.code : 'memory_unavailable';
  return {ok: false, error: {code, message: code, details: {}}};
}

function encodeCursor(task) {
  return Buffer.from(JSON.stringify([task.startedAt, task.taskId]), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  check(typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 256, 'invalid_cursor');
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new MemoryError('invalid_cursor');
  }
  check(
    Array.isArray(parsed) &&
    parsed.length === 2 &&
    Number.isSafeInteger(parsed[0]) &&
    parsed[0] >= 0 &&
    typeof parsed[1] === 'string' &&
    parsed[1].length > 0,
    'invalid_cursor',
  );
  return parsed;
}

/**
 * Summarize a commitLearning receipt into bounded remote sync counts without raw payloads.
 */
export function summarizeRemoteReceipt(items) {
  if (!Array.isArray(items)) return null;
  let shareable = 0;
  let committed = 0;
  let pending = 0;
  let failed = 0;
  let unknown = 0;
  let notApplicable = 0;
  for (const item of items) {
    if (item?.shareScope === 'shareable') shareable += 1;
    const remote = item?.remote;
    if (remote === 'committed') committed += 1;
    else if (remote === 'pending') pending += 1;
    else if (remote === 'failed') failed += 1;
    else if (remote === 'unknown') unknown += 1;
    else notApplicable += 1;
  }
  let state = 'local_only';
  if (shareable === 0) state = 'local_only';
  else if (unknown > 0) state = 'unconfirmed';
  else if (failed > 0 && committed === 0 && pending === 0) state = 'failed';
  else if (failed > 0) state = 'partial';
  else if (pending > 0) state = 'pending';
  else if (committed > 0) state = 'committed';
  return Object.freeze({state, shareable, committed, pending, failed, unknown, notApplicable});
}

/**
 * Bounded in-memory LRU map of runtime-observed remote sync summaries keyed by taskId.
 */
export function createRemoteSummaryStore(maxEntries = 500) {
  const entries = new Map();
  return Object.freeze({
    record(taskId, summary) {
      if (typeof taskId !== 'string' || !taskId || !summary) return;
      entries.delete(taskId);
      entries.set(taskId, summary);
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        entries.delete(oldest);
      }
    },
    get(taskId) {
      return typeof taskId === 'string' ? entries.get(taskId) ?? null : null;
    },
    clear() {
      entries.clear();
    },
  });
}

function enrichTask(task, remoteSummaries) {
  const remoteSummary = remoteSummaries?.get(task.taskId);
  if (!remoteSummary) return task;
  return {...task, remoteSummary};
}

function validateFilter(filter) {
  check(object(filter), 'invalid_request');
  exact(filter, L1_FILTER_KEYS);
  if (filter.workspaceId !== undefined) check(typeof filter.workspaceId === 'string' && isWorkspaceId(filter.workspaceId), 'invalid_request');
  if (filter.sessionId !== undefined) check(boundedString(filter.sessionId, 128), 'invalid_request');
  if (filter.state !== undefined) check(TASK_STATES.includes(filter.state), 'invalid_request');
  if (filter.before !== undefined) check(Number.isSafeInteger(filter.before) && filter.before >= 0, 'invalid_request');
  if (filter.cursor !== undefined) check(boundedString(filter.cursor, 4096), 'invalid_request');
  if (filter.limit !== undefined) check(Number.isSafeInteger(filter.limit) && filter.limit >= 1 && filter.limit <= 200, 'invalid_request');
  return filter;
}

/**
 * Build the owner-only `review-status` handler backed by SQLite Task inspection.
 */
export function createStatusHandler(ctx, ports, {remoteSummaries} = {}) {
  return async function status(filter = {}, signal, peer) {
    if (peer?.principal?.kind !== 'owner') {
      return {ok: false, error: {code: 'forbidden', message: 'forbidden', details: {}}};
    }
    if (signal?.aborted) {
      return {ok: false, error: {code: 'request_aborted', message: 'request_aborted', details: {}}};
    }
    try {
      const normalized = validateFilter(filter ?? {});
      const limit = normalized.limit ?? 50;
      const combined = AbortSignal.any([signal, peer.signal, ports.signal].filter(Boolean));
      combined.throwIfAborted();

      if (normalized.workspaceId !== undefined) {
        const grant = ports.authorize({
          purpose: 'owner',
          peer,
          workspaceId: normalized.workspaceId,
          signal: combined,
        });
        const page = ports.tasks.inspect(grant, normalized);
        if (peer?.principal?.kind !== 'owner') {
          return {ok: false, error: {code: 'forbidden', message: 'forbidden', details: {}}};
        }
        combined.throwIfAborted();
        return {
          ok: true,
          value: {
            items: (page.items ?? []).map(item => enrichTask(item, remoteSummaries)),
            nextCursor: page.nextCursor ?? null,
          },
        };
      }

      if (normalized.cursor !== undefined) decodeCursor(normalized.cursor);
      const workspaces = listConfiguredWorkspaces(ctx?.workspaceRegistry);
      if (workspaces.length === 0) {
        return {ok: true, value: {items: [], nextCursor: null}};
      }

      const merged = [];
      let hasNextPage = false;
      const perWorkspaceFilter = {
        ...(normalized.sessionId !== undefined ? {sessionId: normalized.sessionId} : {}),
        ...(normalized.state !== undefined ? {state: normalized.state} : {}),
        ...(normalized.before !== undefined ? {before: normalized.before} : {}),
        ...(normalized.cursor !== undefined ? {cursor: normalized.cursor} : {}),
        limit: Math.min(200, limit + 1),
      };

      for (const row of workspaces) {
        combined.throwIfAborted();
        if (peer?.principal?.kind !== 'owner') {
          return {ok: false, error: {code: 'forbidden', message: 'forbidden', details: {}}};
        }
        const grant = ports.authorize({
          purpose: 'owner',
          peer,
          workspaceId: row.storageId,
          signal: combined,
        });
        const page = ports.tasks.inspect(grant, {workspaceId: row.storageId, ...perWorkspaceFilter});
        if (page.nextCursor) hasNextPage = true;
        for (const item of page.items ?? []) merged.push(item);
      }

      merged.sort((a, b) => {
        if (a.startedAt !== b.startedAt) return b.startedAt - a.startedAt;
        return a.taskId < b.taskId ? 1 : a.taskId > b.taskId ? -1 : 0;
      });
      const hasMore = merged.length > limit || hasNextPage;
      const slice = hasMore ? merged.slice(0, limit) : merged;
      const nextCursor = hasMore && slice.length > 0 ? encodeCursor(slice.at(-1)) : null;

      if (peer?.principal?.kind !== 'owner') {
        return {ok: false, error: {code: 'forbidden', message: 'forbidden', details: {}}};
      }
      combined.throwIfAborted();
      return {
        ok: true,
        value: {
          items: slice.map(item => enrichTask(item, remoteSummaries)),
          nextCursor,
        },
      };
    } catch (error) {
      if (error?.code === 'invalid_shape') {
        return {ok: false, error: {code: 'invalid_request', message: 'invalid_request', details: {}}};
      }
      return safeStatusFailure(error, signal);
    }
  };
}
