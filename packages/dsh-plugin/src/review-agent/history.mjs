import {randomUUID} from 'node:crypto';
import {check, digest, exact, MemoryError, noSecrets, object} from '../domain.mjs';
import {estimateContextTokens} from '../extraction-context.mjs';
import {REVIEW_DEFAULTS} from '../review/config.mjs';
import {listConfiguredWorkspaces, workspaceSettings} from '../workspace-config.mjs';
import {isWorkspaceId} from '../workspace-identity.mjs';
import {fitTurnsToBudget, isDialogueEvent, toolIndexEntry} from './context.mjs';
import {canExtract, exclusion} from '../learning/retry.mjs';
import {reviewTask} from './loop.mjs';
import {readTrajectory} from './trajectory.mjs';

const MAX_TASK_PAGES = 128;
const MAX_SESSION_PAGES = 128;
const TASK_PAGE_SIZE = 200;
const SESSION_PAGE_SIZE = 50;
const MAX_MANUAL_TURNS = 10;
const MAX_BULK_TURNS = 20;
const DEFAULT_COVERAGE_LIMIT = 10;
const MAX_COVERAGE_LIMIT = 50;
const DEFAULT_PREVIEW_LIMIT = 5;
const MAX_PREVIEW_LIMIT = 10;
const EMPTY_INPUT_ENVELOPE = JSON.stringify({
  turns: [],
  background: [],
  tools: [],
  writtenCards: [],
  writes: [],
  candidates: [],
  omissions: [],
  cardRefs: [],
});
const TRIM_OMISSIONS_RESERVE = JSON.stringify([
  {kind: 'candidates_trimmed', count: 10},
  {kind: 'background_trimmed', count: 10, turns: [100, 101, 102, 103, 104, 105, 106, 107, 108, 109]},
]);
const REMOTE_WRITE_OMISSION_RESERVE = JSON.stringify({
  kind: 'unverified_remote_write',
  unverified: true,
  reason: 'remote_card_unavailable',
  code: 'remote_unavailable',
});
const BASE_RESERVED_CHARS = EMPTY_INPUT_ENVELOPE.length + TRIM_OMISSIONS_RESERVE.length;
const BASE_RESERVED_TOKENS = estimateContextTokens(EMPTY_INPUT_ENVELOPE) + estimateContextTokens(TRIM_OMISSIONS_RESERVE);
const FATAL_SIZE_CODES = new Set(['request_aborted', 'scope_changed', 'disabled', 'workspace_excluded', 'blocked']);

const SAFE_CODES = new Set([
  'forbidden',
  'owner_required',
  'request_aborted',
  'invalid_request',
  'invalid_operation',
  'invalid_limit',
  'invalid_cursor',
  'invalid_shape',
  'invalid_scope',
  'stale_fence',
  'already_claimed',
  'scope_changed',
  'timeout',
  'budget_exhausted',
  'model_output_incomplete',
  'unsupported_tools',
  'too_large',
  'ambiguous_source',
  'invalid_source',
  'remote_unavailable',
  'model_unavailable',
  'model_changed',
  'invalid_max_tokens',
  'idempotency_conflict',
  'not_found',
  'blocked',
  'feature_unavailable',
  'confirmation_required',
  'revision_conflict',
  'workspace_unavailable',
  'workspace_excluded',
  'write_disabled',
  'disabled',
  'runtime_unavailable',
  'disposed',
  'config_changed',
  'workspace_changed',
  'history_unavailable',
  'history_workspace_unavailable',
  'history_session_unavailable',
  'history_session_changed',
  'history_turn_not_found',
  'history_turn_not_completed',
  'history_turn_omitted',
  'history_turn_secret',
  'history_turn_too_large',
  'history_preview_stale',
  'history_invalid_cursor',
  'history_invalid_options',
]);

function boundedString(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/u.test(value);
}

function safeFailure(error, signal) {
  const code = signal?.aborted
    ? 'request_aborted'
    : error?.code === 'history_invalid_cursor'
      ? 'invalid_cursor'
      : SAFE_CODES.has(error?.code)
        ? error.code
        : 'memory_unavailable';
  return {ok: false, error: {code, message: code, details: {}}};
}

function safeProjectId(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 128) return undefined;
  try {
    noSecrets(value);
    return value.trim();
  } catch {
    return undefined;
  }
}

function isWorkspaceExcluded(config, workspaceId) {
  return config?.excludedWorkspaces?.includes(workspaceId) === true;
}

function bulkPolicyFingerprint(config, workspaceId) {
  return digest({
    enabled: config?.enabled !== false,
    writeEnabled: config?.writeEnabled !== false,
    historyEnabled: config?.historyEnabled !== false,
    dataDir: config?.dataDir ?? null,
    excluded: isWorkspaceExcluded(config, workspaceId),
    extractionModel: config?.extractionModel ?? null,
  });
}

function encodeCoverageCursor(workspaceId, offset) {
  return Buffer.from(JSON.stringify(['coverage-v4', workspaceId, offset]), 'utf8').toString('base64url');
}

function decodeCoverageCursor(cursor, workspaceId) {
  if (cursor === undefined) return 0;
  check(typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 1024, 'invalid_cursor');
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new MemoryError('invalid_cursor');
  }
  check(
    Array.isArray(parsed) &&
    parsed.length === 3 &&
    parsed[0] === 'coverage-v4' &&
    parsed[1] === workspaceId &&
    Number.isSafeInteger(parsed[2]) &&
    parsed[2] >= 0,
    'invalid_cursor',
  );
  return parsed[2];
}

function taskRecencyCompare(a, b) {
  if (a.startedAt !== b.startedAt) return b.startedAt - a.startedAt;
  if (a.insertionOrder && b.insertionOrder) return b.insertionOrder - a.insertionOrder;
  const aRunning = a.state === 'running' ? 1 : 0;
  const bRunning = b.state === 'running' ? 1 : 0;
  if (aRunning !== bRunning) return bRunning - aRunning;
  const aFin = Number.isSafeInteger(a.finishedAt) ? a.finishedAt : -1;
  const bFin = Number.isSafeInteger(b.finishedAt) ? b.finishedAt : -1;
  if (aFin !== bFin) return bFin - aFin;
  if (Boolean(a.redo) !== Boolean(b.redo)) return a.redo ? -1 : 1;
  return a.taskId < b.taskId ? 1 : a.taskId > b.taskId ? -1 : 0;
}

function overlappingTasksForTurn(tasks, turn) {
  const matches = [];
  for (const task of tasks) {
    const turns = task.selection?.turns;
    if (!Array.isArray(turns)) continue;
    for (const ref of turns) {
      if (!Number.isSafeInteger(ref?.startSeq) || !Number.isSafeInteger(ref?.throughSeq)) continue;
      if (!(turn.throughSeq < ref.startSeq || turn.startSeq > ref.throughSeq)) {
        matches.push(task);
        break;
      }
    }
  }
  matches.sort(taskRecencyCompare);
  return matches;
}

function taskSummaryKey(task) {
  return {
    taskId: task.taskId,
    state: task.state,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt ?? null,
    redo: Boolean(task.redo),
    turns: task.selection?.turns ?? [],
  };
}

function readAllTasks(ports, readGrant, workspaceId, sessionId) {
  const all = [];
  const seen = new Set();
  let cursor;
  for (let pageNo = 0; pageNo < MAX_TASK_PAGES; pageNo += 1) {
    readGrant.assert('read');
    const filter = {
      workspaceId,
      ...(sessionId !== undefined ? {sessionId} : {}),
      limit: TASK_PAGE_SIZE,
      ...(cursor !== undefined ? {cursor} : {}),
    };
    const page = ports.tasks.inspect(readGrant, filter);
    for (const item of page?.items ?? []) all.push(item);
    if (!page?.nextCursor || seen.has(page.nextCursor)) break;
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  // Mirror claim's expiration rule without writing during a read-only preview.
  const now = ports.clock.now();
  for (const task of all) {
    if (task.state === 'running' && task.deadlineAt <= now) {
      task.state = 'interrupted';
      task.reason = 'timeout';
    }
  }
  all.sort(taskRecencyCompare);
  return all;
}

async function listAllSessions(ports, workspaceId, signal) {
  const sessions = [];
  const seen = new Set();
  let cursor;
  for (let pageNo = 0; pageNo < MAX_SESSION_PAGES; pageNo += 1) {
    signal?.throwIfAborted();
    const page = await ports.history.list(workspaceId, {
      limit: SESSION_PAGE_SIZE,
      ...(cursor !== undefined ? {cursor} : {}),
      signal,
    });
    for (const row of page?.sessions ?? []) {
      if (row?.sessionId) sessions.push(row);
    }
    if (!page?.nextCursor || seen.has(page.nextCursor)) break;
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return sessions;
}

function readBulkBudgetConfig(config) {
  const review = config?.review ?? {};
  const batchTurns = Number.isInteger(review.batchTurns) && review.batchTurns >= 1
    ? Math.min(review.batchTurns, MAX_BULK_TURNS)
    : MAX_BULK_TURNS;
  const maxContextChars = Number.isInteger(review.maxContextChars) && review.maxContextChars >= 1
    ? review.maxContextChars
    : REVIEW_DEFAULTS.maxContextChars;
  const dialogTokens = Number.isInteger(review.dialogTokens) && review.dialogTokens >= 1
    ? review.dialogTokens
    : REVIEW_DEFAULTS.dialogTokens;
  return {batchTurns, maxContextChars, dialogTokens};
}

function measureTurnCost(turn, rawEvents) {
  const events = rawEvents.filter(isDialogueEvent);
  const turnSerialized = JSON.stringify({
    turn: turn.turn,
    turnRef: `S${REVIEW_DEFAULTS.batchTurns}`,
    startSeq: turn.startSeq,
    throughSeq: turn.throughSeq,
    events,
  });
  let toolsChars = 0;
  let toolsTokens = 0;
  for (const ev of rawEvents) {
    if (ev.role !== 'tool') continue;
    const entry = toolIndexEntry(ev, turn.turn);
    const toolStr = JSON.stringify(entry);
    toolsChars += toolStr.length + 1;
    toolsTokens += estimateContextTokens(toolStr) + 1;
  }
  return {
    turn: turn.turn,
    startSeq: turn.startSeq,
    throughSeq: turn.throughSeq,
    costChars: turnSerialized.length + toolsChars,
    costTokens: estimateContextTokens(turnSerialized) + toolsTokens,
  };
}

function applyWriteCosts(candidates, writes) {
  if (!Array.isArray(writes) || writes.length === 0) return candidates;
  const byStartSeq = new Map();
  for (const attempt of writes) {
    const startSeq = attempt?.key?.startSeq;
    if (!Number.isSafeInteger(startSeq)) continue;
    let list = byStartSeq.get(startSeq);
    if (!list) {
      list = [];
      byStartSeq.set(startSeq, list);
    }
    list.push(attempt);
  }
  const seenCardIds = new Set();
  const refByCardId = new Map();
  let cardRefSeq = 0;
  return candidates.map(candidate => {
    const attempts = byStartSeq.get(candidate.startSeq);
    if (!attempts || attempts.length === 0) return candidate;
    let extraChars = 0;
    let extraTokens = 0;
    const addSerialized = str => {
      extraChars += str.length + 1;
      extraTokens += estimateContextTokens(str) + 1;
    };
    for (const attempt of attempts) {
      for (const card of attempt.cards ?? []) {
        if (!card?.cardId || seenCardIds.has(card.cardId)) continue;
        seenCardIds.add(card.cardId);
        const ref = `M${++cardRefSeq}`;
        const domain = card.shareScope === 'shareable' ? 'team' : 'personal';
        refByCardId.set(card.cardId, ref);
        addSerialized(JSON.stringify({...card, cardRef: ref, domain}));
        addSerialized(JSON.stringify({ref, domain, cardId: card.cardId, revision: card.revision, source: 'write'}));
      }
      for (const item of attempt.items ?? []) {
        if (!item?.cardId || seenCardIds.has(item.cardId) || item.shareScope !== 'shareable') continue;
        addSerialized(REMOTE_WRITE_OMISSION_RESERVE);
      }
      const attemptCardRefs = [];
      const seenRefs = new Set();
      for (const id of [
        ...(attempt.cards ?? []).map(card => card?.cardId),
        ...(attempt.items ?? []).map(item => item?.cardId),
      ]) {
        const ref = id ? refByCardId.get(id) : undefined;
        if (ref && !seenRefs.has(ref)) {
          seenRefs.add(ref);
          attemptCardRefs.push(ref);
        }
      }
      addSerialized(JSON.stringify({
        key: attempt.key,
        action: attempt.action,
        state: attempt.state,
        ...(attempt.code !== undefined ? {code: attempt.code} : {}),
        items: attempt.items ?? [],
        cardRefs: attemptCardRefs,
      }));
    }
    return {
      ...candidate,
      costChars: candidate.costChars + extraChars,
      costTokens: candidate.costTokens + extraTokens,
    };
  });
}

async function selectNextBulkBatch(ports, sizeGrant, sessionId, remaining, budget, costCache) {
  const windowTurns = remaining.slice(0, budget.batchTurns);
  const measured = [];
  for (const turn of windowTurns) {
    const cacheKey = `${turn.turn}:${turn.startSeq}:${turn.throughSeq}`;
    let entry = costCache.get(cacheKey);
    if (!entry) {
      if (typeof ports.history?.readEvents === 'function') {
        try {
          const events = await readTrajectory(ports, sizeGrant, {...turn, sessionId}, {finalStepOnly: true});
          entry = measureTurnCost(turn, events);
        } catch (error) {
          if (sizeGrant.signal?.aborted || FATAL_SIZE_CODES.has(error?.code)) throw error;
          if (error?.code === 'too_large') {
            entry = {
              turn: turn.turn,
              startSeq: turn.startSeq,
              throughSeq: turn.throughSeq,
              costChars: budget.maxContextChars + 1,
              costTokens: budget.dialogTokens + 1,
            };
          } else {
            throw error;
          }
        }
      } else {
        entry = measureTurnCost(turn, []);
      }
      costCache.set(cacheKey, entry);
    }
    measured.push(entry);
  }

  let writes = [];
  if (typeof ports.listTurnWrites === 'function') {
    try {
      writes = await ports.listTurnWrites(sizeGrant, windowTurns);
    } catch (error) {
      if (sizeGrant.signal?.aborted || FATAL_SIZE_CODES.has(error?.code)) throw error;
      writes = [];
    }
  }
  const sizedWindow = applyWriteCosts(measured, writes);
  try {
    const fitted = fitTurnsToBudget(sizedWindow, {
      batchTurns: budget.batchTurns,
      maxContextChars: budget.maxContextChars,
      dialogTokens: budget.dialogTokens,
      reservedChars: BASE_RESERVED_CHARS,
      reservedTokens: BASE_RESERVED_TOKENS,
    });
    return fitted.turns.map(({turn, startSeq, throughSeq}) => ({turn, startSeq, throughSeq}));
  } catch (error) {
    if (error?.code === 'too_large') {
      const first = windowTurns[0];
      return [{turn: first.turn, startSeq: first.startSeq, throughSeq: first.throughSeq}];
    }
    throw error;
  }
}

function snapshotBulkJob(job) {
  return {
    jobId: job.jobId,
    state: job.state,
    totalTasks: job.totalTasks,
    totalTurns: job.totalTurns,
    processedTurns: job.processedTurns,
    skippedTurns: job.skippedTurns,
    processedTasks: job.processedTasks,
    succeededTasks: job.succeededTasks,
    failedTasks: job.failedTasks,
    interruptedTasks: job.interruptedTasks,
    skippedSessions: job.skippedSessions,
    tasks: job.tasks.map(task => ({
      ...task,
      turns: [...task.turns],
      stats: task.stats ? {...task.stats} : null,
      ...(task.remoteSummary ? {remoteSummary: {...task.remoteSummary}} : {}),
    })),
  };
}

function workspaceMeta(config, workspaceId) {
  const settings = workspaceSettings(config?.workspaces, workspaceId);
  const projectId = safeProjectId(settings.projectId);
  return {
    key: workspaceId,
    ...(projectId ? {projectId} : {}),
    contributeRemote: settings.contributeRemote,
  };
}

function validateDistillInput(input) {
  check(object(input), 'invalid_request');
  for (const forbidden of ['domain', 'destination', 'overlapDigest']) {
    check(!Object.hasOwn(input, forbidden), 'invalid_request');
  }
  exact(input, ['sessionId', 'turns', 'redo']);
  check(boundedString(input.sessionId, 128), 'invalid_request');
  const redo = input.redo === undefined ? false : input.redo;
  check(typeof redo === 'boolean', 'invalid_request');
  check(Array.isArray(input.turns) && input.turns.length >= 1 && input.turns.length <= MAX_MANUAL_TURNS, 'invalid_request');
  const seenTurns = new Set();
  const normalized = input.turns.map(row => {
    check(object(row), 'invalid_request');
    exact(row, ['turn', 'startSeq', 'throughSeq']);
    check(
      Number.isSafeInteger(row.turn) && row.turn >= 0 &&
      Number.isSafeInteger(row.throughSeq) && row.throughSeq >= 0,
      'invalid_request',
    );
    if (row.startSeq !== undefined) {
      check(Number.isSafeInteger(row.startSeq) && row.startSeq >= 0 && row.throughSeq >= row.startSeq, 'invalid_request');
    }
    check(!seenTurns.has(row.turn), 'invalid_request');
    seenTurns.add(row.turn);
    return {
      turn: row.turn,
      ...(row.startSeq !== undefined ? {startSeq: row.startSeq} : {}),
      throughSeq: row.throughSeq,
    };
  });
  return {sessionId: input.sessionId, turns: normalized, redo};
}

/**
 * Unified owner history, manual review, and bulk review handler backed by Review Agent.
 */
export function createHistoryHandler(ctx, ports, {reviewAdapter, remoteSummaries} = {}) {
  const closeAc = new AbortController();
  const bulkJobs = new Map();
  const startingWorkspaces = new Set();
  const activeJobControllers = new Set();
  const inFlight = new Set();
  let closed = false;
  let closingPromise = null;

  function findWorkspace(workspaceKey) {
    check(typeof workspaceKey === 'string' && isWorkspaceId(workspaceKey), 'history_workspace_unavailable');
    const rows = listConfiguredWorkspaces(ctx?.workspaceRegistry);
    const found = rows.find(row => row.storageId === workspaceKey);
    check(found, 'history_workspace_unavailable');
    return found;
  }

  function assertOwnerAndHistory(peer, signal) {
    check(peer?.principal?.kind === 'owner', 'forbidden');
    signal?.throwIfAborted();
    check(!closed, 'disposed');
    check(ports.getConfig?.()?.historyEnabled !== false, 'history_unavailable');
  }

  async function computeWorkspaceCoverage(peer, workspace, signal) {
    const workspaceId = workspace.storageId;
    const readGrant = ports.authorize({purpose: 'owner', peer, workspaceId, signal});
    const allTasks = readAllTasks(ports, readGrant, workspaceId);
    const tasksBySession = new Map();
    for (const task of allTasks) {
      let list = tasksBySession.get(task.sessionId);
      if (!list) {
        list = [];
        tasksBySession.set(task.sessionId, list);
      }
      list.push(task);
    }

    const listed = await listAllSessions(ports, workspaceId, signal);
    const totals = {
      unclaimed: 0,
      succeeded: 0,
      failed: 0,
      interrupted: 0,
      running: 0,
      unneeded: 0,
      excluded: 0,
      unavailableSessions: 0,
      blockedReasons: {omitted: 0, secret: 0, tooLarge: 0},
    };
    const sessions = [];
    const candidatesBySession = [];
    const revisionParts = [];

    for (const row of listed) {
      signal?.throwIfAborted();
      const sessionId = row.sessionId;
      const sessionTasks = tasksBySession.get(sessionId) ?? [];
      let inspected;
      try {
        inspected = await ports.history.inspect(workspaceId, sessionId, {signal});
      } catch (error) {
        if (signal?.aborted || error?.code === 'request_aborted') throw error;
        totals.unavailableSessions += 1;
        sessions.push({
          sessionId,
          title: null,
          createdAt: Number.isSafeInteger(row.createdAt) ? row.createdAt : null,
          unclaimed: 0,
          succeeded: 0,
          failed: 0,
          interrupted: 0,
          running: 0,
          unneeded: 0,
          excluded: 0,
          blockedReasons: {omitted: 0, secret: 0, tooLarge: 0},
          unavailable: true,
        });
        revisionParts.push({sessionId, unavailable: true});
        continue;
      }

      if (inspected?.incognito || row.incognito) {
        sessions.push({sessionId, incognito:true, title:inspected?.title ?? null, createdAt:inspected?.createdAt ?? row.createdAt ?? null,
          unclaimed:0, succeeded:0, failed:0, interrupted:0, running:0, unneeded:0, excluded:0,
          blockedReasons:{omitted:0,secret:0,tooLarge:0}});
        revisionParts.push({sessionId,incognito:true});
        continue;
      }
      const eligible = Array.isArray(inspected?.eligible) ? inspected.eligible : [];
      const blockedReasons = {
        omitted: inspected?.blockedReasons?.omitted ?? 0,
        secret: inspected?.blockedReasons?.secret ?? 0,
        tooLarge: inspected?.blockedReasons?.tooLarge ?? 0,
      };
      const counts = {
        unclaimed: 0,
        succeeded: 0,
        failed: 0,
        interrupted: 0,
        running: 0,
        unneeded: inspected?.unneeded ?? 0,
        excluded: inspected?.excluded ?? 0,
      };
      const candidates = [];

      for (const turn of eligible) {
        const [latest] = overlappingTasksForTurn(sessionTasks, turn);
        const blocked = exclusion(latest);
        if (blocked) {
          counts.excluded++;
          blockedReasons[blocked]++;
          continue;
        }
        counts[latest?.state ?? 'unclaimed']++;
        if (canExtract(latest, {trigger:'bulk'})) candidates.push(turn);
      }

      totals.unclaimed += counts.unclaimed;
      totals.succeeded += counts.succeeded;
      totals.failed += counts.failed;
      totals.interrupted += counts.interrupted;
      totals.running += counts.running;
      totals.unneeded += counts.unneeded;
      totals.excluded += counts.excluded;
      totals.blockedReasons.omitted += blockedReasons.omitted;
      totals.blockedReasons.secret += blockedReasons.secret;
      totals.blockedReasons.tooLarge += blockedReasons.tooLarge;

      sessions.push({
        sessionId,
        title: inspected?.title ?? null,
        createdAt: Number.isSafeInteger(inspected?.createdAt) ? inspected.createdAt : (Number.isSafeInteger(row.createdAt) ? row.createdAt : null),
        ...counts,
        blockedReasons,
      });
      if (candidates.length > 0) {
        candidatesBySession.push({sessionId, turns: candidates});
      }
      revisionParts.push({
        sessionId,
        eligible,
        unneeded: counts.unneeded,
        excluded: counts.excluded,
        blockedReasons,
        tasks: sessionTasks.map(taskSummaryKey),
      });
    }

    const revision = digest({workspaceId, sessions: revisionParts});
    return {revision, totals, sessions, candidatesBySession, tasksBySession};
  }

  function computePreviewRevision(workspaceId, sessionId, inspected, sessionTasks) {
    return digest({
      workspaceId,
      sessionId,
      eligible: inspected?.eligible ?? [],
      unneeded: inspected?.unneeded ?? 0,
      excluded: inspected?.excluded ?? 0,
      tasks: sessionTasks.map(taskSummaryKey),
    });
  }

  function hasLiveRunningTask(portsRef, readGrant, workspaceId, sessionId) {
    const running = portsRef.tasks.inspect(readGrant, {workspaceId, sessionId, state: 'running', limit: 1});
    const now = portsRef.clock.now();
    return (running?.items ?? []).some(item => item.deadlineAt > now);
  }

  async function handleWorkspaces(payload, signal, peer) {
    exact(payload ?? {}, []);
    const config = ports.getConfig?.() ?? {};
    const rows = listConfiguredWorkspaces(ctx?.workspaceRegistry);
    const registryRows = Array.isArray(ctx?.workspaceRegistry?.list?.()) ? ctx.workspaceRegistry.list() : [];
    const byId = new Map(registryRows.map(row => [row.id, row]));

    const workspaces = rows.map(row => {
      const excluded = isWorkspaceExcluded(config, row.storageId);
      const writable = config.enabled !== false && config.writeEnabled !== false && !excluded;
      const meta = workspaceMeta(config, row.storageId);
      const regRow = byId.get(row.nativeWorkspaceId);
      let empty = !Array.isArray(regRow?.sessionIds) || regRow.sessionIds.length === 0;
      if (!empty) {
        try {
          const ids = ports.history.sessionIds(row.storageId);
          empty = !Array.isArray(ids) || ids.length === 0;
        } catch {
          empty = true;
        }
      }
      return {
        key: row.storageId,
        title: row.title,
        writable,
        empty,
        ...(meta.projectId ? {projectId: meta.projectId} : {}),
        contributeRemote: meta.contributeRemote,
      };
    });

    assertOwnerAndHistory(peer, signal);
    return {ok: true, value: {workspaces}};
  }

  async function handleRead(payload, signal, peer) {
    exact(payload, ['workspaceKey', 'operation', 'input']);
    const {workspaceKey, operation, input} = payload;
    const workspace = findWorkspace(workspaceKey);
    const workspaceId = workspace.storageId;

    if (operation === 'history-coverage-scan-status') {
      exact(input ?? {}, []);
      assertOwnerAndHistory(peer, signal);
      return {ok: true, value: {value: {firstScan: false}}};
    }

    if (operation === 'history-bulk-status') {
      exact(input ?? {}, []);
      assertOwnerAndHistory(peer, signal);
      const job = bulkJobs.get(workspaceId) ?? null;
      return {ok: true, value: {value: job ? snapshotBulkJob(job) : null}};
    }

    if (operation === 'history-coverage') {
      const normalized = input ?? {};
      check(object(normalized), 'invalid_request');
      check(!Object.hasOwn(normalized, 'destination') && !Object.hasOwn(normalized, 'domain'), 'invalid_request');
      exact(normalized, ['limit', 'cursor', 'status']);
      const status = normalized.status ?? 'all';
      check(['all','pending','retry','running','succeeded','unneeded'].includes(status), 'invalid_request');
      const limit = normalized.limit === undefined ? DEFAULT_COVERAGE_LIMIT : normalized.limit;
      check(Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_COVERAGE_LIMIT, 'invalid_limit');
      const offset = decodeCoverageCursor(normalized.cursor, workspaceId);

      const cov = await computeWorkspaceCoverage(peer, workspace, signal);
      assertOwnerAndHistory(peer, signal);
      // A session filter never changes the workspace-wide confirmation or batch scope.
      const sessions = cov.sessions.filter(row => {
        if (status === 'all') return true;
        if (status === 'retry') return row.failed + row.interrupted > 0;
        if (status === 'unneeded') return row.unneeded + row.excluded > 0;
        return row[status === 'pending' ? 'unclaimed' : status] > 0;
      });
      const pageSessions = sessions.slice(offset, offset + limit);
      const nextOffset = offset + pageSessions.length;
      const nextCursor = nextOffset < sessions.length ? encodeCoverageCursor(workspaceId, nextOffset) : null;
      const meta = workspaceMeta(ports.getConfig?.() ?? {}, workspaceId);
      return {
        ok: true,
        value: {
          revision: cov.revision,
          value: {
            workspace: meta,
            totals: cov.totals,
            sessions: pageSessions,
            nextCursor,
          },
        },
      };
    }

    if (operation === 'history-preview') {
      check(object(input), 'invalid_request');
      check(!Object.hasOwn(input, 'destination') && !Object.hasOwn(input, 'domain'), 'invalid_request');
      exact(input, ['sessionId', 'limit', 'cursor']);
      check(boundedString(input.sessionId, 128), 'invalid_request');
      const limit = input.limit === undefined ? DEFAULT_PREVIEW_LIMIT : input.limit;
      check(Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_PREVIEW_LIMIT, 'invalid_limit');
      if (input.cursor !== undefined) check(boundedString(input.cursor, 1024), 'invalid_cursor');

      const readGrant = ports.authorize({purpose: 'owner', peer, workspaceId, signal});
      const inspected = await ports.history.inspect(workspaceId, input.sessionId, {signal});
      check(!inspected?.incognito, 'forbidden');
      const preview = await ports.history.preview(workspaceId, input.sessionId, {
        limit,
        ...(input.cursor !== undefined ? {cursor: input.cursor} : {}),
        signal,
      });
      const sessionTasks = readAllTasks(ports, readGrant, workspaceId, input.sessionId);
      assertOwnerAndHistory(peer, signal);

      const turns = (preview?.turns ?? []).map(item => {
        const ref = {turn: item.turn, startSeq: item.fromSeq, throughSeq: item.throughSeq};
        const matches = overlappingTasksForTurn(sessionTasks, ref);
        const latest = matches[0] ?? null;
        if (exclusion(latest)) return null;
        const previous = matches[1] ?? null;
        return {
          turn: item.turn,
          startSeq: item.fromSeq,
          throughSeq: item.throughSeq,
          startTime: item.startTime,
          endTime: item.endTime,
          original: item.original,
          taskState: latest ? latest.state : 'unreviewed',
          ...(latest ? {taskId: latest.taskId} : {}),
          ...(previous ? {priorState: previous.state} : {}),
        };
      }).filter(Boolean);
      const revision = computePreviewRevision(workspaceId, input.sessionId, inspected, sessionTasks);
      return {
        ok: true,
        value: {
          revision,
          value: {
            sessionId: input.sessionId,
            turns,
            nextCursor: preview?.nextCursor ?? null,
          },
        },
      };
    }

    throw new MemoryError('invalid_operation');
  }

  async function handleDistill(workspace, input, expectedRevision, signal, peer) {
    const req = validateDistillInput(input);
    const workspaceId = workspace.storageId;
    const readGrant = ports.authorize({purpose: 'owner', peer, workspaceId, signal});
    const inspected = await ports.history.inspect(workspaceId, req.sessionId, {signal});
    check(!inspected?.incognito, 'forbidden');
    const sessionTasks = readAllTasks(ports, readGrant, workspaceId, req.sessionId);
    const liveRevision = computePreviewRevision(workspaceId, req.sessionId, inspected, sessionTasks);
    check(expectedRevision === liveRevision, 'revision_conflict');

    const eligible = Array.isArray(inspected?.eligible) ? inspected.eligible : [];
    const resolvedTurns = req.turns.map(requested => {
      const hit = eligible.find(row =>
        row.turn === requested.turn &&
        row.throughSeq === requested.throughSeq &&
        (requested.startSeq === undefined || row.startSeq === requested.startSeq),
      );
      check(hit, 'history_turn_not_found');
      return {turn: hit.turn, startSeq: hit.startSeq, throughSeq: hit.throughSeq};
    }).sort((a, b) => a.startSeq - b.startSeq || a.throughSeq - b.throughSeq);

    for (let i = 1; i < resolvedTurns.length; i += 1) {
      check(resolvedTurns[i].startSeq > resolvedTurns[i - 1].throughSeq, 'invalid_request');
    }

    check(!hasLiveRunningTask(ports, readGrant, workspaceId, req.sessionId), 'stale_fence');
    for (const turn of resolvedTurns) {
      const [latest] = overlappingTasksForTurn(sessionTasks, turn);
      check(canExtract(latest, {trigger:'manual', redo:req.redo}), 'already_claimed');
    }
    reviewAdapter?.cancelSession?.(workspaceId, req.sessionId, 'manual_review');

    const runAc = new AbortController();
    const runSignal = AbortSignal.any([signal, closeAc.signal, runAc.signal].filter(Boolean));
    const selection = {
      workspaceId,
      sessionId: req.sessionId,
      trigger: 'manual',
      turns: resolvedTurns,
      redo: req.redo,
    };
    const grant = ports.authorize({
      purpose: 'manual',
      peer,
      selection,
      confirmed: true,
      expectedRevision,
      signal: runSignal,
    });
    const task = ports.tasks.claim(grant, selection);
    const work = Promise.resolve().then(() => reviewTask(ctx, ports, grant, task));
    inFlight.add(work);
    let settled;
    try {
      settled = await work;
    } finally {
      inFlight.delete(work);
    }

    const remoteSummary = remoteSummaries?.get(settled.taskId) ?? null;
    return {
      ok: true,
      value: {
        task: settled,
        ...(remoteSummary ? {remoteSummary: {...remoteSummary}} : {}),
      },
    };
  }

  async function handleBulkStart(workspace, input, expectedRevision, signal, peer) {
    const normalized = input ?? {};
    check(object(normalized), 'invalid_request');
    check(!Object.hasOwn(normalized, 'destination') && !Object.hasOwn(normalized, 'domain'), 'invalid_request');
    exact(normalized, []);

    const workspaceId = workspace.storageId;
    const existing = bulkJobs.get(workspaceId);
    check(!existing || existing.state !== 'running', 'stale_fence');
    check(!startingWorkspaces.has(workspaceId), 'stale_fence');
    startingWorkspaces.add(workspaceId);

    try {
      const cov = await computeWorkspaceCoverage(peer, workspace, signal);
      check(expectedRevision === cov.revision, 'revision_conflict');
      assertOwnerAndHistory(peer, signal);

      const startConfig = ports.getConfig?.() ?? {};
      const startBudget = readBulkBudgetConfig(startConfig);
      const initialStamp = bulkPolicyFingerprint(startConfig, workspace.storageId);
      const plannedSessions = cov.candidatesBySession
        .filter(entry => entry.turns.length > 0)
        .map(entry => ({
          sessionId: entry.sessionId,
          turns: entry.turns.map(({turn, startSeq, throughSeq}) => ({turn, startSeq, throughSeq})),
        }));
      const initialTotal = plannedSessions.reduce(
        (sum, entry) => sum + Math.ceil(entry.turns.length / startBudget.batchTurns),
        0,
      );

      const job = {
        jobId: `bulk_${randomUUID()}`,
        state: initialTotal === 0 ? 'completed' : 'running',
        totalTasks: initialTotal,
        totalTurns: plannedSessions.reduce((sum, entry) => sum + entry.turns.length, 0),
        processedTurns: 0,
        skippedTurns: 0,
        processedTasks: 0,
        succeededTasks: 0,
        failedTasks: 0,
        interruptedTasks: 0,
        skippedSessions: 0,
        tasks: [],
      };
      bulkJobs.set(workspaceId, job);

      if (initialTotal === 0) {
        return {ok: true, value: snapshotBulkJob(job)};
      }

      const jobAc = new AbortController();
      const onExternalAbort = () => jobAc.abort(new MemoryError('request_aborted'));
      if (signal?.aborted || closeAc.signal.aborted || closed) {
        job.state = 'interrupted';
        return {ok: true, value: snapshotBulkJob(job)};
      }
      signal?.addEventListener('abort', onExternalAbort, {once: true});
      closeAc.signal.addEventListener('abort', onExternalAbort, {once: true});
      activeJobControllers.add(jobAc);

      const isJobPolicyValid = () => {
        if (closed || jobAc.signal.aborted || signal?.aborted || closeAc.signal.aborted) return false;
        if (peer?.principal?.kind !== 'owner') return false;
        const liveConfig = ports.getConfig?.() ?? {};
        return bulkPolicyFingerprint(liveConfig, workspace.storageId) === initialStamp;
      };

      const estimateRemainingAfter = (sessionIdx, sessionRemainingCount, batchTurns) => {
        let count = sessionRemainingCount > 0 ? Math.ceil(sessionRemainingCount / batchTurns) : 0;
        for (let idx = sessionIdx + 1; idx < plannedSessions.length; idx += 1) {
          count += Math.ceil(plannedSessions[idx].turns.length / batchTurns);
        }
        return count;
      };

      const runner = (async () => {
        try {
          for (let sessionIdx = 0; sessionIdx < plannedSessions.length; sessionIdx += 1) {
            const entry = plannedSessions[sessionIdx];
            if (!isJobPolicyValid()) {
              job.state = 'interrupted';
              return;
            }

            let sessionSkipped = false;
            let remaining = entry.turns;
            const costCache = new Map();

            while (remaining.length > 0) {
              if (!isJobPolicyValid()) {
                job.state = 'interrupted';
                return;
              }

              const budget = readBulkBudgetConfig(ports.getConfig?.() ?? {});
              let task;
              let grant;
              let selectedTurns;
              try {
                const readGrant = ports.authorize({purpose: 'owner', peer, workspaceId, signal: jobAc.signal});
                if (hasLiveRunningTask(ports, readGrant, workspaceId, entry.sessionId)) {
                  sessionSkipped = true;
                  break;
                }
                reviewAdapter?.cancelSession?.(workspaceId, entry.sessionId, 'bulk_review');
                const current = await ports.history.inspect(workspaceId, entry.sessionId, {signal: jobAc.signal});
                check(!current?.incognito, 'forbidden');
                if (!isJobPolicyValid()) {
                  job.state = 'interrupted';
                  return;
                }

                // Measure real EventView + tool index + foreground write costs before claiming.
                const windowTurns = remaining.slice(0, budget.batchTurns);
                const sizeGrant = ports.authorize({
                  purpose: 'manual',
                  peer,
                  selection: {workspaceId, sessionId: entry.sessionId, trigger: 'bulk', turns: windowTurns, redo: false},
                  confirmed: true,
                  expectedRevision,
                  signal: jobAc.signal,
                });
                selectedTurns = await selectNextBulkBatch(ports, sizeGrant, entry.sessionId, remaining, budget, costCache);
                if (!isJobPolicyValid()) {
                  job.state = 'interrupted';
                  return;
                }

                const selection = {
                  workspaceId,
                  sessionId: entry.sessionId,
                  trigger: 'bulk',
                  turns: selectedTurns,
                  redo: false,
                };
                grant = ports.authorize({
                  purpose: 'manual',
                  peer,
                  selection,
                  confirmed: true,
                  expectedRevision,
                  signal: jobAc.signal,
                });
                task = ports.tasks.claim(grant, selection);
              } catch (error) {
                if (!isJobPolicyValid() || error?.code === 'request_aborted') {
                  job.state = 'interrupted';
                  return;
                }
                if (error?.code === 'already_claimed' || error?.code === 'stale_fence') {
                  sessionSkipped = true;
                  break;
                }
                job.state = 'interrupted';
                return;
              }

              remaining = remaining.slice(selectedTurns.length);
              job.totalTasks = job.processedTasks + 1 + estimateRemainingAfter(sessionIdx, remaining.length, budget.batchTurns);
              const settled = await reviewTask(ctx, ports, grant, task);
              const remoteSummary = remoteSummaries?.get(settled.taskId) ?? null;
              job.processedTasks += 1;
              job.processedTurns += selectedTurns.length;
              if (settled.state === 'succeeded') job.succeededTasks += 1;
              else if (settled.state === 'failed') job.failedTasks += 1;
              else job.interruptedTasks += 1;

              job.tasks.push({
                taskId: settled.taskId,
                sessionId: settled.sessionId,
                turns: (settled.selection?.turns ?? selectedTurns).map(row => row.turn),
                state: settled.state,
                reason: settled.reason ?? null,
                stats: settled.stats ? {...settled.stats} : null,
                ...(remoteSummary ? {remoteSummary: {...remoteSummary}} : {}),
              });

              if (settled.state === 'interrupted' && !isJobPolicyValid()) {
                job.state = 'interrupted';
                return;
              }
            }

            if (sessionSkipped) {
              job.skippedTurns += remaining.length;
              job.skippedSessions += 1;
              const budget = readBulkBudgetConfig(ports.getConfig?.() ?? {});
              job.totalTasks = job.processedTasks + estimateRemainingAfter(sessionIdx, 0, budget.batchTurns);
            }
          }
          job.totalTasks = job.processedTasks;
          job.state = isJobPolicyValid() ? 'completed' : 'interrupted';
        } catch {
          job.state = 'interrupted';
        } finally {
          activeJobControllers.delete(jobAc);
          signal?.removeEventListener('abort', onExternalAbort);
          closeAc.signal.removeEventListener('abort', onExternalAbort);
        }
      })();

      inFlight.add(runner);
      runner.finally(() => inFlight.delete(runner));

      return {ok: true, value: snapshotBulkJob(job)};
    } finally {
      startingWorkspaces.delete(workspaceId);
    }
  }

  async function handleWrite(payload, signal, peer) {
    exact(payload, ['workspaceKey', 'operation', 'input', 'expectedRevision', 'confirmed']);
    const {workspaceKey, operation, input, expectedRevision, confirmed} = payload;
    check(confirmed === true, 'confirmation_required');
    check(boundedString(expectedRevision, 512), 'revision_conflict');
    const workspace = findWorkspace(workspaceKey);
    const config = ports.getConfig?.() ?? {};
    check(!isWorkspaceExcluded(config, workspace.storageId), 'workspace_excluded');
    check(config.writeEnabled !== false, 'write_disabled');

    if (operation === 'history-distill') {
      return handleDistill(workspace, input, expectedRevision, signal, peer);
    }
    if (operation === 'history-bulk-start') {
      return handleBulkStart(workspace, input, expectedRevision, signal, peer);
    }
    throw new MemoryError('invalid_operation');
  }

  async function history(endpoint, payload, signal, peer) {
    if (peer?.principal?.kind !== 'owner') {
      return {ok: false, error: {code: 'forbidden', message: 'forbidden', details: {}}};
    }
    if (signal?.aborted) {
      return {ok: false, error: {code: 'request_aborted', message: 'request_aborted', details: {}}};
    }
    const combined = AbortSignal.any([signal, peer.signal, ports.signal, closeAc.signal].filter(Boolean));
    try {
      assertOwnerAndHistory(peer, combined);
      if (endpoint === 'history-workspaces') return await handleWorkspaces(payload, combined, peer);
      if (endpoint === 'history-read') return await handleRead(payload, combined, peer);
      if (endpoint === 'history-write') return await handleWrite(payload, combined, peer);
      throw new MemoryError('invalid_request');
    } catch (error) {
      if (error?.code === 'invalid_shape' && (endpoint === 'history-read' || endpoint === 'history-write' || endpoint === 'history-workspaces')) {
        return {ok: false, error: {code: 'invalid_request', message: 'invalid_request', details: {}}};
      }
      return safeFailure(error, combined);
    }
  }

  function close() {
    if (closingPromise) return closingPromise;
    closed = true;
    closingPromise = (async () => {
      closeAc.abort(new MemoryError('request_aborted'));
      for (const ac of [...activeJobControllers]) {
        ac.abort(new MemoryError('request_aborted'));
      }
      await Promise.allSettled([...inFlight]);
    })();
    return closingPromise;
  }

  return Object.freeze({history, close});
}
