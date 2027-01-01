import {check, exact, MemoryError, object} from '../domain.mjs';
import {isMemoryToolName} from './context.mjs';
import {
  assertLive,
  clipText,
  combineSignals,
  createCursorCodec,
  listCompletedTurns,
  MEMORY_TOOL_PLACEHOLDER,
  projectEvent,
  readAllTurnEvents,
  searchHistorySessions,
  searchSessionTurns,
} from './session-search.mjs';

const MAX_TOOL_RESULT_PAGE_CHARS = 4000;
const MAX_PAGE_BUDGET_CHARS = 12_000;
const MAX_CONTEXT_WINDOW = 10;
const DEFAULT_CONTEXT_WINDOW = 2;
const DEFAULT_MEMORY_LIMIT = 5;
const MAX_MEMORY_LIMIT = 10;
const READ_TURN_PAGE_LIMIT = 50;
const MAX_WRITES_PAGE_ITEMS = 10;
const MAX_CURSOR_INPUT_LEN = 4096;
const MAX_EXTRACTED_CARD_IDS = 20;
const MAX_JSON_WALK_DEPTH = 6;
const OPAQUE_CARD_ID_RE = /^[\w.-]{1,128}$/u;

const FATAL_PORT_CODES = new Set([
  'request_aborted',
  'scope_changed',
  'disabled',
  'workspace_excluded',
]);

const NON_FATAL_TEAM_CODES = new Set([
  'unbound_team',
  'remote_unavailable',
  'transport_unknown',
  'team_credentials_unavailable',
  'semantic_unavailable',
  'unauthorized',
  'forbidden',
]);

const TOOL_SCHEMAS = Object.freeze([
  Object.freeze({
    name: 'search_memory',
    description: 'Search visible personal and/or team memory cards within the current workspace.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: {type: 'string', maxLength: 512},
        domain: {type: 'string', enum: ['personal', 'team', 'both']},
        limit: {type: 'integer', minimum: 1, maximum: 10},
        cursor: {type: 'string'},
      },
    }),
  }),
  Object.freeze({
    name: 'read_memory',
    description: 'Read full visible details of a memory card by task-issued card ref (M<n>).',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: ['ref'],
      properties: {
        ref: {type: 'string'},
        cursor: {type: 'string'},
      },
    }),
  }),
  Object.freeze({
    name: 'read_evidence',
    description: 'Read evidence items attached to a visible memory card by task-issued card ref (M<n>).',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: ['ref'],
      properties: {
        ref: {type: 'string'},
        cursor: {type: 'string'},
      },
    }),
  }),
  Object.freeze({
    name: 'read_source',
    description: 'Read bounded original source turn text for an issued evidence sourceRef handle.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: ['ref'],
      properties: {
        ref: {type: 'string'},
        cursor: {type: 'string'},
      },
    }),
  }),
  Object.freeze({
    name: 'read_turn',
    description: 'Read an issued turn (S/H, at most one assistant reply per page) or inspect clipped text of an issued assistant ref (A) from the selected task turns only. Continue only as needed with nextCursor.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: ['ref'],
      properties: {
        ref: {type: 'string'},
        cursor: {type: 'string'},
      },
    }),
  }),
  Object.freeze({
    name: 'read_context',
    description: 'Read adjacent completed turns before/after a task-issued turn ref within the same session. Only the final assistant step is included per turn.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: ['ref'],
      properties: {
        ref: {type: 'string'},
        before: {type: 'integer', minimum: 0, maximum: 10},
        after: {type: 'integer', minimum: 0, maximum: 10},
        cursor: {type: 'string'},
      },
    }),
  }),
  Object.freeze({
    name: 'search_session',
    description: 'Search completed turns inside the current task session only.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: {type: 'string', maxLength: 512},
        limit: {type: 'integer', minimum: 1, maximum: 10},
        cursor: {type: 'string'},
      },
    }),
  }),
  Object.freeze({
    name: 'read_tool_result',
    description: 'Read bounded output of an issued tool event ref; legacy memory tool outputs are re-projected.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: ['ref'],
      properties: {
        ref: {type: 'string'},
        cursor: {type: 'string'},
      },
    }),
  }),
  Object.freeze({
    name: 'search_history',
    description: 'Search other completed sessions strictly within the current workspace.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: {type: 'string', maxLength: 512},
        limit: {type: 'integer', minimum: 1, maximum: 10},
        cursor: {type: 'string'},
      },
    }),
  }),
  Object.freeze({
    name: 'list_memory_writes',
    description: 'List real foreground write receipts and currently visible cards for task turns.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      properties: {
        ref: {type: 'string'},
        cursor: {type: 'string'},
      },
    }),
  }),
]);

const ALLOWED_TOOL_NAMES = new Set(TOOL_SCHEMAS.map(schema => schema.name));

function domainForCard(card) {
  return card?.shareScope === 'shareable' ? 'team' : 'personal';
}

function turnKey(sessionId, turnRange) {
  return `${sessionId}\0${turnRange.turn}\0${turnRange.startSeq}\0${turnRange.throughSeq}`;
}

function validateRefString(value) {
  check(typeof value === 'string' && value.length > 0 && value.length <= 128, 'invalid_ref');
  return value;
}

function validateOptionalCursor(value) {
  if (value === undefined) return undefined;
  check(typeof value === 'string' && value.length > 0 && value.length <= MAX_CURSOR_INPUT_LEN, 'invalid_cursor');
  return value;
}

function validateWindow(value) {
  if (value === undefined) return DEFAULT_CONTEXT_WINDOW;
  check(Number.isInteger(value) && value >= 0 && value <= MAX_CONTEXT_WINDOW, 'invalid_limit');
  return value;
}

function sliceUtf16Safe(text, start, maxLen) {
  if (start >= text.length) return {chunk: '', nextOffset: text.length};
  let end = Math.min(text.length, start + maxLen);
  if (
    end < text.length &&
    end > start &&
    /[\uD800-\uDBFF]/u.test(text[end - 1]) &&
    /[\uDC00-\uDFFF]/u.test(text[end])
  ) {
    end--;
  }
  if (end <= start) end = Math.min(text.length, start + 2);
  return {chunk: text.slice(start, end), nextOffset: end};
}

function extractCandidateCardIds(rawText) {
  if (typeof rawText !== 'string' || rawText.length === 0) return [];
  const marker = '\nresult: ';
  const markerIdx = rawText.indexOf(marker);
  const body = markerIdx >= 0 ? rawText.slice(markerIdx + marker.length) : rawText;
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  const found = [];
  const seen = new Set();

  function add(val) {
    if (typeof val !== 'string' || !OPAQUE_CARD_ID_RE.test(val) || seen.has(val)) return;
    if (found.length >= MAX_EXTRACTED_CARD_IDS) return;
    seen.add(val);
    found.push(val);
  }

  function walk(node, depth) {
    if (depth > MAX_JSON_WALK_DEPTH || found.length >= MAX_EXTRACTED_CARD_IDS || node === null || typeof node !== 'object') {
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === 'cardId' || k === 'card_id') {
        add(v);
      } else if (k === 'cardIds' && Array.isArray(v)) {
        for (const item of v) add(item);
      } else if (v !== null && typeof v === 'object') {
        walk(v, depth + 1);
      }
    }
  }

  walk(parsed, 0);
  return found;
}

/**
 * Create a task-scoped, read-only investigator exposing the 10 whitelisted Review Agent tools.
 * Every issued ref (M<n>, S<n>, H<n>, SRC<n>, U/T/A*) is strictly bound to this task.
 */
export function createInvestigator(ctx, ports, g, task, input = {}) {
  check(ports && typeof ports.recall === 'function' && typeof ports.checkVisible === 'function', 'invalid_shape');
  check(typeof ports.listTurnWrites === 'function' && ports.history, 'invalid_shape');
  check(g && typeof g.assert === 'function' && typeof g.bind === 'function', 'forbidden');
  check(object(task) && object(task.selection) && Array.isArray(task.selection.turns), 'invalid_shape');

  const taskId = typeof task.taskId === 'string' && task.taskId.length > 0 ? task.taskId : 'task';
  const currentSessionId = task.selection.sessionId ?? g.sessionId;
  const codec = createCursorCodec({taskId, workspaceId: g.workspaceId, sessionId: currentSessionId});

  const usedCardMap = new Map();
  const cardByRef = new Map();
  const cardRefByTuple = new Map();
  let nextCardSeq = 1;

  const sourceByRef = new Map();
  const sourceRefByKey = new Map();
  let nextSourceSeq = 1;

  const turnByRef = new Map();
  const turnRefByKey = new Map();
  let nextSessionTurnSeq = 1;
  let nextHistoryTurnSeq = 1;

  const eventByRef = new Map();
  const taskTurnKeys = new Set(task.selection.turns.map(t => turnKey(currentSessionId, t)));

  function originalAllowed() {
    return ports.getConfig?.()?.originalTool === true;
  }

  function historyAllowed() {
    return ports.getConfig?.()?.historyEnabled !== false;
  }

  function currentOpenTurnStartSeq() {
    const session = ctx?.sessions?.get?.(currentSessionId);
    const seq = session ? ctx?.agents?.turnBoundaryOf?.(session)?.openTurnStartSeq : undefined;
    return Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
  }

  function recordUsedCard(domain, cardId) {
    if ((domain !== 'personal' && domain !== 'team') || typeof cardId !== 'string' || !cardId) return;
    const key = `${domain}\0${cardId}`;
    if (!usedCardMap.has(key)) {
      usedCardMap.set(key, {domain, cardId});
    }
  }

  function seedCardRef(entry) {
    if (!entry?.ref || !entry?.cardId || (entry.domain !== 'personal' && entry.domain !== 'team')) return;
    const match = /^M(\d+)$/u.exec(entry.ref);
    if (match) {
      nextCardSeq = Math.max(nextCardSeq, Number(match[1]) + 1);
    }
    const normalized = {
      ref: entry.ref,
      domain: entry.domain,
      cardId: entry.cardId,
      revision: entry.revision,
    };
    cardByRef.set(entry.ref, normalized);
    cardRefByTuple.set(`${entry.domain}\0${entry.cardId}\0${entry.revision}`, entry.ref);
    recordUsedCard(entry.domain, entry.cardId);
  }

  function registerCard(domain, cardId, revision) {
    const tupleKey = `${domain}\0${cardId}\0${revision}`;
    const existing = cardRefByTuple.get(tupleKey);
    if (existing) {
      recordUsedCard(domain, cardId);
      return existing;
    }
    const ref = `M${nextCardSeq++}`;
    g.bind(ref, {type: 'card', domain, cardId, revision});
    const entry = {ref, domain, cardId, revision};
    cardByRef.set(ref, entry);
    cardRefByTuple.set(tupleKey, ref);
    recordUsedCard(domain, cardId);
    return ref;
  }

  function registerSourceHandle({domain, cardId, revision, sourceRef, evidenceId}) {
    if (!originalAllowed() || typeof sourceRef !== 'string' || sourceRef.length === 0) {
      return null;
    }
    const key = `${domain}\0${cardId}\0${revision}\0${sourceRef}`;
    const existing = sourceRefByKey.get(key);
    if (existing) return existing;
    const handle = `SRC${nextSourceSeq++}`;
    sourceRefByKey.set(key, handle);
    sourceByRef.set(handle, {handle, domain, cardId, revision, sourceRef, evidenceId: evidenceId ?? null});
    return handle;
  }

  function registerTurnRef(sessionId, turnRange, isHistory = sessionId !== currentSessionId) {
    const key = turnKey(sessionId, turnRange);
    const existing = turnRefByKey.get(key);
    if (existing) return existing;
    const ref = isHistory ? `H${nextHistoryTurnSeq++}` : `S${nextSessionTurnSeq++}`;
    const record = {
      ref,
      sessionId,
      turn: turnRange.turn,
      startSeq: turnRange.startSeq,
      throughSeq: turnRange.throughSeq,
      isHistory,
    };
    turnRefByKey.set(key, ref);
    turnByRef.set(ref, record);
    return ref;
  }

  function registerEventRef(sessionId, turnRange, ev) {
    if (!ev?.ref || !ev?.role) return;
    eventByRef.set(ev.ref, {
      ref: ev.ref,
      sessionId,
      turn: turnRange.turn,
      startSeq: turnRange.startSeq,
      throughSeq: turnRange.throughSeq,
      role: ev.role,
      toolName: ev.role === 'tool' ? (ev.toolName ?? 'tool') : null,
      ...(typeof ev.ok === 'boolean' ? {ok: ev.ok} : {}),
      omitted: ev.omitted === true,
    });
  }

  function mapCardEvidence(card, domain) {
    const allowSource = originalAllowed();
    const evidence = (card.evidence ?? []).map(ev => {
      if (allowSource && typeof ev.ref === 'string' && ev.ref.length > 0) {
        const handle = registerSourceHandle({
          domain,
          cardId: card.cardId,
          revision: card.revision,
          sourceRef: ev.ref,
          evidenceId: ev.evidenceId,
        });
        return {...ev, ref: handle, sourceRef: handle};
      }
      return {...ev, ref: null, sourceRef: null};
    });
    return evidence;
  }

  function projectCardForOutput(card) {
    const domain = domainForCard(card);
    const cardRef = registerCard(domain, card.cardId, card.revision);
    const evidence = mapCardEvidence(card, domain);
    return {...card, cardRef, domain, evidence};
  }

  // Seed refs issued by Task A1 ReviewInput (do not re-call g.bind on pre-seeded cards).
  for (const cardRef of input?.cardRefs ?? []) {
    seedCardRef(cardRef);
  }
  const seededTurnRanges = [
    ...(input?.turns ?? []),
    ...task.selection.turns,
    ...(input?.background ?? []),
  ];
  for (const turnEntry of seededTurnRanges) {
    if (
      !Number.isSafeInteger(turnEntry?.turn) ||
      !Number.isSafeInteger(turnEntry?.startSeq) ||
      !Number.isSafeInteger(turnEntry?.throughSeq)
    ) {
      continue;
    }
    const range = {turn: turnEntry.turn, startSeq: turnEntry.startSeq, throughSeq: turnEntry.throughSeq};
    registerTurnRef(currentSessionId, range, false);
    for (const ev of turnEntry.events ?? []) {
      registerEventRef(currentSessionId, range, ev);
    }
  }
  for (const toolEntry of input?.tools ?? []) {
    if (!toolEntry?.ref || eventByRef.has(toolEntry.ref)) continue;
    const matchTurn = seededTurnRanges.find(t => t.turn === toolEntry.turn);
    if (!matchTurn) continue;
    eventByRef.set(toolEntry.ref, {
      ref: toolEntry.ref,
      sessionId: currentSessionId,
      turn: matchTurn.turn,
      startSeq: matchTurn.startSeq,
      throughSeq: matchTurn.throughSeq,
      role: 'tool',
      toolName: toolEntry.toolName ?? 'tool',
      ...(typeof toolEntry.ok === 'boolean' ? {ok: toolEntry.ok} : {}),
      omitted: toolEntry.omitted === true,
    });
  }

  async function resolveVisibleWrites(targetTurns, activeSignal) {
    const checkedRemoteIds = new Set();
    const resolvedRemoteCards = new Map();
    const omittedRemoteIds = new Set();
    const omissions = [];
    let writes = [];

    while (true) {
      assertLive(g, activeSignal, 'read');
      const rawWrites = await ports.listTurnWrites(g, targetTurns);
      assertLive(g, activeSignal, 'read');
      writes = Array.isArray(rawWrites) ? rawWrites : [];

      const presentLocalIds = new Set();
      for (const attempt of writes) {
        for (const card of attempt.cards ?? []) {
          if (card?.cardId) presentLocalIds.add(card.cardId);
        }
      }

      let needsReproject = false;
      for (const attempt of writes) {
        for (const item of attempt.items ?? []) {
          if (
            !item?.cardId ||
            presentLocalIds.has(item.cardId) ||
            resolvedRemoteCards.has(item.cardId) ||
            checkedRemoteIds.has(item.cardId)
          ) {
            continue;
          }
          checkedRemoteIds.add(item.cardId);
          if (item.shareScope !== 'shareable') continue;
          try {
            assertLive(g, activeSignal, 'read');
            const page = await ports.recall(g, {
              op: 'detail',
              domain: 'team',
              cardId: item.cardId,
              view: 'full',
            });
            assertLive(g, activeSignal, 'read');
            const remoteCard = page?.items?.[0];
            if (remoteCard && remoteCard.cardId === item.cardId) {
              resolvedRemoteCards.set(item.cardId, remoteCard);
            } else {
              omittedRemoteIds.add(item.cardId);
              needsReproject = true;
              omissions.push({kind: 'omitted_write_card', reason: 'unavailable_or_blocked'});
            }
          } catch (error) {
            if (error?.code === 'blocked') {
              omittedRemoteIds.add(item.cardId);
              needsReproject = true;
              omissions.push({kind: 'omitted_write_card', reason: 'unavailable_or_blocked'});
              continue;
            }
            if (activeSignal?.aborted || g.signal?.aborted || FATAL_PORT_CODES.has(error?.code)) throw error;
            omissions.push({
              kind: 'unverified_remote_write',
              unverified: true,
              reason: 'remote_card_unavailable',
              code: error?.code ?? 'remote_unavailable',
            });
          }
        }
      }
      if (!needsReproject) break;
    }

    const projectedAttempts = writes.map(attempt => {
      const cards = [];
      const seenCardIds = new Set();
      for (const card of attempt.cards ?? []) {
        if (!card?.cardId || omittedRemoteIds.has(card.cardId) || seenCardIds.has(card.cardId)) continue;
        seenCardIds.add(card.cardId);
        cards.push(projectCardForOutput(card));
      }
      const items = (attempt.items ?? []).filter(item => !omittedRemoteIds.has(item?.cardId));
      for (const item of items) {
        const remoteCard = item?.cardId ? resolvedRemoteCards.get(item.cardId) : undefined;
        if (remoteCard && !seenCardIds.has(remoteCard.cardId)) {
          seenCardIds.add(remoteCard.cardId);
          cards.push(projectCardForOutput(remoteCard));
        }
      }
      return {
        key: attempt.key,
        action: attempt.action,
        state: attempt.state,
        ...(attempt.code !== undefined ? {code: attempt.code} : {}),
        items,
        cards,
      };
    });

    const visibleCards = [];
    const seenIds = new Set();
    for (const attempt of projectedAttempts) {
      for (const card of attempt.cards) {
        if (!seenIds.has(card.cardId)) {
          seenIds.add(card.cardId);
          visibleCards.push(card);
        }
      }
    }

    return {attempts: projectedAttempts, visibleCards, omissions};
  }

  async function reprojectMemoryToolResult(entry, rawEvent, activeSignal) {
    const projectedCards = [];
    const seenCardIds = new Set();
    let sawUnavailable = false;

    if (entry.sessionId === currentSessionId && taskTurnKeys.has(turnKey(currentSessionId, entry))) {
      const {visibleCards, omissions} = await resolveVisibleWrites(
        [{turn: entry.turn, startSeq: entry.startSeq, throughSeq: entry.throughSeq}],
        activeSignal,
      );
      for (const card of visibleCards) {
        if (!seenCardIds.has(card.cardId)) {
          seenCardIds.add(card.cardId);
          projectedCards.push(card);
        }
      }
      if (omissions.length > 0) sawUnavailable = true;
    }

    const candidateIds = extractCandidateCardIds(rawEvent.text);
    for (const cardId of candidateIds) {
      if (seenCardIds.has(cardId)) continue;
      let page = null;
      try {
        assertLive(g, activeSignal, 'read');
        page = await ports.recall(g, {op: 'detail', domain: 'both', cardId, view: 'full'});
        assertLive(g, activeSignal, 'read');
      } catch (error) {
        if (activeSignal?.aborted || g.signal?.aborted || FATAL_PORT_CODES.has(error?.code)) throw error;
        if (error?.code === 'blocked' || error?.code === 'invalid_ref' || error?.code === 'invalid_id') {
          sawUnavailable = true;
          continue;
        }
        if (NON_FATAL_TEAM_CODES.has(error?.code)) {
          try {
            assertLive(g, activeSignal, 'read');
            page = await ports.recall(g, {op: 'detail', domain: 'personal', cardId, view: 'full'});
            assertLive(g, activeSignal, 'read');
          } catch (fallbackError) {
            if (activeSignal?.aborted || g.signal?.aborted || FATAL_PORT_CODES.has(fallbackError?.code)) throw fallbackError;
            sawUnavailable = true;
            continue;
          }
        } else {
          throw error;
        }
      }
      const card = page?.items?.[0];
      if (!card || card.cardId !== cardId) {
        sawUnavailable = true;
        continue;
      }
      seenCardIds.add(card.cardId);
      projectedCards.push(projectCardForOutput(card));
    }

    if (projectedCards.length > 0) {
      return {
        items: [{
          ref: entry.ref,
          toolName: rawEvent.toolName,
          ...(typeof rawEvent.ok === 'boolean' ? {ok: rawEvent.ok} : {}),
          reprojected: true,
          omitted: sawUnavailable,
          text: MEMORY_TOOL_PLACEHOLDER,
          cards: projectedCards,
        }],
        nextCursor: null,
        incomplete: false,
      };
    }

    return {
      items: [{
        ref: entry.ref,
        toolName: rawEvent.toolName,
        ...(typeof rawEvent.ok === 'boolean' ? {ok: rawEvent.ok} : {}),
        reprojected: true,
        omitted: true,
        unverified: true,
        reason: sawUnavailable ? 'unavailable_or_blocked' : 'unverifiable_memory_tool_output',
        text: MEMORY_TOOL_PLACEHOLDER,
      }],
      nextCursor: null,
      incomplete: false,
    };
  }

  async function runSearchMemory(args, activeSignal) {
    exact(args, ['query', 'domain', 'limit', 'cursor']);
    check(typeof args.query === 'string' && args.query.length <= 512, 'invalid_query');
    const domain = args.domain ?? 'both';
    check(domain === 'personal' || domain === 'team' || domain === 'both', 'domain_mismatch');
    const limit = args.limit ?? DEFAULT_MEMORY_LIMIT;
    check(Number.isInteger(limit) && limit >= 1 && limit <= MAX_MEMORY_LIMIT, 'invalid_limit');
    const cursor = validateOptionalCursor(args.cursor);

    assertLive(g, activeSignal, 'read');
    const page = await ports.recall(g, {
      op: 'search',
      domain,
      query: args.query,
      limit,
      ...(cursor !== undefined ? {cursor} : {}),
      view: 'full',
    });
    assertLive(g, activeSignal, 'read');
    const items = (page?.items ?? []).map(card => projectCardForOutput(card));
    return {
      items,
      nextCursor: page?.nextCursor ?? null,
      incomplete: Boolean(page?.incomplete),
    };
  }

  async function runCardDetail(op, args, activeSignal) {
    exact(args, ['ref', 'cursor']);
    const ref = validateRefString(args.ref);
    const cursor = validateOptionalCursor(args.cursor);
    const bound = cardByRef.get(ref);
    check(bound, 'invalid_ref');

    assertLive(g, activeSignal, 'read');
    const page = await ports.recall(g, {
      op,
      domain: bound.domain,
      cardId: bound.cardId,
      ...(cursor !== undefined ? {cursor} : {}),
      view: 'full',
    });
    assertLive(g, activeSignal, 'read');

    const rawItems = Array.isArray(page?.items) ? page.items : [];
    if (rawItems.length === 0) {
      await ports.checkVisible(g, [{domain: bound.domain, cardId: bound.cardId}]);
      assertLive(g, activeSignal, 'read');
      throw new MemoryError('not_found');
    }
    const items = rawItems.map(card => projectCardForOutput(card));
    return {
      items,
      nextCursor: page?.nextCursor ?? null,
      incomplete: Boolean(page?.incomplete),
    };
  }

  async function runReadSource(args, activeSignal) {
    exact(args, ['ref', 'cursor']);
    assertLive(g, activeSignal, 'source');
    check(originalAllowed(), 'original_unavailable');

    const ref = validateRefString(args.ref);
    const cursor = validateOptionalCursor(args.cursor);
    const src = sourceByRef.get(ref);
    check(src, 'invalid_ref');

    const page = await ports.recall(g, {
      op: 'source',
      domain: src.domain,
      cardId: src.cardId,
      revision: src.revision,
      sourceRef: src.sourceRef,
      ...(cursor !== undefined ? {cursor} : {}),
    });
    assertLive(g, activeSignal, 'source');
    check(originalAllowed(), 'original_unavailable');
    recordUsedCard(src.domain, src.cardId);

    return {
      items: Array.isArray(page?.items) ? page.items : [],
      nextCursor: page?.nextCursor ?? null,
      incomplete: Boolean(page?.incomplete),
      ...(page?.output !== undefined ? {output: page.output} : {}),
    };
  }

  async function runReadTurn(args, activeSignal) {
    exact(args, ['ref', 'cursor']);
    const ref = validateRefString(args.ref);
    const cursor = validateOptionalCursor(args.cursor);
    const assistant = eventByRef.get(ref);
    if (assistant) check(assistant.role === 'assistant' && taskTurnKeys.has(turnKey(assistant.sessionId, assistant)), 'invalid_ref');
    const entry = assistant ?? turnByRef.get(ref);
    check(entry, 'invalid_ref');
    if (entry.sessionId !== currentSessionId) {
      check(historyAllowed(), 'forbidden');
    }

    assertLive(g, activeSignal, 'read');
    const page = await ports.history.readEvents(
      g,
      {
        sessionId: entry.sessionId,
        turn: entry.turn,
        startSeq: entry.startSeq,
        throughSeq: entry.throughSeq,
      },
      {
        limit: READ_TURN_PAGE_LIMIT,
        ...(assistant ? {assistantRef: ref} : {oneAssistant: true}),
        ...(cursor !== undefined ? {cursor} : {}),
      },
    );
    assertLive(g, activeSignal, 'read');
    if (entry.sessionId !== currentSessionId) {
      check(historyAllowed(), 'forbidden');
    }
    check(object(page) && Array.isArray(page.items), 'invalid_response');

    const projected = page.items.map(raw => {
      const ev = projectEvent(raw);
      registerEventRef(entry.sessionId, entry, ev);
      return ev;
    });
    return {
      items: projected,
      nextCursor: page.nextCursor ?? null,
      incomplete: Boolean(page.incomplete),
    };
  }

  async function runReadContext(args, activeSignal) {
    exact(args, ['ref', 'before', 'after', 'cursor']);
    const ref = validateRefString(args.ref);
    const before = validateWindow(args.before);
    const after = validateWindow(args.after);
    const cursor = validateOptionalCursor(args.cursor);
    const entry = turnByRef.get(ref);
    check(entry, 'invalid_ref');
    if (entry.sessionId !== currentSessionId) {
      check(historyAllowed(), 'forbidden');
    }

    const binding = {op: 'read_context', ref, before, after};
    let turnOffset = 0;
    if (cursor !== undefined) {
      const parsed = codec.verify(cursor, binding);
      check(Number.isSafeInteger(parsed.turnOffset) && parsed.turnOffset >= 0, 'invalid_cursor');
      turnOffset = parsed.turnOffset;
    }

    const openSeq = entry.sessionId === currentSessionId ? currentOpenTurnStartSeq() : null;
    const {turns: completed} = await listCompletedTurns(ports, g, entry.sessionId, activeSignal, openSeq);

    const anchorIdx = completed.findIndex(
      t => t.turn === entry.turn && t.startSeq === entry.startSeq && t.throughSeq === entry.throughSeq,
    );
    let selected;
    if (anchorIdx >= 0) {
      selected = completed.slice(Math.max(0, anchorIdx - before), Math.min(completed.length, anchorIdx + after + 1));
    } else {
      const prior = before > 0 ? completed.filter(t => t.throughSeq < entry.startSeq).slice(-before) : [];
      const following = completed.filter(t => t.startSeq > entry.throughSeq).slice(0, after);
      selected = [
        ...prior,
        {turn: entry.turn, startSeq: entry.startSeq, throughSeq: entry.throughSeq},
        ...following,
      ];
    }

    const items = [];
    let chars = 0;
    let index = turnOffset;
    const isHistory = entry.sessionId !== currentSessionId;
    while (index < selected.length) {
      const turnRange = selected[index];
      const {projectedEvents} = await readAllTurnEvents(ports, g, entry.sessionId, turnRange, activeSignal, {finalStepOnly: true});
      const slice = {
        ref: registerTurnRef(entry.sessionId, turnRange, isHistory),
        turn: turnRange.turn,
        startSeq: turnRange.startSeq,
        throughSeq: turnRange.throughSeq,
        events: projectedEvents,
      };
      const sliceSize = JSON.stringify(slice).length;
      if (items.length > 0 && chars + sliceSize > MAX_PAGE_BUDGET_CHARS) {
        break;
      }
      for (const ev of projectedEvents) {
        registerEventRef(entry.sessionId, turnRange, ev);
      }
      items.push(slice);
      chars += sliceSize;
      index++;
    }

    if (index < selected.length) {
      const nextCursor = codec.sign({
        v: 1,
        taskId,
        workspaceId: g.workspaceId,
        sessionId: currentSessionId,
        ...binding,
        turnOffset: index,
      });
      return {items, nextCursor, incomplete: true};
    }
    return {items, nextCursor: null, incomplete: false};
  }

  async function runReadToolResult(args, activeSignal) {
    exact(args, ['ref', 'cursor']);
    const ref = validateRefString(args.ref);
    const cursor = validateOptionalCursor(args.cursor);
    const entry = eventByRef.get(ref);
    check(entry && entry.role === 'tool', 'invalid_ref');
    if (entry.sessionId !== currentSessionId) {
      check(historyAllowed(), 'forbidden');
    }

    const {rawEvents} = await readAllTurnEvents(
      ports,
      g,
      entry.sessionId,
      {turn: entry.turn, startSeq: entry.startSeq, throughSeq: entry.throughSeq},
      activeSignal,
    );
    const rawEvent = rawEvents.find(ev => ev.ref === ref && ev.role === 'tool');
    check(rawEvent, 'not_found');

    if (isMemoryToolName(rawEvent.toolName)) {
      return reprojectMemoryToolResult(entry, rawEvent, activeSignal);
    }

    const binding = {op: 'read_tool_result', ref};
    let offset = 0;
    if (cursor !== undefined) {
      const parsed = codec.verify(cursor, binding);
      check(Number.isSafeInteger(parsed.offset) && parsed.offset >= 0, 'invalid_cursor');
      offset = parsed.offset;
    }

    const projected = projectEvent(rawEvent);
    if (projected.omitted === true && projected.text === '[omitted]') {
      return {
        items: [{
          ref: projected.ref,
          toolName: projected.toolName,
          ...(typeof projected.ok === 'boolean' ? {ok: projected.ok} : {}),
          text: '[omitted]',
          omitted: true,
          offset: 0,
          totalChars: 0,
        }],
        nextCursor: null,
        incomplete: false,
      };
    }

    const fullText = projected.text;
    check(offset <= fullText.length, 'invalid_cursor');
    const {chunk, nextOffset} = sliceUtf16Safe(fullText, offset, MAX_TOOL_RESULT_PAGE_CHARS);
    const hasMore = nextOffset < fullText.length;
    const nextCursor = hasMore
      ? codec.sign({
          v: 1,
          taskId,
          workspaceId: g.workspaceId,
          sessionId: currentSessionId,
          ...binding,
          offset: nextOffset,
        })
      : null;

    return {
      items: [{
        ref: projected.ref,
        toolName: projected.toolName,
        ...(typeof projected.ok === 'boolean' ? {ok: projected.ok} : {}),
        text: chunk,
        offset,
        totalChars: fullText.length,
        ...(projected.omitted === true ? {omitted: true} : {}),
      }],
      nextCursor,
      incomplete: hasMore,
    };
  }

  async function runListMemoryWrites(args, activeSignal) {
    exact(args, ['ref', 'cursor']);
    const cursor = validateOptionalCursor(args.cursor);
    let targetRef = null;
    let targetTurns;

    if (args.ref !== undefined) {
      targetRef = validateRefString(args.ref);
      const entry = turnByRef.get(targetRef);
      check(entry, 'invalid_ref');
      if (entry.sessionId !== currentSessionId || !taskTurnKeys.has(turnKey(currentSessionId, entry))) {
        throw new MemoryError('forbidden');
      }
      targetTurns = [{turn: entry.turn, startSeq: entry.startSeq, throughSeq: entry.throughSeq}];
    } else {
      targetTurns = task.selection.turns.map(t => ({turn: t.turn, startSeq: t.startSeq, throughSeq: t.throughSeq}));
    }

    const binding = {op: 'list_memory_writes', targetRef};
    let offset = 0;
    if (cursor !== undefined) {
      const parsed = codec.verify(cursor, binding);
      check(Number.isSafeInteger(parsed.offset) && parsed.offset >= 0, 'invalid_cursor');
      offset = parsed.offset;
    }

    const {attempts, omissions} = await resolveVisibleWrites(targetTurns, activeSignal);
    const items = [];
    let index = offset;
    let chars = 0;
    while (index < attempts.length && items.length < MAX_WRITES_PAGE_ITEMS) {
      const row = attempts[index];
      const size = JSON.stringify(row).length;
      if (items.length > 0 && chars + size > MAX_PAGE_BUDGET_CHARS) {
        break;
      }
      items.push(row);
      chars += size;
      index++;
    }

    const hasMore = index < attempts.length;
    const nextCursor = hasMore
      ? codec.sign({
          v: 1,
          taskId,
          workspaceId: g.workspaceId,
          sessionId: currentSessionId,
          ...binding,
          offset: index,
        })
      : null;

    return {
      items,
      nextCursor,
      incomplete: hasMore || omissions.length > 0,
    };
  }

  async function run(name, args = {}, signal) {
    const activeSignal = combineSignals(g.signal, signal);
    if (activeSignal?.aborted) throw new MemoryError('request_aborted');
    check(typeof name === 'string' && ALLOWED_TOOL_NAMES.has(name), 'invalid_operation');
    check(object(args), 'invalid_shape');

    if (name === 'read_source') {
      assertLive(g, activeSignal, 'source');
      check(originalAllowed(), 'original_unavailable');
      return runReadSource(args, activeSignal);
    }

    assertLive(g, activeSignal, 'read');
    if (name === 'search_history') {
      check(historyAllowed(), 'forbidden');
      exact(args, ['query', 'limit', 'cursor']);
      return searchHistorySessions({
        ports,
        g,
        taskId,
        currentSessionId,
        query: args.query,
        limit: args.limit,
        cursor: args.cursor,
        signal: activeSignal,
        codec,
        registerTurnRef,
        registerEventRef,
      });
    }

    switch (name) {
      case 'search_memory':
        return runSearchMemory(args, activeSignal);
      case 'read_memory':
        return runCardDetail('detail', args, activeSignal);
      case 'read_evidence':
        return runCardDetail('evidence', args, activeSignal);
      case 'read_turn':
        return runReadTurn(args, activeSignal);
      case 'read_context':
        return runReadContext(args, activeSignal);
      case 'search_session':
        exact(args, ['query', 'limit', 'cursor']);
        return searchSessionTurns({
          ports,
          g,
          taskId,
          sessionId: currentSessionId,
          query: args.query,
          limit: args.limit,
          cursor: args.cursor,
          signal: activeSignal,
          codec,
          openTurnStartSeq: currentOpenTurnStartSeq(),
          registerTurnRef,
          registerEventRef,
        });
      case 'read_tool_result':
        return runReadToolResult(args, activeSignal);
      case 'list_memory_writes':
        return runListMemoryWrites(args, activeSignal);
      default:
        throw new MemoryError('invalid_operation');
    }
  }

  function usedCards() {
    return [...usedCardMap.values()].map(({domain, cardId}) => ({domain, cardId}));
  }

  const investigator = {
    get schemas() {
      const allowHistory = historyAllowed();
      const allowSource = originalAllowed();
      return Object.freeze(
        TOOL_SCHEMAS.filter(schema => {
          if (schema.name === 'search_history' && !allowHistory) return false;
          if (schema.name === 'read_source' && !allowSource) return false;
          return true;
        }),
      );
    },
    run,
    usedCards,
  };

  return investigator;
}

export {clipText};
