import {randomBytes, randomUUID} from 'node:crypto';
import {canonical, check, exact, MemoryError, noSecrets, object} from '../domain.mjs';
import {assertLearningGrant} from '../dsh/authority.mjs';
import {opaqueId, validateStats} from './receipts.mjs';
import {canExtract} from './retry.mjs';

const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_AUTO_TURNS = 20;
const MAX_MANUAL_TURNS = 10;
const TASK_STATES = Object.freeze(['running', 'succeeded', 'failed', 'interrupted']);
const MAX_REASON_LEN = 128;

function nowMs(clock) {
  const value = typeof clock === 'function' ? clock() : clock.now();
  check(Number.isSafeInteger(value) && value >= 0, 'invalid_clock');
  return value;
}

function validateReason(reason) {
  check(typeof reason === 'string' && reason.trim().length > 0 && reason.length <= MAX_REASON_LEN && !/[\u0000-\u001f\u007f]/u.test(reason), 'invalid_shape');
  noSecrets(reason);
  return reason;
}

function normalizeTurns(turns, trigger) {
  check(Array.isArray(turns) && turns.length >= 1, 'invalid_shape');
  const maxTurns = trigger === 'manual' ? MAX_MANUAL_TURNS : MAX_AUTO_TURNS;
  check(turns.length <= maxTurns, 'too_large');
  const normalized = turns.map(t => {
    check(object(t), 'invalid_shape');
    exact(t, ['turn', 'startSeq', 'throughSeq']);
    check(
      Number.isSafeInteger(t.turn) && t.turn >= 0 &&
      Number.isSafeInteger(t.startSeq) && t.startSeq >= 0 &&
      Number.isSafeInteger(t.throughSeq) && t.throughSeq >= t.startSeq,
      'invalid_shape',
    );
    return {turn: t.turn, startSeq: t.startSeq, throughSeq: t.throughSeq};
  });
  const sorted = [...normalized].sort((a, b) => a.startSeq - b.startSeq || a.throughSeq - b.throughSeq);
  for (let i = 1; i < sorted.length; i++) {
    check(sorted[i].startSeq > sorted[i - 1].throughSeq, 'invalid_shape');
  }
  return sorted;
}

function rowToTask(row) {
  return {
    taskId: row.task_id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    trigger: row.trigger,
    redo: row.redo === 1,
    fence: row.fence,
    state: row.state,
    startedAt: row.started_at,
    deadlineAt: row.deadline_at,
    finishedAt: row.finished_at ?? null,
    reason: row.reason ?? null,
    stats: row.stats_json ? JSON.parse(row.stats_json) : null,
    selection: JSON.parse(row.selection_json),
  };
}

function encodeCursor(row) {
  return Buffer.from(JSON.stringify([row.started_at, row.task_id]), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  check(typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 256, 'invalid_cursor');
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new MemoryError('invalid_cursor');
  }
  check(Array.isArray(parsed) && parsed.length === 2 && Number.isSafeInteger(parsed[0]) && parsed[0] >= 0 && typeof parsed[1] === 'string' && parsed[1].length > 0, 'invalid_cursor');
  return parsed;
}

function assertAuthorizedSelection(normalized, state) {
  const authorized = state.selection;
  check(object(authorized), 'forbidden');
  check(normalized.workspaceId === authorized.workspaceId, 'scope_changed');
  check(normalized.sessionId === authorized.sessionId, 'scope_changed');
  if (authorized.trigger !== undefined) check(normalized.trigger === authorized.trigger, 'forbidden');
  if (state.purpose === 'manual') {
    check(normalized.redo === (authorized.redo === true), 'forbidden');
  } else if (state.purpose === 'auto') {
    check(normalized.redo === false && authorized.redo !== true, 'forbidden');
  }
  check(Array.isArray(authorized.turns) && authorized.turns.length > 0, 'forbidden');
  const allowedKeys = new Set(
    authorized.turns
      .filter(t => object(t) && Number.isSafeInteger(t.turn) && Number.isSafeInteger(t.startSeq) && Number.isSafeInteger(t.throughSeq))
      .map(t => `${t.turn}:${t.startSeq}:${t.throughSeq}`),
  );
  for (const t of normalized.turns) {
    check(allowedKeys.has(`${t.turn}:${t.startSeq}:${t.throughSeq}`), 'forbidden');
  }
}

/**
 * Task-level lease claiming, fencing, expiration, and inspection stored directly in
 * F2's SQLite ledger (`tasks` and `task_turns` tables).
 */
export function createTasks({ledger, clock = Date.now, getConfig = () => ({}), history, ctx} = {}) {
  function assertTurnsCompletedSync(workspaceId, sessionId, turns) {
    const session = ctx?.sessions?.get?.(sessionId);
    const openSeq = session ? ctx?.agents?.turnBoundaryOf?.(session)?.openTurnStartSeq : undefined;
    if (Number.isSafeInteger(openSeq) && openSeq >= 0) {
      for (const t of turns) {
        check(t.throughSeq < openSeq, 'scope_changed');
      }
    }
    if (typeof history?.assertCompletedTurns === 'function') {
      history.assertCompletedTurns(workspaceId, sessionId, turns);
    }
  }
  function validateSelection(g, state, selection) {
    check(object(selection), 'invalid_shape');
    exact(selection, ['workspaceId', 'sessionId', 'trigger', 'turns', 'redo']);
    check(selection.workspaceId === g.workspaceId, 'forbidden');
    const sessionId = opaqueId(selection.sessionId, 'invalid_scope');
    if (state.sessionId !== undefined) check(sessionId === state.sessionId, 'invalid_scope');
    check(selection.trigger === 'auto' || selection.trigger === 'manual' || selection.trigger === 'bulk', 'invalid_shape');
    check(typeof selection.redo === 'boolean', 'invalid_shape');
    const turns = normalizeTurns(selection.turns, selection.trigger);
    if (history?.assertMembership) {
      try {
        history.assertMembership(g.workspaceId, sessionId);
      } catch {
        throw new MemoryError('forbidden');
      }
    }
    return {workspaceId: g.workspaceId, sessionId, trigger: selection.trigger, turns, redo: selection.redo};
  }

  function claim(g, selection) {
    const state = assertLearningGrant(g);
    g.assert('write');
    check(state.purpose === 'auto' || state.purpose === 'manual', 'forbidden');
    const normalized = validateSelection(g, state, selection);
    if (state.purpose === 'auto') {
      check(normalized.trigger === 'auto' && normalized.redo === false, 'forbidden');
    } else {
      check(normalized.trigger === 'manual' || normalized.trigger === 'bulk', 'forbidden');
    }
    assertAuthorizedSelection(normalized, state);
    assertTurnsCompletedSync(normalized.workspaceId, normalized.sessionId, normalized.turns);

    const now = nowMs(clock);
    const rawTimeout = getConfig()?.review?.timeoutSeconds;
    const timeoutSeconds = Number.isSafeInteger(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_TIMEOUT_SECONDS;
    const deadlineAt = now + timeoutSeconds * 1000;

    return ledger.transaction(db => {
      // Expire overdue running tasks for this session before checking live mutual exclusion.
      db.prepare(`UPDATE tasks
        SET state = 'interrupted', finished_at = ?, reason = 'timeout'
        WHERE workspace_id = ? AND session_id = ? AND state = 'running' AND deadline_at <= ?`)
        .run(now, normalized.workspaceId, normalized.sessionId, now);

      // Live running task on same (workspaceId, sessionId) blocks concurrent claimers.
      const active = db.prepare(`SELECT task_id FROM tasks
        WHERE workspace_id = ? AND session_id = ? AND state = 'running'
        LIMIT 1`).get(normalized.workspaceId, normalized.sessionId);
      check(!active, 'stale_fence');

      // Recheck after acquiring the write lock: a planned retry may already have succeeded.
      const latest = db.prepare(`SELECT t.* FROM task_turns r JOIN tasks t ON t.task_id=r.task_id
        WHERE r.workspace_id = ? AND r.session_id = ? AND r.through_seq >= ? AND r.start_seq <= ?
        ORDER BY t.started_at DESC, t.rowid DESC LIMIT 1`);
      for (const t of normalized.turns) {
        const hit = latest.get(normalized.workspaceId, normalized.sessionId, t.startSeq, t.throughSeq);
        check(canExtract(hit && rowToTask(hit), normalized), 'already_claimed');
      }

      const taskId = `task_${randomUUID()}`;
      const fence = randomBytes(16).toString('hex');
      db.prepare(`INSERT INTO tasks(
        task_id, workspace_id, session_id, trigger, redo, fence, state,
        started_at, deadline_at, finished_at, reason, stats_json, selection_json
      ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, NULL, NULL, NULL, ?)`)
        .run(
          taskId,
          normalized.workspaceId,
          normalized.sessionId,
          normalized.trigger,
          normalized.redo ? 1 : 0,
          fence,
          now,
          deadlineAt,
          canonical(normalized),
        );

      const insertTurn = db.prepare(`INSERT INTO task_turns(
        task_id, workspace_id, session_id, turn, start_seq, through_seq
      ) VALUES (?, ?, ?, ?, ?, ?)`);
      for (const t of normalized.turns) {
        insertTurn.run(taskId, normalized.workspaceId, normalized.sessionId, t.turn, t.startSeq, t.throughSeq);
      }

      return {
        taskId,
        workspaceId: normalized.workspaceId,
        sessionId: normalized.sessionId,
        trigger: normalized.trigger,
        redo: normalized.redo,
        fence,
        state: 'running',
        startedAt: now,
        deadlineAt,
        finishedAt: null,
        reason: null,
        stats: null,
        selection: normalized,
      };
    });
  }

  function finish(g, task, stateName, reason, stats) {
    const grantState = assertLearningGrant(g);
    check(grantState.purpose === 'auto' || grantState.purpose === 'manual', 'forbidden');
    // Allow finish even when g.signal is aborted so callers can record interrupted终态.
    check(stateName === 'failed' || stateName === 'interrupted', 'invalid_shape');
    check(object(task), 'stale_fence');
    const taskId = opaqueId(task.taskId, 'stale_fence');
    const fence = opaqueId(task.fence, 'stale_fence');
    if (task.workspaceId !== undefined) check(task.workspaceId === grantState.workspaceId, 'forbidden');
    if (grantState.sessionId !== undefined && task.sessionId !== undefined) {
      check(task.sessionId === grantState.sessionId, 'forbidden');
    }
    const cleanReason = validateReason(reason);
    const cleanStats = validateStats(stats);
    const now = nowMs(clock);

    ledger.transaction(db => {
      const updated = db.prepare(`UPDATE tasks
        SET state = ?, finished_at = ?, reason = ?, stats_json = ?
        WHERE task_id = ? AND workspace_id = ?${grantState.sessionId !== undefined ? ' AND session_id = ?' : ''} AND fence = ? AND state = 'running'`)
        .run(
          stateName,
          now,
          cleanReason,
          canonical(cleanStats),
          taskId,
          grantState.workspaceId,
          ...(grantState.sessionId !== undefined ? [grantState.sessionId] : []),
          fence,
        );
      check(updated.changes === 1, 'stale_fence');
    });
  }

  function inspect(g, filter = {}) {
    assertLearningGrant(g);
    g.assert('read');
    check(object(filter), 'invalid_shape');
    exact(filter, ['workspaceId', 'sessionId', 'state', 'before', 'limit', 'cursor']);
    const workspaceId = filter.workspaceId ?? g.workspaceId;
    check(workspaceId === g.workspaceId, 'forbidden');
    const where = ['workspace_id = ?'];
    const params = [workspaceId];

    if (filter.sessionId !== undefined) {
      where.push('session_id = ?');
      params.push(opaqueId(filter.sessionId, 'invalid_scope'));
    }
    if (filter.state !== undefined) {
      check(TASK_STATES.includes(filter.state), 'invalid_shape');
      where.push('state = ?');
      params.push(filter.state);
    }
    if (filter.before !== undefined) {
      check(Number.isSafeInteger(filter.before) && filter.before >= 0, 'invalid_shape');
      where.push('started_at < ?');
      params.push(filter.before);
    }
    if (filter.cursor !== undefined) {
      const [cursorStartedAt, cursorTaskId] = decodeCursor(filter.cursor);
      where.push('(started_at < ? OR (started_at = ? AND task_id < ?))');
      params.push(cursorStartedAt, cursorStartedAt, cursorTaskId);
    }
    const limit = filter.limit === undefined ? 50 : filter.limit;
    check(Number.isInteger(limit) && limit >= 1 && limit <= 200, 'invalid_limit');

    const rows = ledger.db.prepare(`SELECT rowid AS insertion_order, * FROM tasks
      WHERE ${where.join(' AND ')}
      ORDER BY started_at DESC, task_id DESC
      LIMIT ?`).all(...params, limit + 1);
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    return {
      items: slice.map(row => Object.defineProperty(rowToTask(row), 'insertionOrder', {value:row.insertion_order})),
      nextCursor: hasMore && slice.length > 0 ? encodeCursor(slice.at(-1)) : null,
    };
  }

  function expire(now = nowMs(clock)) {
    check(Number.isSafeInteger(now) && now >= 0, 'invalid_clock');
    return ledger.transaction(db => {
      const res = db.prepare(`UPDATE tasks
        SET state = 'interrupted', finished_at = ?, reason = 'timeout'
        WHERE state = 'running' AND deadline_at <= ?`).run(now, now);
      return res.changes;
    });
  }

  return Object.freeze({claim, finish, inspect, expire});
}
