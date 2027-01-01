import {MemoryError, object} from '../domain.mjs';
import {estimateContextTokens} from '../extraction-context.mjs';
import {importedEvent} from '../history.mjs';
import {finalAssistantSeqs} from '../learning/final-step.mjs';
import {privateHeader, readOnlyAgent} from '../incognito.mjs';
import {automaticReviewPolicy, REVIEW_DEFAULTS} from '../review/config.mjs';
import {createReviewActivity, reviewIntent} from '../review/activity.mjs';
import {directText} from '../review/evidence.mjs';
import {workspaceSettings} from '../workspace-config.mjs';
import {workspaceForSession} from '../workspace-identity.mjs';
import {fitTurnsToBudget, isMemoryToolName, toolIndexEntry} from './context.mjs';
import {reviewTask} from './loop.mjs';

const MAX_EVENT_VIEW_TEXT = 4_000;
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
const FATAL_WRITE_CHECK_CODES = new Set(['request_aborted', 'scope_changed', 'disabled', 'workspace_excluded', 'blocked']);
const READ_PAGE_SIZE = 256;
const TASK_PAGE_SIZE = 200;
const MAX_TASK_PAGES = 128;

const ZERO_STATS = Object.freeze({
  modelCalls: 0,
  toolCalls: 0,
  inputTokens: null,
  outputTokens: null,
  elapsedMs: 0,
  reviewedWrites: 0,
  added: 0,
  observed: 0,
  feedbacks: 0,
  relations: 0,
});

function clipText(value, limit) {
  if (typeof value !== 'string' || value.length <= limit) return value;
  let end = Math.max(0, limit - 1);
  if (end > 0 && end < value.length && /[\uD800-\uDBFF]/u.test(value[end - 1]) && /[\uDC00-\uDFFF]/u.test(value[end])) {
    end -= 1;
  }
  return value.slice(0, end) + '…';
}

function turnKey(turnRef) {
  return `${turnRef.turn}:${turnRef.startSeq}:${turnRef.throughSeq}`;
}

function toTurnRef(entry) {
  return {turn: entry.turn, startSeq: entry.startSeq, throughSeq: entry.throughSeq};
}

function extractTextBlocks(content) {
  if (!Array.isArray(content)) return '';
  const blocks = [];
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      blocks.push(block.text);
    }
  }
  return blocks.join('\n');
}

function eventTime(ev) {
  return Number.isSafeInteger(ev?.time) && ev.time >= 0 ? ev.time : null;
}

function deriveToolOk(data, message) {
  if (data?.ok === false || message?.isError === true || data?.isError === true || data?.error != null) return false;
  if (typeof data?.ok === 'boolean') return data.ok;
  if (typeof message?.isError === 'boolean') return !message.isError;
  if (typeof data?.isError === 'boolean') return !data.isError;
  return true;
}

function domainForCard(card) {
  return card?.shareScope === 'shareable' ? 'team' : 'personal';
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
        const domain = domainForCard(card);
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

function parseClaimedHistory(history) {
  const exactKeys = new Set();
  const claimedTurns = new Set();
  const ranges = [];

  function addTurnCoord(item) {
    if (!object(item)) return;
    const hasStart = Number.isSafeInteger(item.startSeq) && item.startSeq >= 0;
    const hasThrough = Number.isSafeInteger(item.throughSeq) && item.throughSeq >= 0;
    const hasTurn = Number.isSafeInteger(item.turn) && item.turn >= 0;
    if (hasStart && hasThrough && item.throughSeq >= item.startSeq) {
      ranges.push({startSeq: item.startSeq, throughSeq: item.throughSeq});
      if (hasTurn) exactKeys.add(`${item.turn}:${item.startSeq}:${item.throughSeq}`);
      return;
    }
    if (hasTurn) claimedTurns.add(item.turn);
  }

  function addEntry(entry) {
    if (entry === null || entry === undefined) return;
    if (typeof entry === 'number') {
      if (Number.isSafeInteger(entry) && entry >= 0) claimedTurns.add(entry);
      return;
    }
    if (typeof entry === 'string') {
      const triple = /^(\d+):(\d+):(\d+)$/u.exec(entry);
      if (triple) {
        const startSeq = Number(triple[2]);
        const throughSeq = Number(triple[3]);
        exactKeys.add(entry);
        if (Number.isSafeInteger(startSeq) && Number.isSafeInteger(throughSeq) && throughSeq >= startSeq) {
          ranges.push({startSeq, throughSeq});
        }
        return;
      }
      const pair = /^(\d+):(\d+)$/u.exec(entry);
      if (pair) {
        const startSeq = Number(pair[1]);
        const throughSeq = Number(pair[2]);
        if (Number.isSafeInteger(startSeq) && Number.isSafeInteger(throughSeq) && throughSeq >= startSeq) {
          ranges.push({startSeq, throughSeq});
        }
        return;
      }
      if (/^\d+$/u.test(entry)) {
        const turn = Number(entry);
        if (Number.isSafeInteger(turn) && turn >= 0) claimedTurns.add(turn);
      }
      return;
    }
    if (!object(entry)) return;
    // Task snapshots (regardless of running/succeeded/failed/interrupted) claim every turn they touched.
    if (Array.isArray(entry.selection?.turns)) {
      for (const turnRef of entry.selection.turns) addTurnCoord(turnRef);
      return;
    }
    addTurnCoord(entry);
  }

  if (history === null || history === undefined) {
    return {exactKeys, claimedTurns, ranges};
  }
  if (history instanceof Map) {
    for (const val of history.values()) addEntry(val);
    return {exactKeys, claimedTurns, ranges};
  }
  if (typeof history === 'object' && Array.isArray(history.items)) {
    for (const item of history.items) addEntry(item);
    return {exactKeys, claimedTurns, ranges};
  }
  if (typeof history[Symbol.iterator] === 'function') {
    for (const item of history) addEntry(item);
  }
  return {exactKeys, claimedTurns, ranges};
}

function isTurnClaimed(candidate, claimed) {
  if (claimed.exactKeys.has(turnKey(candidate))) return true;
  if (claimed.claimedTurns.has(candidate.turn)) return true;
  for (const r of claimed.ranges) {
    if (!(candidate.throughSeq < r.startSeq || candidate.startSeq > r.throughSeq)) {
      return true;
    }
  }
  return false;
}

function collectTurnCandidates(events, inheritedEventCount = 0) {
  if (!Array.isArray(events) || events.length === 0) return [];
  const finalReplies = finalAssistantSeqs(events);
  let inheritedFloor = Number.isSafeInteger(inheritedEventCount) && inheritedEventCount > 0
    ? inheritedEventCount
    : 0;
  const candidates = [];
  let prelude = null;
  let current = null;

  for (const ev of events) {
    if (!object(ev) || !Number.isSafeInteger(ev.seq) || ev.seq < 0 || typeof ev.type !== 'string') {
      continue;
    }

    if (ev.type === 'session/end-seed') {
      if (ev.data?.imported === true) return [];
      if (ev.data?.inherited === true) {
        inheritedFloor = Math.max(inheritedFloor, ev.seq + 1);
        while (candidates.length > 0 && candidates.at(-1).startSeq <= ev.seq) {
          candidates.pop();
        }
      }
      prelude = null;
      current = null;
      continue;
    }

    if (importedEvent(ev)) {
      return [];
    }

    if (ev.seq < inheritedFloor) {
      continue;
    }

    if (ev.type === 'turn/start') {
      if (!current && Number.isSafeInteger(ev.data?.turn) && ev.data.turn >= 0) {
        current = {
          turn: ev.data.turn,
          startSeq: ev.seq,
          hasDirectUser: Boolean(prelude?.hasDirectUser),
          userChars: prelude?.userChars ?? 0,
          assistantChars: 0,
          explicit: prelude?.explicit ?? false,
          toolCalls: new Map(),
          nonMemoryTools: [],
          nonMemoryToolResults: 0,
          costEvents: prelude ? [...prelude.costEvents] : [],
          toolIndexEntries: [],
        };
      }
      prelude = null;
      continue;
    }

    if (ev.type === 'user/message') {
      const text = directText(ev);
      if (text !== undefined && (ev.sourceEventSeqs?.length ?? 0) === 0) {
        const hasText = text.trim().length > 0;
        const explicit = hasText && reviewIntent(text).explicit;
        const clipped = text.length > MAX_EVENT_VIEW_TEXT;
        const costEntry = {
          ref: `U${ev.seq}`,
          role: 'user',
          at: eventTime(ev),
          text: clipped ? clipText(text, MAX_EVENT_VIEW_TEXT) : text,
          ...(clipped ? {omitted: true} : {}),
        };
        if (current) {
          if (hasText) current.hasDirectUser = true;
          current.userChars += text.length;
          if (explicit) current.explicit = true;
          current.costEvents.push(costEntry);
        } else {
          prelude ??= {hasDirectUser: false, userChars: 0, explicit: false, costEvents: []};
          if (hasText) prelude.hasDirectUser = true;
          prelude.userChars += text.length;
          if (explicit) prelude.explicit = true;
          prelude.costEvents.push(costEntry);
        }
      }
      continue;
    }

    if (!current) continue;

    if (ev.type === 'assistant/message') {
      if ((ev.surfaceOp === undefined || ev.surfaceOp === 'append') && (ev.sourceEventSeqs?.length ?? 0) === 0) {
        const message = ev.data?.message;
        if (message?.role === 'assistant' && message.source?.kind === 'model') {
          const text = extractTextBlocks(message.content);
          if (text) {
            const clipped = text.length > MAX_EVENT_VIEW_TEXT;
            current.assistantChars += text.length;
            if (finalReplies.has(ev.seq)) current.costEvents.push({
              ref: `A${ev.seq}`,
              role: 'assistant',
              at: eventTime(ev),
              text: clipped ? clipText(text, MAX_EVENT_VIEW_TEXT) : text,
              ...(clipped ? {omitted: true} : {}),
            });
          }
        }
      }
      continue;
    }

    if (ev.type === 'tool/call') {
      const callId = ev.data?.callId;
      const name = ev.data?.name;
      if (typeof callId === 'string' && callId.length > 0 && typeof name === 'string' && name.length > 0) {
        current.toolCalls.set(callId, {name});
      }
      continue;
    }

    if (ev.type === 'tool/result') {
      const message = ev.data?.message;
      const callId = message?.toolCallId;
      if (typeof callId === 'string' && current.toolCalls.has(callId) && message?.source?.kind === 'tool' && message.source.callId === callId) {
        const call = current.toolCalls.get(callId);
        current.toolCalls.delete(callId);
        const ref = `T${ev.seq}`;
        const at = eventTime(ev);
        const ok = deriveToolOk(ev.data, message);
        // Raw logs lack EventView's redaction flag. Reserve its maximum cost.
        current.toolIndexEntries.push(toolIndexEntry({ref, toolName: call.name, ok, at, omitted: true}, current.turn));
        if (!isMemoryToolName(call.name)) {
          current.nonMemoryToolResults += 1;
          current.nonMemoryTools.push(call.name);
        }
      }
      continue;
    }

    if (ev.type === 'turn/end') {
      if (ev.data?.turn === current.turn) {
        if (ev.data?.reason?.kind === 'completed' && current.hasDirectUser && current.startSeq >= inheritedFloor) {
          const serialized = JSON.stringify({
            turn: current.turn,
            turnRef: `S${REVIEW_DEFAULTS.batchTurns}`,
            startSeq: current.startSeq,
            throughSeq: ev.seq,
            events: current.costEvents,
          });
          let toolsChars = 0;
          let toolsTokens = 0;
          for (const idxEntry of current.toolIndexEntries) {
            const toolStr = JSON.stringify(idxEntry);
            toolsChars += toolStr.length + 1;
            toolsTokens += estimateContextTokens(toolStr) + 1;
          }
          candidates.push({
            turn: current.turn,
            startSeq: current.startSeq,
            throughSeq: ev.seq,
            endTime: Number.isSafeInteger(ev.time) && ev.time >= 0 ? ev.time : null,
            userChars: current.userChars,
            assistantChars: current.assistantChars,
            explicit: current.explicit,
            nonMemoryTools: current.nonMemoryTools,
            nonMemoryToolResults: current.nonMemoryToolResults,
            costChars: serialized.length + toolsChars,
            costTokens: estimateContextTokens(serialized) + toolsTokens,
          });
        }
        current = null;
        prelude = null;
      }
    }
  }

  return candidates;
}

function readBudgetConfig(config) {
  const review = config?.review ?? config ?? {};
  const batchTurns = Number.isInteger(review.batchTurns) && review.batchTurns >= 1
    ? Math.min(review.batchTurns, REVIEW_DEFAULTS.batchTurns)
    : REVIEW_DEFAULTS.batchTurns;
  const maxContextChars = Number.isInteger(review.maxContextChars) && review.maxContextChars >= 1
    ? review.maxContextChars
    : REVIEW_DEFAULTS.maxContextChars;
  const dialogTokens = Number.isInteger(review.dialogTokens) && review.dialogTokens >= 1
    ? review.dialogTokens
    : REVIEW_DEFAULTS.dialogTokens;
  const idleMs = Number.isInteger(review.idleMs) && review.idleMs >= 0
    ? review.idleMs
    : REVIEW_DEFAULTS.idleMs;
  const minIntervalMs = Number.isInteger(review.minIntervalMs) && review.minIntervalMs >= 0
    ? review.minIntervalMs
    : REVIEW_DEFAULTS.minIntervalMs;
  const fallbackMs = Number.isInteger(review.fallbackMs) && review.fallbackMs >= 0
    ? review.fallbackMs
    : REVIEW_DEFAULTS.fallbackMs;
  return {batchTurns, maxContextChars, dialogTokens, idleMs, minIntervalMs, fallbackMs};
}

function fitWithReserve(candidates, budget) {
  try {
    const fitted = fitTurnsToBudget(candidates, {
      batchTurns: budget.batchTurns,
      maxContextChars: budget.maxContextChars,
      dialogTokens: budget.dialogTokens,
      reservedChars: BASE_RESERVED_CHARS,
      reservedTokens: BASE_RESERVED_TOKENS,
    });
    return {
      selected: fitted.turns.map(toTurnRef),
      remainingCount: fitted.remaining.length,
    };
  } catch (error) {
    if (error?.code === 'too_large') {
      // Isolate an oversized single turn so it fails explicitly without stalling later turns.
      return {
        selected: [toTurnRef(candidates[0])],
        remainingCount: candidates.length - 1,
      };
    }
    throw error;
  }
}

function selectWithFilter(events, config, history, eligibleKeys) {
  const inheritedEventCount = Number.isSafeInteger(config?.inheritedEventCount) ? config.inheritedEventCount : 0;
  const candidates = collectTurnCandidates(events, inheritedEventCount);
  const claimed = parseClaimedHistory(history);
  const unclaimed = candidates.filter(candidate => {
    if (isTurnClaimed(candidate, claimed)) return false;
    if (eligibleKeys && !eligibleKeys.has(turnKey(candidate))) return false;
    return true;
  });
  if (unclaimed.length === 0) {
    return {selected: [], unclaimed: [], remainingCount: 0};
  }
  const budget = readBudgetConfig(config);
  const {selected, remainingCount} = fitWithReserve(unclaimed, budget);
  return {selected, unclaimed, remainingCount};
}

/**
 * Select the next ordered batch of unclaimed, completed, direct-user, non-inherited
 * turns that fit within `batchTurns` and dialog context budgets (isolating an oversized
 * first turn alone so callers can record an explicit single-turn `too_large` failure).
 */
export function selectTurns(events, config = {}, history = null) {
  return selectWithFilter(events, config, history, null).selected;
}

function isInboxEmpty(agent) {
  const nextTurn = agent?.inbox?.nextTurn;
  const nextStep = agent?.inbox?.nextStep;
  return (!Array.isArray(nextTurn) || nextTurn.length === 0) && (!Array.isArray(nextStep) || nextStep.length === 0);
}

function isAgentIdle(agent) {
  return agent?.status === 'idle' && isInboxEmpty(agent);
}

function resolveAgentScope(ctx, agent) {
  const sessionId = agent?.session?.id;
  try {
    const workspaceId = workspaceForSession(ctx.workspaceRegistry, sessionId)?.id;
    return workspaceId ? {workspaceId, sessionId} : null;
  } catch {
    return null;
  }
}

function isAutoPolicyAllowed(ctx, ports, workspaceId, agent) {
  if (privateHeader(agent?.session?.header)) return false;
  const config = ports.getConfig?.() ?? {};
  if (config.enabled !== true) return false;
  if (automaticReviewPolicy(config).state !== 'on') return false;
  if (resolveAgentScope(ctx, agent)?.workspaceId !== workspaceId) return false;
  if (config.excludedWorkspaces?.includes(workspaceId)) return false;
  if (!workspaceSettings(config.workspaces, workspaceId).autoDistill) return false;
  if (agent?.session?.header?.origin === 'subagent' && config.review?.agentTeams !== 'scoped') {
    return false;
  }
  return true;
}

async function readAllSessionEvents(ctx, state, signal) {
  const session = state.agent?.session;
  if (typeof session?.snapshotEvents === 'function') {
    return session.snapshotEvents(0);
  }
  const persistence = ctx?.sessionPersistence;
  if (typeof persistence?.open !== 'function') {
    return [];
  }
  const handle = await persistence.open(state.sessionId, 'read', signal ? {signal} : undefined);
  try {
    const events = [];
    let offset = 0;
    while (true) {
      signal?.throwIfAborted();
      const page = await handle.read(offset, READ_PAGE_SIZE, signal ? {signal} : undefined);
      const batch = Array.isArray(page?.events) ? page.events : [];
      if (batch.length === 0) break;
      events.push(...batch);
      offset += batch.length;
      if (batch.length < READ_PAGE_SIZE) break;
    }
    return events;
  } finally {
    await handle.close();
  }
}

async function readAllClaimedTasks(ports, readGrant, workspaceId, sessionId) {
  const tasks = [];
  const seenCursors = new Set();
  let cursor;
  for (let pageNo = 0; pageNo < MAX_TASK_PAGES; pageNo += 1) {
    readGrant.assert('read');
    const filter = {
      workspaceId,
      sessionId,
      limit: TASK_PAGE_SIZE,
      ...(cursor === undefined ? {} : {cursor}),
    };
    const page = ports.tasks.inspect(readGrant, filter);
    const items = Array.isArray(page?.items) ? page.items : [];
    tasks.push(...items);
    if (!page?.nextCursor || seenCursors.has(page.nextCursor)) break;
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return tasks;
}

function evaluateActivity(unclaimed) {
  const activity = createReviewActivity();
  for (const candidate of unclaimed) {
    activity.add(turnKey(candidate), {
      userChars: candidate.userChars,
      assistantChars: candidate.assistantChars,
      toolResults: candidate.nonMemoryToolResults,
      tools: candidate.nonMemoryTools,
      explicit: candidate.explicit,
      noMaintenance: false,
    });
  }
  return activity.snapshot();
}

function stateKey(workspaceId, sessionId) {
  return `${workspaceId}\0${sessionId}`;
}

/**
 * Coordinate idle/interval/fallback timers, activity gating, budget-bounded turn
 * selection, per-session mutual exclusion, and cooperative abort for Review Agent runs.
 */
export function createScheduler(ctx, ports, run = reviewTask) {
  const clock = ports.clock;
  const states = new Map();
  const bySessionId = new Map();
  const inFlight = new Set();
  let closed = false;
  let closingPromise = null;

  function expire() {
    if (typeof ports.tasks?.expire !== 'function') return 0;
    return ports.tasks.expire(clock.now());
  }

  function clearTimer(state) {
    if (state.timer !== null) {
      clock.clearTimeout(state.timer);
      state.timer = null;
      state.timerAt = null;
    }
  }

  function abortRunning(state, reason = 'request_aborted') {
    if (state.running) {
      state.running.ac.abort(new MemoryError(reason));
    }
  }

  function armTimerAt(state, targetAt) {
    if (closed || state.detached || state.running || state.checking) return;
    if (!isAgentIdle(state.agent)) return;
    const now = clock.now();
    const at = Math.max(now, targetAt);
    if (state.timer !== null && state.timerAt === at) return;
    clearTimer(state);
    const delay = Math.max(0, at - now);
    state.timerAt = at;
    state.timer = clock.setTimeout(() => {
      state.timer = null;
      state.timerAt = null;
      void runCheck(state);
    }, delay);
  }

  function scheduleIdleCheck(state) {
    if (closed || state.detached || state.running || state.checking) return;
    if (!isAgentIdle(state.agent)) return;
    if (!isAutoPolicyAllowed(ctx, ports, state.workspaceId, state.agent)) return;
    const now = clock.now();
    if (state.idleSince === null) state.idleSince = now;
    const budget = readBudgetConfig(ports.getConfig?.() ?? {});
    const idleAt = state.idleSince + budget.idleMs;
    const intervalAt = state.lastRunAt !== null ? state.lastRunAt + budget.minIntervalMs : 0;
    const dueAt = Math.max(idleAt, intervalAt);
    if (state.timer !== null && state.timerAt !== null && state.timerAt <= dueAt) return;
    armTimerAt(state, dueAt);
  }

  function isLiveAgent(state) {
    if (typeof ctx?.agents?.get === 'function') {
      return ctx.agents.get(state.sessionId) === state.agent;
    }
    return true;
  }

  async function runCheck(state) {
    if (closed || state.detached || state.running || state.checking || ports.signal?.aborted) return;
    if (!isLiveAgent(state) || !isAgentIdle(state.agent)) {
      state.idleSince = null;
      return;
    }
    if (!isAutoPolicyAllowed(ctx, ports, state.workspaceId, state.agent)) return;

    const now = clock.now();
    const config = ports.getConfig?.() ?? {};
    const budget = readBudgetConfig(config);
    if (state.idleSince === null) state.idleSince = now;
    const idleAt = state.idleSince + budget.idleMs;
    const intervalAt = state.lastRunAt !== null ? state.lastRunAt + budget.minIntervalMs : 0;
    const earliestAllowed = Math.max(idleAt, intervalAt);
    if (now < earliestAllowed) {
      armTimerAt(state, earliestAllowed);
      return;
    }

    const checkAc = new AbortController();
    const checkSignals = [checkAc.signal, ports.signal].filter(Boolean);
    const checkSignal = checkSignals.length === 1 ? checkSignals[0] : AbortSignal.any(checkSignals);
    state.checking = checkAc;
    let remainingAfterBatch = 0;
    let nextTimerAt = null;
    let ranTask = false;
    let taskPromise = null;

    const isCheckActive = () =>
      !closed &&
      !state.detached &&
      !checkSignal.aborted &&
      state.checking === checkAc &&
      isLiveAgent(state) &&
      isAgentIdle(state.agent);

    try {
      if (state.agent.session.header?.parentSession && await readOnlyAgent(ctx,state.agent)) return;
      const inspected = await ports.history.inspect(state.workspaceId, state.sessionId, {signal: checkSignal});
      if (inspected?.incognito) return;
      if (!isCheckActive() || !isAutoPolicyAllowed(ctx, ports, state.workspaceId, state.agent)) return;

      const eligibleTurns = Array.isArray(inspected?.eligible) ? inspected.eligible : [];
      if (eligibleTurns.length === 0) return;

      const rawEvents = await readAllSessionEvents(ctx, state, checkSignal);
      if (!isCheckActive()) return;

      const readGrant = ports.authorize({purpose: 'read', exec: {agent: state.agent, signal: checkSignal}});
      const claimedTasks = await readAllClaimedTasks(ports, readGrant, state.workspaceId, state.sessionId);
      if (!isCheckActive()) return;

      // Preserve minIntervalMs across restarts by reading the latest auto task timestamp.
      for (const task of claimedTasks) {
        if (task.trigger !== 'auto') continue;
        const ts = Number.isSafeInteger(task.finishedAt) ? task.finishedAt : task.startedAt;
        if (Number.isSafeInteger(ts) && (state.lastRunAt === null || ts > state.lastRunAt)) {
          state.lastRunAt = ts;
        }
      }
      const latestConfig = ports.getConfig?.() ?? {};
      const latestBudget = readBudgetConfig(latestConfig);
      const postInspectNow = clock.now();
      const refreshedIntervalAt = state.lastRunAt !== null ? state.lastRunAt + latestBudget.minIntervalMs : 0;
      const refreshedIdleAt = state.idleSince !== null ? state.idleSince + latestBudget.idleMs : postInspectNow;
      if (postInspectNow < Math.max(refreshedIdleAt, refreshedIntervalAt)) {
        nextTimerAt = Math.max(refreshedIdleAt, refreshedIntervalAt);
        return;
      }

      const eligibleKeys = new Set(eligibleTurns.map(turnKey));
      let {selected, unclaimed, remainingCount} = selectWithFilter(
        rawEvents,
        {...latestConfig, inheritedEventCount: state.agent.session?.inheritedEventCount ?? 0},
        claimedTasks,
        eligibleKeys,
      );
      if (selected.length === 0) {
        state.pendingSince.clear();
        return;
      }

      // Maintain earliest completion timestamp per unclaimed eligible turn.
      const unclaimedKeys = new Set();
      let earliestPendingAt = null;
      for (const candidate of unclaimed) {
        const key = turnKey(candidate);
        unclaimedKeys.add(key);
        if (!state.pendingSince.has(key)) {
          const evTime = candidate.endTime !== null ? candidate.endTime : postInspectNow;
          state.pendingSince.set(key, Math.min(evTime, postInspectNow));
        }
        const recorded = state.pendingSince.get(key);
        if (earliestPendingAt === null || recorded < earliestPendingAt) {
          earliestPendingAt = recorded;
        }
      }
      for (const key of state.pendingSince.keys()) {
        if (!unclaimedKeys.has(key)) state.pendingSince.delete(key);
      }

      const snapshot = evaluateActivity(unclaimed);
      if (!snapshot.eligible) {
        const fallbackAt = (earliestPendingAt ?? postInspectNow) + latestBudget.fallbackMs;
        if (postInspectNow < fallbackAt) {
          nextTimerAt = fallbackAt;
          return;
        }
      }

      // Include committed foreground write cards/attempts/cardRefs before claiming so batches
      // near maxContextChars or dialogTokens never over-claim into buildInput too_large.
      if (typeof ports.listTurnWrites === 'function') {
        const window = unclaimed.slice(0, latestBudget.batchTurns);
        let writes;
        try {
          writes = await ports.listTurnWrites(readGrant, window.map(toTurnRef));
        } catch (error) {
          if (checkSignal.aborted || FATAL_WRITE_CHECK_CODES.has(error?.code)) return;
          writes = [];
        }
        if (!isCheckActive() || !isAutoPolicyAllowed(ctx, ports, state.workspaceId, state.agent)) return;
        const sizedWindow = applyWriteCosts(window, writes);
        const refit = fitWithReserve(sizedWindow, latestBudget);
        selected = refit.selected;
        remainingCount = unclaimed.length - selected.length;
      }

      if (!isCheckActive() || !isAutoPolicyAllowed(ctx, ports, state.workspaceId, state.agent)) return;

      const taskAc = new AbortController();
      const selection = {
        workspaceId: state.workspaceId,
        sessionId: state.sessionId,
        trigger: 'auto',
        turns: selected,
        redo: false,
      };
      const grant = ports.authorize({
        purpose: 'auto',
        agent: state.agent,
        selection,
        signal: taskAc.signal,
      });
      const task = ports.tasks.claim(grant, selection);

      for (const turnRef of selected) {
        state.pendingSince.delete(turnKey(turnRef));
      }
      state.lastRunAt = clock.now();
      remainingAfterBatch = remainingCount;
      ranTask = true;
      if (state.checking === checkAc) state.checking = null;

      try {
        taskPromise = Promise.resolve(run(ctx, ports, grant, task));
      } catch (error) {
        taskPromise = Promise.reject(error);
      }
      state.running = {taskId: task.taskId, ac: taskAc, promise: taskPromise};
      inFlight.add(taskPromise);

      try {
        await taskPromise;
      } catch (error) {
        // Fallback settle only if a custom run callback threw before finishing the task.
        try {
          const isAbort = taskAc.signal.aborted || ports.signal?.aborted || error?.code === 'request_aborted';
          ports.tasks.finish(
            grant,
            task,
            isAbort ? 'interrupted' : 'failed',
            isAbort ? 'request_aborted' : 'review_failed',
            ZERO_STATS,
          );
        } catch {
          // Task already settled (stale_fence) or grant revoked.
        }
      } finally {
        const endNow = clock.now();
        state.lastRunAt = state.lastRunAt === null ? endNow : Math.max(state.lastRunAt, endNow);
        state.running = null;
        inFlight.delete(taskPromise);
      }
    } catch {
      // Non-fatal skip (stale_fence, already_claimed, policy change, ineligible history, or aborted check).
    } finally {
      if (state.checking === checkAc) state.checking = null;
      if (nextTimerAt !== null && !closed && !state.detached && !state.running && isAgentIdle(state.agent)) {
        armTimerAt(state, nextTimerAt);
      } else if (ranTask && remainingAfterBatch > 0 && !closed && !state.detached && isAgentIdle(state.agent)) {
        scheduleIdleCheck(state);
      }
    }
  }

  function interruptForeground(state) {
    clearTimer(state);
    state.idleSince = null;
    if (state.checking) {
      state.checking.abort(new MemoryError('request_aborted'));
      state.checking = null;
    }
    abortRunning(state, 'request_aborted');
  }

  function attachAgent(agent) {
    if (closed || !agent || privateHeader(agent.session?.header)) return;
    const scope = resolveAgentScope(ctx, agent);
    if (!scope) return;
    const key = stateKey(scope.workspaceId, scope.sessionId);
    const previous = bySessionId.get(scope.sessionId);
    if (previous && previous.key !== key) detachAgent(previous.agent);
    const existing = states.get(key);
    if (existing) {
      if (existing.agent === agent) return;
      detachAgent(existing.agent);
    }
    const state = {
      key,
      workspaceId: scope.workspaceId,
      sessionId: scope.sessionId,
      agent,
      timer: null,
      timerAt: null,
      idleSince: null,
      lastRunAt: null,
      pendingSince: new Map(),
      seenEndSeqs: new Set(),
      checking: null,
      running: null,
      detached: false,
    };
    states.set(key, state);
    bySessionId.set(scope.sessionId, state);
    if (isAgentIdle(agent)) {
      scheduleIdleCheck(state);
    }
  }

  function detachAgent(agent) {
    // The registry may already have dropped or moved this session.
    const state = bySessionId.get(agent?.session?.id);
    if (!state || state.agent !== agent) return;
    state.detached = true;
    interruptForeground(state);
    states.delete(state.key);
    bySessionId.delete(state.sessionId);
  }

  async function stopSessions(sessionIds) {
    const pending = [];
    for (const id of sessionIds) {
      const state = bySessionId.get(id);
      if (!state) continue;
      if (state.running) pending.push(state.running.promise);
      detachAgent(state.agent);
    }
    await Promise.allSettled(pending);
  }

  function onAgentStatus(agent, status) {
    if (closed || !agent) return;
    const scope = resolveAgentScope(ctx, agent);
    if (!scope) return;
    if (typeof ctx?.agents?.get === 'function' && ctx.agents.get(scope.sessionId) !== agent) return;
    attachAgent(agent);
    const state = states.get(stateKey(scope.workspaceId, scope.sessionId));
    if (!state || state.agent !== agent) return;
    if (status !== 'idle' || !isInboxEmpty(agent)) {
      interruptForeground(state);
      return;
    }
    scheduleIdleCheck(state);
  }

  function onInboxActivity(agent) {
    if (closed || !agent) return;
    const scope = resolveAgentScope(ctx, agent);
    if (!scope) return;
    const state = states.get(stateKey(scope.workspaceId, scope.sessionId));
    if (!state || state.agent !== agent) return;
    if (!isInboxEmpty(agent) || agent.status !== 'idle') {
      interruptForeground(state);
    }
  }

  function onInboxCheck(agent) {
    if (closed || !agent) return;
    const scope = resolveAgentScope(ctx, agent);
    if (!scope) return;
    const state = states.get(stateKey(scope.workspaceId, scope.sessionId));
    if (!state || state.agent !== agent) return;
    if (isAgentIdle(agent)) {
      scheduleIdleCheck(state);
    }
  }

  function onSessionEvent(session, event) {
    if (closed || !session || !event || typeof event.type !== 'string') return;
    const state = bySessionId.get(session.id);
    if (!state || state.detached) return;
    if (event.type === 'turn/start') {
      interruptForeground(state);
      return;
    }
    if (event.type === 'user/message') {
      interruptForeground(state);
      return;
    }
    if (event.type === 'turn/end') {
      if (Number.isSafeInteger(event.seq)) {
        if (state.seenEndSeqs.has(event.seq)) return;
        state.seenEndSeqs.add(event.seq);
        if (state.seenEndSeqs.size > 512) {
          const oldest = state.seenEndSeqs.values().next().value;
          state.seenEndSeqs.delete(oldest);
        }
      }
      if (event.data?.reason?.kind === 'completed' && isAgentIdle(state.agent)) {
        state.idleSince = clock.now();
        scheduleIdleCheck(state);
      }
      return;
    }
    // Memory tool events never trigger review scheduling or fast-path activity.
    if (event.type === 'tool/call' && isMemoryToolName(event.data?.name)) {
      return;
    }
    if (event.type === 'tool/result') {
      return;
    }
  }

  function onPolicyChanged() {
    if (closed) return;
    for (const state of [...states.values()]) {
      if (resolveAgentScope(ctx,state.agent)?.workspaceId !== state.workspaceId) {
        detachAgent(state.agent);
        continue;
      }
      if (!isAutoPolicyAllowed(ctx, ports, state.workspaceId, state.agent)) {
        interruptForeground(state);
      } else if (isAgentIdle(state.agent)) {
        scheduleIdleCheck(state);
      }
    }
    for (const agent of ctx.agents?.list?.() ?? []) attachAgent(agent);
  }

  function cancelSession(workspaceId, sessionId, reason = 'request_aborted') {
    const state = states.get(stateKey(workspaceId, sessionId));
    if (!state) return false;
    clearTimer(state);
    state.idleSince = null;
    if (state.checking) {
      state.checking.abort(new MemoryError(reason));
      state.checking = null;
    }
    if (state.running) {
      abortRunning(state, reason);
      return true;
    }
    return false;
  }

  function close() {
    if (closingPromise) return closingPromise;
    closed = true;
    closingPromise = (async () => {
      for (const state of states.values()) {
        interruptForeground(state);
      }
      await Promise.allSettled([...inFlight]);
      states.clear();
      bySessionId.clear();
    })();
    return closingPromise;
  }

  // Clear crash-orphaned expired running tasks immediately on startup.
  expire();

  return Object.freeze({
    expire,
    attachAgent,
    detachAgent,
    stopSessions,
    onAgentStatus,
    onInboxActivity,
    onInboxCheck,
    onSessionEvent,
    onPolicyChanged,
    cancelSession,
    close,
  });
}
