import {check, MemoryError, object} from '../domain.mjs';
import {estimateContextTokens} from '../extraction-context.mjs';
import {REVIEW_DEFAULTS} from '../review/config.mjs';
import {readTrajectory} from './trajectory.mjs';

const MEMORY_TOOL_PREFIX = /^(?:memory_portal_|mnemon_)/u;
const MEMORY_TOOL_PLACEHOLDER = '[memory tool output omitted; re-project via listTurnWrites/recall]';
const RECALL_QUERY_MAX_CHARS = 512;
const DEFAULT_CANDIDATE_LIMIT = 8;
const MAX_PREVIEW_PAGES = 256;

const NON_FATAL_TEAM_RECALL_CODES = new Set([
  'unbound_team',
  'remote_unavailable',
  'transport_unknown',
  'team_credentials_unavailable',
  'semantic_unavailable',
  'unauthorized',
  'forbidden',
]);

const NON_FATAL_PERSONAL_RECALL_CODES = new Set([
  'semantic_unavailable',
]);

const FATAL_PORT_CODES = new Set([
  'request_aborted',
  'scope_changed',
  'disabled',
  'workspace_excluded',
  'blocked',
]);

/** Return true for legacy or active memory portal tool names whose raw text must never bypass visibility. */
export function isMemoryToolName(name) {
  return typeof name === 'string' && MEMORY_TOOL_PREFIX.test(name);
}

function clipText(value, limit) {
  if (typeof value !== 'string' || value.length <= limit) return value;
  let end = Math.max(0, limit - 1);
  if (end > 0 && end < value.length && /[\uD800-\uDBFF]/u.test(value[end - 1]) && /[\uDC00-\uDFFF]/u.test(value[end])) {
    end--;
  }
  return value.slice(0, end) + '…';
}

function domainForCard(card) {
  return card?.shareScope === 'shareable' ? 'team' : 'personal';
}

// Shared by both preflight paths and the initial prompt. Never copy ev.text:
// even a short view may contain the full arguments and result.
export function toolIndexEntry({ref, toolName, ok, at, omitted}, turn) {
  const memory = isMemoryToolName(toolName);
  const status = ok === true ? 'succeeded' : ok === false ? 'failed' : 'status unknown';
  return {
    ref, turn, toolName, ...(typeof ok === 'boolean' ? {ok} : {}), at,
    summary: memory ? MEMORY_TOOL_PLACEHOLDER : status,
    ...(memory || omitted ? {omitted: true} : {}),
    ...(memory ? {reprojectRequired: true} : {}),
  };
}

export function isDialogueEvent(ev) {
  return ev.role === 'user' || ev.role === 'assistant';
}

function buildRecallQuery(turnEntries) {
  const userParts = [];
  for (const entry of turnEntries) {
    for (const ev of entry.events) {
      if (ev.role !== 'user' || ev.text === '[omitted]') continue;
      const trimmed = ev.text.trim();
      if (trimmed) userParts.push(trimmed);
    }
  }
  const parts = userParts.length > 0 ? userParts : [];
  if (parts.length === 0) {
    for (const entry of turnEntries) {
      for (const ev of entry.events) {
        if (ev.reprojectRequired || ev.text === '[omitted]') continue;
        const trimmed = ev.text.trim();
        if (trimmed) parts.push(trimmed);
      }
    }
  }
  const joined = parts.join(' ').replace(/\s+/gu, ' ').trim();
  if (!joined) return '';
  return joined.length > RECALL_QUERY_MAX_CHARS ? clipText(joined, RECALL_QUERY_MAX_CHARS) : joined;
}

function readLimits(ports, options) {
  const cfg = ports?.getConfig?.()?.review ?? {};
  return {
    maxChars: options?.maxContextChars ?? cfg.maxContextChars ?? REVIEW_DEFAULTS.maxContextChars,
    maxTokens: options?.dialogTokens ?? cfg.dialogTokens ?? REVIEW_DEFAULTS.dialogTokens,
    lookbackTurns: options?.lookbackTurns ?? cfg.lookbackTurns ?? REVIEW_DEFAULTS.lookbackTurns,
    candidateLimit: Math.min(10, Math.max(1, options?.candidateLimit ?? DEFAULT_CANDIDATE_LIMIT)),
  };
}

function measurePayload(payload) {
  const serialized = JSON.stringify(payload);
  return {
    chars: serialized.length,
    tokens: estimateContextTokens(serialized),
  };
}

async function readBackgroundTurns(ports, g, sessionId, firstStartSeq, lookbackTurns) {
  if (lookbackTurns <= 0 || firstStartSeq <= 0) return [];
  const history = ports.history;
  if (typeof history?.preview === 'function') {
    const candidates = [];
    const seenCursors = new Set();
    let cursor;
    for (let pageNo = 0; pageNo < MAX_PREVIEW_PAGES; pageNo++) {
      g.assert('read');
      const pageOpts = cursor === undefined
        ? {limit: 10, signal: g.signal}
        : {limit: 10, cursor, signal: g.signal};
      const page = await history.preview(g.workspaceId, sessionId, pageOpts);
      const list = Array.isArray(page?.turns) ? page.turns : [];
      let passedBoundary = false;
      for (const item of list) {
        if (!Number.isSafeInteger(item?.fromSeq) || !Number.isSafeInteger(item?.throughSeq)) continue;
        if (item.fromSeq >= firstStartSeq) {
          passedBoundary = true;
          break;
        }
        if (item.throughSeq < firstStartSeq) {
          candidates.push({turn: item.turn, startSeq: item.fromSeq, throughSeq: item.throughSeq});
        }
      }
      if (passedBoundary || !page?.nextCursor) break;
      check(typeof page.nextCursor === 'string' && !seenCursors.has(page.nextCursor), 'invalid_cursor');
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    const selected = candidates.slice(-lookbackTurns);
    const out = [];
    for (const prev of selected) {
      const events = await readTrajectory(ports, g, {...prev, sessionId}, {finalStepOnly: true});
      out.push({
        turn: prev.turn,
        startSeq: prev.startSeq,
        throughSeq: prev.throughSeq,
        events: events.filter(isDialogueEvent),
      });
    }
    return out;
  }

  const events = await readTrajectory(ports, g, {sessionId, startSeq: 0, throughSeq: firstStartSeq - 1}, {finalStepOnly: true});
  if (events.length === 0) return [];
  return [{
    turn: null,
    startSeq: 0,
    throughSeq: firstStartSeq - 1,
    events: events.filter(isDialogueEvent),
  }];
}

function collectAttemptCardRefs(attempt, refByCardId) {
  const refs = [];
  const seen = new Set();
  for (const id of [
    ...(attempt.cards ?? []).map(card => card?.cardId),
    ...(attempt.items ?? []).map(item => item?.cardId),
  ]) {
    const ref = id ? refByCardId.get(id)?.ref : undefined;
    if (ref && !seen.has(ref)) {
      seen.add(ref);
      refs.push(ref);
    }
  }
  return refs;
}

function stripOmittedCardRelations(card, omittedRemoteIds) {
  if (omittedRemoteIds.size === 0 || !Array.isArray(card.relations)) return card;
  const relations = card.relations.filter(
    rel => !omittedRemoteIds.has(rel?.fromId) && !omittedRemoteIds.has(rel?.toId),
  );
  return relations.length === card.relations.length ? card : {...card, relations};
}

async function collectWritesAndCards(ports, g, sortedTurns, omissions) {
  const checkedRemoteIds = new Set();
  const resolvedRemoteCards = new Map();
  const omittedRemoteIds = new Set();
  const remoteOmissions = [];
  let writes = [];

  while (true) {
    const rawWrites = await ports.listTurnWrites(g, sortedTurns);
    writes = Array.isArray(rawWrites) ? rawWrites : [];
    const presentLocalIds = new Set();
    for (const attempt of writes) {
      for (const card of attempt.cards ?? []) {
        if (card?.cardId) presentLocalIds.add(card.cardId);
      }
    }

    // Any non-blocked shareable receipt item without a local card row is a remote card;
    // fetch it via unified recall. If recall discovers a block or empty page, re-run
    // listTurnWrites so SQLite re-projection strips all newly-blocked cards, items, and links.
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
          const page = await ports.recall(g, {
            op: 'detail',
            domain: 'team',
            cardId: item.cardId,
            view: 'full',
          });
          const remoteCard = page?.items?.[0];
          if (remoteCard && remoteCard.cardId === item.cardId) {
            resolvedRemoteCards.set(item.cardId, remoteCard);
          } else {
            omittedRemoteIds.add(item.cardId);
            needsReproject = true;
            remoteOmissions.push({kind: 'omitted_write_card', reason: 'unavailable_or_blocked'});
          }
        } catch (error) {
          if (error?.code === 'blocked') {
            omittedRemoteIds.add(item.cardId);
            needsReproject = true;
            remoteOmissions.push({kind: 'omitted_write_card', reason: 'unavailable_or_blocked'});
            continue;
          }
          if (g.signal?.aborted || FATAL_PORT_CODES.has(error?.code)) throw error;
          remoteOmissions.push({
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

  omissions.push(...remoteOmissions);

  const visibleWrites = omittedRemoteIds.size === 0
    ? writes
    : writes.map(attempt => ({
      ...attempt,
      items: (attempt.items ?? []).filter(item => !omittedRemoteIds.has(item?.cardId)),
      cards: (attempt.cards ?? [])
        .filter(card => !omittedRemoteIds.has(card?.cardId))
        .map(card => stripOmittedCardRelations(card, omittedRemoteIds)),
    }));

  const writtenCards = [];
  const cardRefs = [];
  const refByCardId = new Map();

  function registerCard(card, domain, source) {
    if (!card?.cardId || omittedRemoteIds.has(card.cardId) || refByCardId.has(card.cardId)) {
      return refByCardId.get(card?.cardId);
    }
    const cleanCard = stripOmittedCardRelations(card, omittedRemoteIds);
    const ref = `M${cardRefs.length + 1}`;
    const entry = {ref, domain, cardId: cleanCard.cardId, revision: cleanCard.revision, source};
    cardRefs.push(entry);
    refByCardId.set(cleanCard.cardId, entry);
    writtenCards.push({...cleanCard, cardRef: ref, domain});
    return entry;
  }

  // Register visible local cards from the final re-projected writes first,
  // then remote cards resolved via recall that remain present in final writes.
  for (const attempt of visibleWrites) {
    for (const card of attempt.cards ?? []) {
      registerCard(card, domainForCard(card), 'write');
    }
  }
  for (const attempt of visibleWrites) {
    for (const item of attempt.items ?? []) {
      const remoteCard = item?.cardId ? resolvedRemoteCards.get(item.cardId) : undefined;
      if (remoteCard) registerCard(remoteCard, 'team', 'write');
    }
  }

  // Bind only after re-projection settles so M<n> refs never collide with dropped cards.
  for (const entry of cardRefs) {
    g.bind(entry.ref, {type: 'card', domain: entry.domain, cardId: entry.cardId, revision: entry.revision});
  }

  const attemptMeta = visibleWrites.map(attempt => ({
    key: attempt.key,
    action: attempt.action,
    state: attempt.state,
    ...(attempt.code !== undefined ? {code: attempt.code} : {}),
    items: attempt.items ?? [],
    cardRefs: collectAttemptCardRefs(attempt, refByCardId),
  }));

  return {writes: visibleWrites, writtenCards, cardRefs, refByCardId, attemptMeta};
}

async function recallCandidates(ports, g, query, limit, refByCardId, omissions) {
  if (!query) return [];
  let page;
  try {
    page = await ports.recall(g, {op: 'search', domain: 'both', query, limit, view: 'summary'});
  } catch (error) {
    if (g.signal?.aborted || FATAL_PORT_CODES.has(error?.code)) throw error;
    if (!NON_FATAL_TEAM_RECALL_CODES.has(error?.code)) throw error;
    omissions.push({kind: 'team_recall_unavailable', code: error.code});
    try {
      page = await ports.recall(g, {op: 'search', domain: 'personal', query, limit, view: 'summary'});
    } catch (fallbackError) {
      if (g.signal?.aborted || FATAL_PORT_CODES.has(fallbackError?.code)) throw fallbackError;
      if (!NON_FATAL_PERSONAL_RECALL_CODES.has(fallbackError?.code)) throw fallbackError;
      omissions.push({kind: 'recall_incomplete', code: fallbackError.code});
      return [];
    }
  }
  if (page?.incomplete === true) {
    omissions.push({kind: 'recall_incomplete'});
  }
  const seen = new Set(refByCardId.keys());
  const out = [];
  for (const item of page?.items ?? []) {
    if (!item?.cardId || seen.has(item.cardId)) continue;
    seen.add(item.cardId);
    out.push(item);
  }
  return out;
}

/**
 * Select whole turns from the front that fit within batch and token/character budgets.
 * Throws MemoryError('too_large') if the very first turn cannot fit on its own.
 */
export function fitTurnsToBudget(turns, options = {}) {
  check(Array.isArray(turns), 'invalid_shape');
  if (turns.length === 0) return {turns: [], remaining: []};
  const batchTurns = options.batchTurns ?? REVIEW_DEFAULTS.batchTurns;
  const maxChars = Math.max(0, (options.maxContextChars ?? REVIEW_DEFAULTS.maxContextChars) - (options.reservedChars ?? 0));
  const maxTokens = Math.max(0, (options.dialogTokens ?? REVIEW_DEFAULTS.dialogTokens) - (options.reservedTokens ?? 0));

  const selected = [];
  let chars = 2;
  let tokens = 2;
  for (const entry of turns) {
    if (selected.length >= batchTurns) break;
    const serialized = (Number.isSafeInteger(entry?.costChars) && entry.costChars >= 0 && Number.isSafeInteger(entry?.costTokens) && entry.costTokens >= 0)
      ? null
      : JSON.stringify(entry);
    const entryChars = serialized === null ? entry.costChars : serialized.length;
    const entryTokens = serialized === null ? entry.costTokens : estimateContextTokens(serialized);
    const sep = selected.length > 0 ? 1 : 0;
    if (chars + sep + entryChars > maxChars || tokens + entryTokens > maxTokens) {
      if (selected.length === 0) throw new MemoryError('too_large');
      break;
    }
    selected.push(entry);
    chars += sep + entryChars;
    tokens += entryTokens;
  }
  return {turns: selected, remaining: turns.slice(selected.length)};
}

/**
 * Assemble bounded structured input for a claimed Review Agent task.
 * Preserves original Attempt objects in `writes` while deduplicating full card
 * bodies in `writtenCards` and trimming candidates -> background -> omissions.
 */
export async function buildInput(ctx, ports, g, task, options = {}) {
  void ctx;
  check(ports && typeof ports.listTurnWrites === 'function' && typeof ports.recall === 'function', 'invalid_shape');
  check(g && typeof g.assert === 'function' && typeof g.bind === 'function', 'forbidden');
  check(object(task) && object(task.selection) && Array.isArray(task.selection.turns) && task.selection.turns.length > 0, 'invalid_shape');
  check(object(options), 'invalid_shape');

  const limits = readLimits(ports, options);
  const sessionId = task.selection.sessionId ?? g.sessionId;
  const sortedTurns = [...task.selection.turns].sort((a, b) => a.startSeq - b.startSeq || a.throughSeq - b.throughSeq);
  const omissions = [];

  const turns = [];
  const tools = [];
  for (const turnRef of sortedTurns) {
    const events = await readTrajectory(ports, g, {...turnRef, sessionId}, {finalStepOnly: true});
    for (const ev of events) {
      if (ev.role === 'tool') tools.push(toolIndexEntry(ev, turnRef.turn));
    }
    turns.push({
      turn: turnRef.turn,
      turnRef: `S${turns.length + 1}`,
      startSeq: turnRef.startSeq,
      throughSeq: turnRef.throughSeq,
      events: events.filter(isDialogueEvent),
    });
  }

  const backgroundTurns = await readBackgroundTurns(ports, g, sessionId, sortedTurns[0].startSeq, limits.lookbackTurns);
  const {writes, writtenCards, cardRefs, refByCardId, attemptMeta} = await collectWritesAndCards(ports, g, sortedTurns, omissions);
  const query = buildRecallQuery(turns);
  const rawCandidates = await recallCandidates(ports, g, query, limits.candidateLimit, refByCardId, omissions);

  const activeCandidates = [...rawCandidates];
  const activeBackground = [...backgroundTurns];
  let droppedCandidates = 0;
  const droppedBackgroundTurns = [];

  function buildOmissions() {
    const out = [...omissions];
    if (droppedCandidates > 0) {
      out.push({kind: 'candidates_trimmed', count: droppedCandidates});
    }
    if (droppedBackgroundTurns.length > 0) {
      out.push({kind: 'background_trimmed', count: droppedBackgroundTurns.length, turns: [...droppedBackgroundTurns]});
    }
    return out;
  }

  let finalCandidates;
  let finalCardRefs;
  let finalOmissions;

  while (true) {
    finalCandidates = activeCandidates.map((item, idx) => ({
      ...item,
      cardRef: `M${cardRefs.length + idx + 1}`,
      domain: domainForCard(item),
    }));
    finalCardRefs = [
      ...cardRefs,
      ...finalCandidates.map(item => ({
        ref: item.cardRef,
        domain: item.domain,
        cardId: item.cardId,
        revision: item.revision,
        source: 'candidate',
      })),
    ];
    finalOmissions = buildOmissions();

    const size = measurePayload({
      turns,
      background: activeBackground,
      tools,
      writtenCards,
      writes: attemptMeta,
      candidates: finalCandidates,
      omissions: finalOmissions,
      cardRefs: finalCardRefs,
    });
    if (size.chars <= limits.maxChars && size.tokens <= limits.maxTokens) break;

    if (activeCandidates.length > 0) {
      activeCandidates.pop();
      droppedCandidates += 1;
      continue;
    }
    if (activeBackground.length > 0) {
      const removed = activeBackground.shift();
      droppedBackgroundTurns.push(removed.turn);
      continue;
    }
    throw new MemoryError('too_large');
  }

  // Bind only surviving candidate cards with contiguous M<n> references.
  for (const item of finalCandidates) {
    g.bind(item.cardRef, {
      type: 'card',
      domain: item.domain,
      cardId: item.cardId,
      revision: item.revision,
    });
  }

  return {
    turns,
    background: activeBackground,
    tools,
    writes,
    attemptMeta,
    candidates: finalCandidates,
    omissions: finalOmissions,
    writtenCards,
    cardRefs: finalCardRefs,
  };
}
