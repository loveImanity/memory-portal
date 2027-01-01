import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {canonical, check, digest, exact, MemoryError, object} from '../domain.mjs';
import {readOriginTurn, signOriginToken} from '../origin.mjs';
import {mergeRetrieval, rankLexical} from '../retrieval.mjs';
import {opaqueId} from './receipts.mjs';
import {
  cardBodyMatches,
  normalizeTarget,
  recordRemoteBlocked,
} from './reconcile.mjs';

const PAGE_BUDGET_CHARS = 12000;
const SOURCE_BUDGET_CHARS = 8000;
const SOURCE_TURN_BUDGET_CHARS = 7800;
const MAX_CURSOR_LEN = 4096;
const MAX_REMOTE_DETAIL_PAGES = 200;
const MAX_REMOTE_SEARCH_PAGES = 30;
const STATUS_BATCH_SIZE = 100;
const CURSOR_VERSION = 4;
const CURSOR_FIELDS = ['v', 'workspaceId', 'op', 'domain', 'cardId', 'revision', 'queryDigest', 'view'];
const SOURCELESS_PITFALL_PENALTY = 3;

function isSourcelessPitfall(card) {
  return card?.kind === 'pitfall' && (card.firstSourceAt === null || card.firstSourceAt === undefined);
}

/**
 * Lightly demote pitfall cards without direct user source timestamps (`firstSourceAt == null`)
 * and cap how many can rank ahead of regular cards so meta/system pitfall cards cannot crowd out
 * user facts and preferences in Top-N recall, while still filling remaining slots when regular
 * matches are sparse.
 */
export function prioritizeRecallCandidates(items, limit, cardOf = item => item) {
  if (!Array.isArray(items) || items.length <= 1) return items ?? [];
  const regular = [];
  const sourcelessPitfalls = [];
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    if (isSourcelessPitfall(cardOf(item))) {
      sourcelessPitfalls.push({item, score: idx + SOURCELESS_PITFALL_PENALTY});
    } else {
      regular.push({item, score: idx});
    }
  }
  if (sourcelessPitfalls.length === 0 || regular.length === 0) {
    return items;
  }
  const maxLeadingPitfalls = Math.max(1, Math.floor(limit / 4));
  const prioritized = [];
  const deferredPitfalls = [];
  let r = 0;
  let p = 0;
  let leadingPitfalls = 0;
  while (r < regular.length || p < sourcelessPitfalls.length) {
    if (p >= sourcelessPitfalls.length) {
      prioritized.push(regular[r++].item);
    } else if (r >= regular.length) {
      deferredPitfalls.push(sourcelessPitfalls[p++].item);
    } else if (leadingPitfalls < maxLeadingPitfalls && sourcelessPitfalls[p].score < regular[r].score) {
      prioritized.push(sourcelessPitfalls[p++].item);
      leadingPitfalls++;
    } else {
      prioritized.push(regular[r++].item);
    }
  }
  return [...prioritized, ...deferredPitfalls];
}

function isUnverifiedSyncState(card) {
  return card?.syncState === 'unverified' || card?.syncState === 'conflict';
}

function clipText(value, limit) {
  if (typeof value !== 'string' || value.length <= limit) return value;
  let end = Math.max(0, limit - 1);
  if (end > 0 && end < value.length && /[\uD800-\uDBFF]/u.test(value[end - 1]) && /[\uDC00-\uDFFF]/u.test(value[end])) {
    end--;
  }
  return value.slice(0, end) + '…';
}

function deriveKey(ledger, label) {
  let base;
  try {
    const row = ledger?.db?.prepare?.('SELECT secret FROM identity WHERE k = 1')?.get?.();
    if (typeof row?.secret === 'string' && /^[a-f0-9]{64}$/u.test(row.secret)) {
      base = Buffer.from(row.secret, 'hex');
    }
  } catch {
    base = undefined;
  }
  return createHmac('sha256', base ?? randomBytes(32)).update(label).digest();
}

function signCursor(key, payload) {
  const encoded = Buffer.from(canonical(payload), 'utf8').toString('base64url');
  const mac = createHmac('sha256', key).update(encoded).digest('base64url');
  return `${encoded}.${mac}`;
}

function verifyCursorEnvelope(key, cursor, expected) {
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
  for (const field of CURSOR_FIELDS) {
    check(parsed[field] === expected[field], 'invalid_cursor');
  }
  check(typeof parsed.localStateVersion === 'string' && parsed.localStateVersion.length > 0, 'invalid_cursor');
  check(typeof parsed.remoteStateVersion === 'string' && parsed.remoteStateVersion.length > 0, 'invalid_cursor');
  for (const field of ['cardOffset', 'evOffset', 'fbOffset', 'relOffset']) {
    check(Number.isSafeInteger(parsed[field]) && parsed[field] >= 0, 'invalid_cursor');
  }
  check(Array.isArray(parsed.cardIds), 'invalid_cursor');
  for (const cardId of parsed.cardIds) {
    opaqueId(cardId, 'invalid_cursor');
  }
  return parsed;
}

function validateReadInput(q) {
  check(object(q), 'invalid_request');
  const op = q.op;
  check(op === 'search' || op === 'detail' || op === 'evidence' || op === 'source', 'invalid_operation');
  const domain = q.domain;
  check(domain === 'personal' || domain === 'team' || domain === 'both', 'domain_mismatch');

  if (op === 'search') {
    exact(q, ['op', 'domain', 'query', 'limit', 'cursor', 'view']);
    const query = q.query === undefined ? '' : q.query;
    check(typeof query === 'string' && query.length <= 512, 'invalid_query');
    const limit = q.limit === undefined ? 5 : q.limit;
    check(Number.isInteger(limit) && limit >= 1 && limit <= 10, 'invalid_limit');
    const view = q.view === undefined ? 'full' : q.view;
    check(view === 'full' || view === 'summary', 'invalid_shape');
    if (q.cursor !== undefined) {
      check(typeof q.cursor === 'string' && q.cursor.length > 0 && q.cursor.length <= MAX_CURSOR_LEN, 'invalid_cursor');
    }
    return {op, domain, query, limit, view, cursor: q.cursor};
  }

  if (op === 'detail' || op === 'evidence') {
    exact(q, ['op', 'domain', 'cardId', 'revision', 'cursor', 'view']);
    const cardId = opaqueId(q.cardId, 'invalid_ref');
    if (q.revision !== undefined) {
      check(Number.isSafeInteger(q.revision) && q.revision > 0, 'invalid_revision');
    }
    const view = q.view === undefined ? 'full' : q.view;
    check(view === 'full' || view === 'summary', 'invalid_shape');
    if (q.cursor !== undefined) {
      check(typeof q.cursor === 'string' && q.cursor.length > 0 && q.cursor.length <= MAX_CURSOR_LEN, 'invalid_cursor');
    }
    return {op, domain, cardId, revision: q.revision, view, cursor: q.cursor};
  }

  // source
  exact(q, ['op', 'domain', 'cardId', 'revision', 'sourceRef', 'cursor']);
  check(typeof q.sourceRef === 'string' && q.sourceRef.length > 0 && q.sourceRef.length <= 256, 'original_unavailable');
  const cardId = q.cardId === undefined ? undefined : opaqueId(q.cardId, 'invalid_ref');
  if (q.revision !== undefined) {
    check(Number.isSafeInteger(q.revision) && q.revision > 0, 'invalid_revision');
  }
  if (q.cursor !== undefined) {
    check(typeof q.cursor === 'string' && q.cursor.length > 0 && q.cursor.length <= 128, 'original_unavailable');
  }
  return {op, domain, cardId, revision: q.revision, sourceRef: q.sourceRef, cursor: q.cursor};
}

function parseCheckRef(ref) {
  if (typeof ref === 'string') {
    return {cardId: opaqueId(ref, 'invalid_ref'), domain: undefined};
  }
  check(object(ref), 'invalid_ref');
  exact(ref, ['domain', 'cardId']);
  check(ref.domain === 'personal' || ref.domain === 'team', 'invalid_ref');
  return {cardId: opaqueId(ref.cardId, 'invalid_ref'), domain: ref.domain};
}

function normalizeEvidence(ev, isLocal) {
  return {
    evidenceId: ev.evidenceId,
    sourceKind: ev.sourceKind,
    observedAt: ev.observedAt === undefined ? null : ev.observedAt,
    excerpt: ev.excerpt,
    ref: isLocal ? (ev.ref ?? null) : null,
  };
}

function normalizeFeedback(fb) {
  return {
    feedbackId: fb.feedbackId,
    cardId: fb.cardId,
    actorType: fb.actorType,
    actorId: fb.actorId,
    recordedBy: fb.recordedBy,
    evaluatedAt: fb.evaluatedAt === undefined ? null : fb.evaluatedAt,
    recordedAt: fb.recordedAt,
    basis: fb.basis,
    verdict: fb.verdict,
    comment: fb.comment,
    evidenceIds: [...(fb.evidenceIds ?? [])],
  };
}

function normalizeRelation(rel) {
  return {
    relationId: rel.relationId,
    fromId: rel.fromId,
    toId: rel.toId,
    description: rel.description,
    actorId: rel.actorId,
    recordedAt: rel.recordedAt,
  };
}

function computeFullHasRefutation(feedbacks, incomplete) {
  if (feedbacks.some(fb => fb.verdict === 'refuted')) return true;
  if (incomplete) return null;
  return false;
}

function projectCard(rawCard, {isLocal, relations, view, op, incompleteFeedbacks = false}) {
  const evidence = (rawCard.evidence ?? []).map(ev => normalizeEvidence(ev, isLocal));
  const feedbacks = (rawCard.feedbacks ?? []).map(normalizeFeedback);
  const rels = (relations ?? []).map(normalizeRelation);
  const rawHasRef = rawCard.hasRefutation === true
    ? true
    : incompleteFeedbacks || rawCard.hasRefutation === null
      ? null
      : computeFullHasRefutation(feedbacks, false);
  const includeBody = view === 'full' && op !== 'evidence';
  const base = {
    cardId: rawCard.cardId,
    revision: rawCard.revision,
    contentRevision: rawCard.contentRevision ?? 1,
    shareScope: rawCard.shareScope,
    kind: rawCard.kind,
    title: rawCard.title,
    ...(includeBody && rawCard.content !== undefined ? {content: rawCard.content} : {}),
    applicability: rawCard.applicability,
    ...(includeBody && rawCard.pitfall !== undefined && rawCard.pitfall !== null ? {pitfall: rawCard.pitfall} : {}),
    sourceType: rawCard.sourceType,
    firstSourceAt: rawCard.firstSourceAt === undefined ? null : rawCard.firstSourceAt,
    lastSourceAt: rawCard.lastSourceAt === undefined ? null : rawCard.lastSourceAt,
    sourceTime: rawCard.sourceTime,
    ...(rawCard.isMine !== undefined ? {isMine: rawCard.isMine} : {}),
  };
  if (view === 'summary') {
    return {
      ...base,
      evidence: [],
      feedbacks: [],
      relations: [],
      hasRefutation: rawHasRef,
      detailsOmitted: true,
    };
  }
  return {
    ...base,
    evidence,
    feedbacks,
    relations: rels,
    hasRefutation: rawHasRef,
  };
}

function buildCoreForSlice(card, hasRefutation) {
  const core = {
    cardId: card.cardId,
    revision: card.revision,
    contentRevision: card.contentRevision,
    shareScope: card.shareScope,
    kind: card.kind,
    title: card.title,
    ...(card.content !== undefined ? {content: card.content} : {}),
    applicability: card.applicability,
    ...(card.pitfall !== undefined ? {pitfall: card.pitfall} : {}),
    sourceType: card.sourceType,
    firstSourceAt: card.firstSourceAt,
    lastSourceAt: card.lastSourceAt,
    sourceTime: card.sourceTime,
    evidence: [],
    feedbacks: [],
    relations: [],
    hasRefutation,
    ...(card.isMine !== undefined ? {isMine: card.isMine} : {}),
    ...(card.detailsOmitted === true ? {detailsOmitted: true} : {}),
  };
  return core;
}

function fitCoreToBudget(card, budgetChars) {
  // Reserve `false` (5 chars, >= length of `true`/`null`: 4 chars) while measuring JSON fit.
  const candidate = buildCoreForSlice(card, false);
  if (JSON.stringify(candidate).length <= budgetChars) {
    return {candidate, coreClipped: false};
  }
  delete candidate.content;
  delete candidate.pitfall;
  candidate.detailsOmitted = true;
  if (JSON.stringify(candidate).length <= budgetChars) {
    return {candidate, coreClipped: true};
  }
  for (let limit = 512; JSON.stringify(candidate).length > budgetChars && limit >= 1; limit = Math.floor(limit / 2)) {
    if (typeof candidate.title === 'string' && candidate.title.length > limit) {
      candidate.title = clipText(candidate.title, limit);
    }
    if (typeof candidate.applicability === 'string' && candidate.applicability.length > limit) {
      candidate.applicability = clipText(candidate.applicability, limit);
    }
  }
  if (JSON.stringify(candidate).length > budgetChars) {
    candidate.title = clipText(candidate.title ?? '', 16);
    candidate.applicability = clipText(candidate.applicability ?? '', 16);
  }
  return {candidate, coreClipped: true};
}

function clipElementForBudget(candidate, bucketKey, fieldKey, rawItem, budgetChars) {
  const item = {...rawItem};
  candidate[bucketKey].push(item);
  if (JSON.stringify(candidate).length <= budgetChars) {
    return false;
  }
  const originalText = item[fieldKey];
  if (typeof originalText === 'string') {
    for (let limit = Math.min(originalText.length, 2000); limit >= 1; limit = Math.floor(limit / 2)) {
      item[fieldKey] = clipText(originalText, limit);
      if (JSON.stringify(candidate).length <= budgetChars) {
        candidate.detailsOmitted = true;
        return true;
      }
      if (limit === 1) break;
    }
    item[fieldKey] = '';
    if (JSON.stringify(candidate).length <= budgetChars) {
      candidate.detailsOmitted = true;
      return true;
    }
  }
  // If core left too little room even for a minimal element, shrink core text fields first.
  delete candidate.content;
  delete candidate.pitfall;
  candidate.detailsOmitted = true;
  if (JSON.stringify(candidate).length <= budgetChars) {
    return true;
  }
  for (let limit = 256; JSON.stringify(candidate).length > budgetChars && limit >= 1; limit = Math.floor(limit / 2)) {
    if (typeof candidate.title === 'string' && candidate.title.length > limit) {
      candidate.title = clipText(candidate.title, limit);
    }
    if (typeof candidate.applicability === 'string' && candidate.applicability.length > limit) {
      candidate.applicability = clipText(candidate.applicability, limit);
    }
    if (limit === 1) break;
  }
  return true;
}

function sliceCardIntoPage(card, {startEv, startFb, startRel, budgetChars}) {
  const evList = card.evidence;
  const fbList = card.feedbacks;
  const relList = card.relations;
  let ev = startEv;
  let fb = startFb;
  let rel = startRel;

  const {candidate, coreClipped} = fitCoreToBudget(card, budgetChars);
  let itemClipped = coreClipped;
  const fits = () => JSON.stringify(candidate).length <= budgetChars;

  while (ev < evList.length) {
    candidate.evidence.push(evList[ev]);
    if (!fits()) {
      candidate.evidence.pop();
      break;
    }
    ev++;
  }
  if (ev === evList.length) {
    while (fb < fbList.length) {
      candidate.feedbacks.push(fbList[fb]);
      if (!fits()) {
        candidate.feedbacks.pop();
        break;
      }
      fb++;
    }
  }
  if (ev === evList.length && fb === fbList.length) {
    while (rel < relList.length) {
      candidate.relations.push(relList[rel]);
      if (!fits()) {
        candidate.relations.pop();
        break;
      }
      rel++;
    }
  }

  // Always guarantee bounded forward progress without exceeding budgetChars.
  if (ev === startEv && fb === startFb && rel === startRel) {
    if (startEv < evList.length) {
      if (clipElementForBudget(candidate, 'evidence', 'excerpt', evList[ev], budgetChars)) itemClipped = true;
      ev++;
    } else if (startFb < fbList.length) {
      if (clipElementForBudget(candidate, 'feedbacks', 'comment', fbList[fb], budgetChars)) itemClipped = true;
      fb++;
    } else if (startRel < relList.length) {
      if (clipElementForBudget(candidate, 'relations', 'description', relList[rel], budgetChars)) itemClipped = true;
      rel++;
    }
  }

  const done = ev === evList.length && fb === fbList.length && rel === relList.length;
  candidate.hasRefutation = card.hasRefutation;
  return {card: candidate, done, clipped: itemClipped, next: {evOffset: ev, fbOffset: fb, relOffset: rel}};
}

function mergeCardSlices(target, incoming) {
  const evMap = new Map(target.evidence.map(ev => [ev.evidenceId, ev]));
  for (const ev of incoming.evidence ?? []) {
    if (!evMap.has(ev.evidenceId)) evMap.set(ev.evidenceId, ev);
  }
  const fbMap = new Map(target.feedbacks.map(fb => [fb.feedbackId, fb]));
  for (const fb of incoming.feedbacks ?? []) {
    if (!fbMap.has(fb.feedbackId)) fbMap.set(fb.feedbackId, fb);
  }
  const relMap = new Map(target.relations.map(rel => [rel.relationId, rel]));
  for (const rel of incoming.relations ?? []) {
    if (!relMap.has(rel.relationId)) relMap.set(rel.relationId, rel);
  }
  const mergedHasRef = target.hasRefutation === true || incoming.hasRefutation === true
    ? true
    : target.hasRefutation === null || incoming.hasRefutation === null
      ? null
      : false;
  return {
    ...target,
    evidence: [...evMap.values()],
    feedbacks: [...fbMap.values()],
    relations: [...relMap.values()],
    hasRefutation: mergedHasRef,
  };
}

function chunkArray(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function emptyPage(incomplete = false) {
  return {items: [], nextCursor: null, incomplete};
}

/**
 * Unified recall, visibility verification, and gated source reading for v4 learning.
 * Owner management routes MUST NOT reuse this recall filter.
 */
export function createRecall({ledger, sync, embedding, history, getConfig = () => ({}), resolveTarget} = {}) {
  const cursorKey = deriveKey(ledger, 'recall-cursor-v4');
  const sourceCursorKey = deriveKey(ledger, 'recall-source-cursor-v4');

  const getReader = () => {
    if (typeof history === 'function') return history();
    if (typeof history?.getReader === 'function') return history.getReader();
    return history;
  };

  function isLocallyBlocked(cardId) {
    return ledger?.getVisibility?.(cardId)?.state === 'blocked';
  }

  function localVisVersion(cardId) {
    return ledger?.getVisibility?.(cardId)?.stateVersion ?? 0;
  }

  function localCardMeta(cardId, workspaceId) {
    if (!ledger?.card) return null;
    return ledger.card(cardId, {includeBlocked: true, workspaceId});
  }

  async function resolveCurrentTarget(g) {
    if (typeof resolveTarget !== 'function') return null;
    let raw;
    try {
      const maybe = resolveTarget(g);
      raw = maybe && typeof maybe.then === 'function' ? await maybe : maybe;
    } catch {
      return null;
    }
    g.assert('read');
    return normalizeTarget(raw);
  }

  async function fetchRemoteStatusMap(ids, g, assertMode = 'read', {rethrowBlocked = false} = {}) {
    const blockedIds = new Set();
    const versionMap = new Map();
    if (ids.length === 0) return {blockedIds, versionMap, online: true};

    const target = await resolveCurrentTarget(g);
    if (!target) return {blockedIds, versionMap, online: false};

    for (const batch of chunkArray(ids, STATUS_BATCH_SIZE)) {
      let res;
      try {
        res = await target.client.status(batch, g.signal);
      } catch (error) {
        g.signal?.throwIfAborted();
        g.assert(assertMode);
        if (error?.code === 'blocked') {
          if (rethrowBlocked) throw new MemoryError('blocked');
          return {blockedIds, versionMap, online: true, error};
        }
        return {blockedIds, versionMap, online: false, error};
      }
      g.signal?.throwIfAborted();
      g.assert(assertMode);
      for (const item of res?.items ?? []) {
        if (!item?.cardId) continue;
        if (Number.isSafeInteger(item.stateVersion) && item.stateVersion >= 0) {
          versionMap.set(item.cardId, item.stateVersion);
        }
        if (item.state === 'blocked') {
          if (!g.readOnly) recordRemoteBlocked(ledger, item.cardId, g.workspaceId, item);
          blockedIds.add(item.cardId);
        }
      }
    }
    return {blockedIds, versionMap, online: true};
  }

  function isRemoteCheckEligible(cardId, workspaceId, domainHint) {
    const local = localCardMeta(cardId, workspaceId);
    // Local shareable cards are always checked against bound team status; personal cards never are.
    if (local) return local.shareScope === 'shareable';
    if (domainHint === 'personal') return false;
    return domainHint === 'team' || domainHint === 'both';
  }

  async function filterRelations(card, workspaceId, g, domain, relationDomainLookup, remoteStatusCache) {
    const rawRels = card.relations ?? [];
    if (rawRels.length === 0) return [];

    const candidates = [];
    const peerIdsToCheck = new Set();
    for (const rel of rawRels) {
      const otherId = rel.fromId === card.cardId ? rel.toId : rel.fromId;
      if (isLocallyBlocked(card.cardId) || isLocallyBlocked(otherId)) continue;

      const localOther = localCardMeta(otherId, workspaceId);
      const domainHint = relationDomainLookup.get(`${rel.relationId}:${otherId}`) ?? (card.shareScope === 'shareable' ? 'team' : 'personal');
      // Never leak a personal card or its relation into the team domain.
      if (domain === 'team' && (localOther?.shareScope === 'personal' || (!localOther && domainHint === 'personal'))) continue;

      candidates.push({rel, otherId});

      if (localOther) {
        // Never query team with a local personal card ID.
        if (localOther.shareScope === 'shareable' && !remoteStatusCache.has(otherId)) {
          peerIdsToCheck.add(otherId);
        }
      } else if (domainHint === 'team' && !remoteStatusCache.has(otherId)) {
        peerIdsToCheck.add(otherId);
      }
    }

    if (peerIdsToCheck.size > 0) {
      const {blockedIds} = await fetchRemoteStatusMap([...peerIdsToCheck], g, 'read');
      for (const id of peerIdsToCheck) {
        remoteStatusCache.set(id, blockedIds.has(id) ? 'blocked' : 'ok');
      }
    }

    return candidates
      .filter(({otherId}) => !isLocallyBlocked(otherId) && remoteStatusCache.get(otherId) !== 'blocked')
      .map(({rel}) => rel);
  }

  function loadRelationDomainLookup(cardId) {
    const map = new Map();
    const db = ledger?.db;
    if (!db?.prepare) return map;
    try {
      const rows = db.prepare('SELECT relation_id, from_id, from_domain, to_id, to_domain FROM relations WHERE from_id = ? OR to_id = ?').all(cardId, cardId);
      for (const row of rows) {
        map.set(`${row.relation_id}:${row.from_id}`, row.from_domain);
        map.set(`${row.relation_id}:${row.to_id}`, row.to_domain);
      }
    } catch {
      // If lookup fails, caller falls back conservatively without sending unknown IDs.
    }
    return map;
  }

  async function reconcileLocalCard(localCard, g) {
    if (localCard.shareScope !== 'shareable') return localCard;
    if (isLocallyBlocked(localCard.cardId)) return null;
    // A previous remote block can leave a verified visibility row after local restore.
    // Only a fresh merge against the current binding confirms sharing for the owner.
    if (g.owner && localCard.visibility?.remoteSyncStatus === 'verified') {
      localCard = {...localCard, visibility: {...localCard.visibility, remoteSyncStatus: 'pending_remote_verify'}};
    }
    if (!g.readOnly && sync && typeof sync.reconcile === 'function') {
      const reconciled = await sync.reconcile(localCard, g);
      g.signal?.throwIfAborted();
      g.assert('read');
      if (!reconciled || isLocallyBlocked(localCard.cardId)) return null;
      return reconciled;
    }
    const {blockedIds, online, error} = await fetchRemoteStatusMap([localCard.cardId], g, 'read');
    if (blockedIds.has(localCard.cardId) || isLocallyBlocked(localCard.cardId)) return null;
    if (!online && error) return {...localCard, syncState: 'unverified'};
    return localCard;
  }

  async function fetchRemoteDetail(client, cardId, {revision, signal}) {
    let cursor;
    const seenCursors = new Set();
    let merged = null;
    let sawIncomplete = false;

    for (let pageNo = 0; pageNo < MAX_REMOTE_DETAIL_PAGES; pageNo++) {
      signal?.throwIfAborted();
      const opts = {
        ...(revision !== undefined ? {revision} : {}),
        ...(cursor !== undefined ? {cursor} : {}),
      };
      let page;
      try {
        page = await client.detail(cardId, opts, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (error?.code === 'blocked') return {state: 'blocked'};
        if (merged) return {state: 'partial', card: merged, incomplete: true};
        throw error;
      }
      signal?.throwIfAborted();
      if (!object(page) || !Array.isArray(page.items)) {
        return merged ? {state: 'partial', card: merged, incomplete: true} : {state: 'unavailable', code: 'invalid_response'};
      }
      if (page.items.length === 0) {
        return pageNo === 0 ? {state: 'empty'} : {state: 'blocked_or_gone'};
      }
      const item = page.items.find(entry => entry?.cardId === cardId) ?? page.items[0];
      if (!object(item) || item.cardId !== cardId) {
        return merged ? {state: 'partial', card: merged, incomplete: true} : {state: 'unavailable', code: 'invalid_response'};
      }
      if (page.incomplete === true) sawIncomplete = true;
      const normalizedItem = {
        ...item,
        evidence: item.evidence ?? [],
        feedbacks: item.feedbacks ?? [],
        relations: item.relations ?? [],
        hasRefutation: item.hasRefutation === true
          ? true
          : item.hasRefutation === null || page.incomplete === true || page.nextCursor !== null
            ? null
            : false,
      };
      if (!merged) {
        merged = normalizedItem;
      } else {
        if (!cardBodyMatches(merged, normalizedItem)) {
          return {state: 'partial', card: merged, incomplete: true};
        }
        merged = mergeCardSlices(merged, normalizedItem);
      }

      if (page.nextCursor === null || page.nextCursor === undefined) {
        const finalIncomplete = sawIncomplete;
        merged.hasRefutation = merged.feedbacks.some(fb => fb.verdict === 'refuted')
          ? true
          : finalIncomplete || merged.hasRefutation === null
            ? null
            : false;
        return {state: finalIncomplete ? 'partial' : 'ok', card: merged, incomplete: finalIncomplete};
      }
      if (typeof page.nextCursor !== 'string' || seenCursors.has(page.nextCursor)) {
        return {state: 'partial', card: merged, incomplete: true};
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }

    return {state: 'partial', card: merged, incomplete: true};
  }

  async function fetchRemoteSearch(client, mode, args, signal) {
    let cursor;
    const seenCursors = new Set();
    const byId = new Map();
    const order = [];
    let incomplete = false;

    for (let pageNo = 0; pageNo < MAX_REMOTE_SEARCH_PAGES; pageNo++) {
      signal?.throwIfAborted();
      let page;
      try {
        page = mode === 'semantic'
          ? await client.semanticSearch({...args, ...(cursor !== undefined ? {cursor} : {})}, signal)
          : await client.search(args.query, {limit: args.limit, ...(cursor !== undefined ? {cursor} : {})}, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (pageNo === 0) throw error;
        incomplete = true;
        break;
      }
      signal?.throwIfAborted();
      if (!object(page) || !Array.isArray(page.items)) {
        if (pageNo === 0) throw new MemoryError('invalid_response');
        incomplete = true;
        break;
      }
      if (page.incomplete === true) incomplete = true;
      for (const item of page.items) {
        if (!object(item) || typeof item.cardId !== 'string') continue;
        const normalized = {
          ...item,
          evidence: item.evidence ?? [],
          feedbacks: item.feedbacks ?? [],
          relations: item.relations ?? [],
          hasRefutation: item.hasRefutation === true
            ? true
            : item.hasRefutation === null || page.incomplete === true || page.nextCursor !== null
              ? null
              : false,
        };
        if (!byId.has(item.cardId)) {
          byId.set(item.cardId, normalized);
          order.push(item.cardId);
        } else {
          byId.set(item.cardId, mergeCardSlices(byId.get(item.cardId), normalized));
        }
      }
      if (page.nextCursor === null || page.nextCursor === undefined) {
        return {
          cards: order.map(id => {
            const card = byId.get(id);
            return {
              ...card,
              hasRefutation: card.feedbacks.some(fb => fb.verdict === 'refuted')
                ? true
                : incomplete || card.hasRefutation === null
                  ? null
                  : false,
            };
          }),
          incomplete,
        };
      }
      if (typeof page.nextCursor !== 'string' || seenCursors.has(page.nextCursor)) {
        incomplete = true;
        break;
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }

    incomplete = true;
    return {
      cards: order.map(id => {
        const card = byId.get(id);
        return {
          ...card,
          hasRefutation: card.feedbacks.some(fb => fb.verdict === 'refuted') ? true : null,
        };
      }),
      incomplete,
    };
  }

  function paginateProjected(cards, {cursorInfo, bindingBase, localStateVersion, remoteStateVersion, baseIncomplete}) {
    const cardOffset = cursorInfo?.cardOffset ?? 0;
    const evOffsetInit = cursorInfo?.evOffset ?? 0;
    const fbOffsetInit = cursorInfo?.fbOffset ?? 0;
    const relOffsetInit = cursorInfo?.relOffset ?? 0;
    if (cardOffset >= cards.length) return emptyPage(baseIncomplete);

    const cardIds = cards.map(c => c.cardId);
    const fullBinding = {...bindingBase, localStateVersion, remoteStateVersion, cardIds};
    const maxCursorSample = signCursor(cursorKey, {
      ...fullBinding,
      localStateVersion: typeof localStateVersion === 'number' ? 999999 : localStateVersion,
      remoteStateVersion: typeof remoteStateVersion === 'number' ? 999999 : remoteStateVersion,
      cardOffset: 999999,
      evOffset: 999999,
      fbOffset: 999999,
      relOffset: 999999,
    });
    const fullSize = (list, cur, inc) => JSON.stringify({items: list, nextCursor: cur, incomplete: inc}).length;

    const items = [];
    let index = cardOffset;
    let evOffset = evOffsetInit;
    let fbOffset = fbOffsetInit;
    let relOffset = relOffsetInit;
    let nextCursorPayload = null;
    let clippedAny = false;

    while (index < cards.length) {
      const card = cards[index];
      const startEv = index === cardOffset ? evOffset : 0;
      const startFb = index === cardOffset ? fbOffset : 0;
      const startRel = index === cardOffset ? relOffset : 0;
      const isFresh = startEv === 0 && startFb === 0 && startRel === 0;
      const isLast = index === cards.length - 1;

      if (isFresh) {
        const candidateList = [...items, card];
        if (isLast && fullSize(candidateList, null, baseIncomplete) <= PAGE_BUDGET_CHARS) {
          items.push(card);
          index++;
          continue;
        }
        if (fullSize(candidateList, maxCursorSample, true) <= PAGE_BUDGET_CHARS) {
          items.push(card);
          index++;
          continue;
        }
        if (items.length > 0) {
          nextCursorPayload = {...fullBinding, cardOffset: index, evOffset: 0, fbOffset: 0, relOffset: 0};
          break;
        }
      }

      const emptyWithCursor = fullSize(items, maxCursorSample, true);
      const separatorOverhead = items.length > 0 ? 1 : 0;
      const remaining = Math.max(512, PAGE_BUDGET_CHARS - emptyWithCursor - separatorOverhead);
      const sliced = sliceCardIntoPage(card, {startEv, startFb, startRel, budgetChars: remaining});
      if (sliced.clipped) clippedAny = true;
      if (isLast && sliced.done && fullSize([...items, sliced.card], null, Boolean(baseIncomplete || clippedAny)) <= PAGE_BUDGET_CHARS) {
        items.push(sliced.card);
        index++;
        evOffset = 0;
        fbOffset = 0;
        relOffset = 0;
        break;
      }
      items.push(sliced.card);
      if (!sliced.done) {
        nextCursorPayload = {...fullBinding, cardOffset: index, ...sliced.next};
        break;
      }
      index++;
      evOffset = 0;
      fbOffset = 0;
      relOffset = 0;
      if (index < cards.length) {
        nextCursorPayload = {...fullBinding, cardOffset: index, evOffset: 0, fbOffset: 0, relOffset: 0};
        break;
      }
    }

    const nextCursor = nextCursorPayload ? signCursor(cursorKey, nextCursorPayload) : null;
    return {
      items,
      nextCursor,
      incomplete: Boolean(baseIncomplete || clippedAny || nextCursor !== null),
    };
  }

  async function verifyCursorBlocked(parsed, domain, g) {
    for (const id of parsed.cardIds) {
      if (isLocallyBlocked(id)) throw new MemoryError('blocked');
    }
    const remoteCheckIds = parsed.cardIds.filter(id => isRemoteCheckEligible(id, g.workspaceId, domain));
    if (remoteCheckIds.length > 0) {
      const {blockedIds, versionMap, online} = await fetchRemoteStatusMap(remoteCheckIds, g, 'read', {rethrowBlocked: true});
      if (blockedIds.size > 0) throw new MemoryError('blocked');
      return {versionMap, online};
    }
    return {versionMap: new Map(), online: true};
  }

  function ownerMetadata(card) {
    const {state, stateVersion} = card.visibility ?? {};
    let remoteSyncStatus = card.visibility?.remoteSyncStatus;
    if (card.syncState === 'conflict') remoteSyncStatus = 'conflict';
    if (card.syncState === 'unverified') {
      remoteSyncStatus = ['unauthorized', 'forbidden'].includes(card.syncCode) ? 'access_denied' : 'unverified';
    }
    return {originKind: ledger.originKind?.(card.cardId, card.workspaceId), visibility: {state, stateVersion, remoteSyncStatus}};
  }

  function ownerSummary(raw) {
    const summary = projectCard(raw, {isLocal: true, view: 'summary', op: 'search', incompleteFeedbacks: isUnverifiedSyncState(raw)});
    return {...summary, ...ownerMetadata(raw), content: clipText(raw.content, 512),
      evidenceCount: raw.evidence?.length ?? 0, verified: summary.hasRefutation === false && raw.feedbacks?.some(f => f.verdict === 'verified') === true};
  }

  // Never send locally hidden IDs to a team. Usually the server page is already
  // final; with local exclusions, count only visible rows from the same revision.
  async function visibleTeamPage(g, client, input) {
    const hidden = ledger.blockedIds?.(g.workspaceId);
    if (!hidden?.size) return client.browse(input, g.signal);
    const {query, filter, page, limit} = input;
    let revision, incomplete = false;
    async function scan(term, kind, collect) {
      let count = 0;
      for (let n = 1; ; n++) {
        const batch = await client.browse({query: term, filter: kind, page: n, limit: 50}, g.signal);
        g.signal?.throwIfAborted();
        g.assert('read');
        revision ??= batch.revision;
        check(batch.revision === revision && batch.page === n, 'stale_revision');
        incomplete ||= batch.incomplete;
        for (const row of batch.items) {
          if (hidden.has(row.cardId)) continue;
          if (collect && count >= (page - 1) * limit && collect.length < limit) collect.push(row);
          count++;
        }
        if (n * 50 >= batch.matched) return count;
      }
    }
    const items = [];
    const matched = await scan(query, filter, items);
    const total = query || filter === 'pitfall' ? await scan('', 'all') : matched;
    const current = Math.min(page, Math.ceil(matched / limit) || 1);
    if (current !== page && matched) return visibleTeamPage(g, client, {...input, page: current});
    return {items, total, matched, page: current, incomplete};
  }

  async function browseTeam(g, {query, page, limit, filter}) {
    const target = await resolveCurrentTarget(g);
    check(target, 'unbound_team');
    const config = getConfig()?.semanticRetrieval;
    if (query && config?.team !== false) {
      let vectors;
      try { vectors = await embedding?.embed(query, g.signal); } catch { /* never fall back to plaintext */ }
      g.signal?.throwIfAborted();
      g.assert('read');
      check(Array.isArray(vectors) && vectors.length, 'semantic_unavailable');
      query = {fingerprint: embedding.fingerprint, vectors, threshold: config?.threshold ?? 0.74};
    }
    return projectTeamPage(g, target.client, {query, page, limit, filter}, true);
  }

  function checkTeamAccess(card) {
    if (['forbidden', 'unauthorized', 'remote_http_401', 'remote_http_403', 'team_credentials_unavailable'].includes(card?.syncCode)) {
      throw new MemoryError('team_credentials_unavailable');
    }
  }

  async function projectTeamPage(g, client, input, retry) {
    const result = await visibleTeamPage(g, client, input);
    g.signal?.throwIfAborted();
    g.assert('read');
    const items = [];
    for (const row of result.items) {
      const {cardId, revision, kind, title, content, isMine, evidenceCount, hasRefutation, verified} = row;
      check(row.shareScope === 'shareable' && typeof cardId === 'string' && Number.isSafeInteger(revision) &&
        typeof isMine === 'boolean' && typeof title === 'string' && typeof content === 'string' && Number.isSafeInteger(evidenceCount), 'invalid_response');
      if (isLocallyBlocked(cardId)) continue;
      const local = localCardMeta(cardId, g.workspaceId);
      if (local) {
        if (local.shareScope !== 'shareable') continue;
        const raw = await reconcileLocalCard(local, g);
        checkTeamAccess(raw);
        if (!raw) continue;
        const summary = ownerSummary(raw);
        if (hasRefutation || summary.hasRefutation) {
          summary.hasRefutation = true;
          summary.verified = false;
        }
        items.push({...summary, isMine});
      } else {
        items.push({cardId, revision, kind, title, content, isMine, evidenceCount, hasRefutation: hasRefutation === true,
          verified: verified === true && hasRefutation === false, shareScope: 'shareable', status: 'published'});
      }
    }
    const {total, matched, page: current, incomplete} = result;
    if (items.length !== result.items.length || items.some(c => isLocallyBlocked(c.cardId))) {
      check(retry, 'stale_revision');
      return projectTeamPage(g, client, input, false);
    }
    return {items, total, matched, page: current, hasNext: current * input.limit < matched, incomplete};
  }

  // The owner list ranks the whole workspace, then reconciles only the requested rows.
  // Tool cursors instead split a bounded set of cards into character-budget fragments.
  async function browse(g, {query, page, limit, filter}, domain = 'personal') {
    check(g.owner && g.workspaceId, 'owner_required');
    check(typeof query === 'string' && query.length <= 512, 'invalid_query');
    check([10, 20, 50].includes(limit) && Number.isSafeInteger(page) && page >= 1 && Number.isSafeInteger(page * limit), 'invalid_limit');
    check(['all', 'published', 'pitfall'].includes(filter), 'invalid_request');
    g.assert('read');
    const trimmed = query.trim();
    if (domain === 'team') return browseTeam(g, {query: trimmed, page, limit, filter});
    const local = ledger.listCards(g.workspaceId);
    const sharedIds = local.filter(c => c.shareScope === 'shareable').map(c => c.cardId);
    const {blockedIds} = await fetchRemoteStatusMap(sharedIds, g);
    const library = local.filter(c => !blockedIds.has(c.cardId));
    const all = library.filter(c => filter !== 'pitfall' || c.kind === 'pitfall');
    let ranked = all, incomplete = false;
    if (trimmed && all.length) {
      ranked = rankLexical(all.map(card => ({body: JSON.stringify(card)})), trimmed, all.length);
      const config = getConfig()?.semanticRetrieval;
      if (config?.personal !== false && embedding) {
        let vectors;
        try { vectors = await embedding.embed(trimmed, g.signal); } catch { /* keep lexical matches */ }
        g.signal?.throwIfAborted();
        g.assert('read');
        if (Array.isArray(vectors) && vectors.length) {
          const sem = ledger.rankSemantic(all, {fingerprint: embedding.fingerprint, vectors}, config?.threshold ?? 0.74);
          ranked = mergeRetrieval(sem.cards, ranked, all.length);
          incomplete = sem.incomplete;
        } else incomplete = true;
      }
    }
    page = Math.min(page, Math.ceil(ranked.length / limit) || 1);
    const items = [];
    let index = (page - 1) * limit;
    while (index < ranked.length && items.length < limit) {
      const card = ranked[index++];
      if (isLocallyBlocked(card.cardId)) continue;
      const raw = await reconcileLocalCard(card, g);
      if (!raw) continue;
      items.push(ownerSummary(raw));
    }
    g.assert('read');
    const hidden = ledger.blockedIds?.(g.workspaceId) ?? new Set();
    const matched = ranked.filter(c => !hidden.has(c.cardId)).length;
    if (page > 1 && (page - 1) * limit >= matched) return browse(g, {query, page: Math.ceil(matched / limit) || 1, limit, filter});
    return {items: items.filter(c => !hidden.has(c.cardId)), total: library.filter(c => !hidden.has(c.cardId)).length, matched, page, hasNext: page * limit < matched, incomplete};
  }

  async function recallSearch(g, input) {
    const {domain, query, limit, view, cursor} = input;
    const trimmed = query.trim();
    const queryDigest = digest({query: trimmed, limit});
    const bindingBase = {
      v: CURSOR_VERSION,
      workspaceId: g.workspaceId,
      op: 'search',
      domain,
      cardId: null,
      revision: null,
      queryDigest,
      view,
    };

    let cursorInfo = null;
    let cursorRemoteVersions = new Map();
    let cursorRemoteOnline = true;
    if (cursor !== undefined) {
      cursorInfo = verifyCursorEnvelope(cursorKey, cursor, bindingBase);
      const checked = await verifyCursorBlocked(cursorInfo, domain, g);
      cursorRemoteVersions = checked.versionMap;
      cursorRemoteOnline = checked.online;
    }

    const config = getConfig() ?? {};
    const threshold = Number.isFinite(config.semanticRetrieval?.threshold) ? config.semanticRetrieval.threshold : 0.74;
    const wantPersonal = domain === 'personal' || domain === 'both';
    const wantTeam = domain === 'team' || domain === 'both';
    const personalSemanticOn = wantPersonal && trimmed !== '' && config.semanticRetrieval?.personal !== false && Boolean(embedding);
    const teamSemanticOn = wantTeam && trimmed !== '' && config.semanticRetrieval?.team !== false;

    let incomplete = false;
    let embedAttempted = false;
    let vectors = null;

    async function ensureQueryVectors() {
      if (embedAttempted) return vectors;
      embedAttempted = true;
      if (!embedding || typeof embedding.embed !== 'function') return null;
      try {
        const res = await embedding.embed(trimmed, g.signal);
        g.signal?.throwIfAborted();
        g.assert('read');
        if (Array.isArray(res) && res.length > 0) vectors = res;
      } catch (error) {
        g.signal?.throwIfAborted();
        g.assert('read');
        vectors = null;
      }
      return vectors;
    }

    const personalCards = [];
    if (wantPersonal) {
      const candidateFetchLimit = trimmed !== '' ? Math.min(100, Math.max(limit * 3, limit + 10)) : limit;
      const lex = ledger.searchLexical(g.workspaceId, trimmed, {limit: candidateFetchLimit, includeBlocked: false});
      let candidates = lex.cards;
      if (personalSemanticOn) {
        const qVecs = await ensureQueryVectors();
        if (qVecs) {
          const sem = ledger.searchSemantic(g.workspaceId, {fingerprint: embedding.fingerprint, vectors: qVecs}, {limit: candidateFetchLimit, threshold, includeBlocked: false});
          if (sem.incomplete) incomplete = true;
          candidates = mergeRetrieval(sem.cards, lex.cards, candidateFetchLimit);
        } else {
          incomplete = true;
        }
      }
      if (trimmed !== '') {
        candidates = prioritizeRecallCandidates(candidates, limit);
      }
      for (const card of candidates) {
        if (personalCards.length >= limit) break;
        if (isLocallyBlocked(card.cardId)) continue;
        const reconciled = await reconcileLocalCard(card, g);
        if (!reconciled) continue;
        const unverified = isUnverifiedSyncState(reconciled);
        if (unverified) incomplete = true;
        personalCards.push({raw: reconciled, isLocal: true, incompleteFeedbacks: unverified});
      }
    }

    const teamCards = [];
    if (wantTeam) {
      const target = await resolveCurrentTarget(g);
      if (!target) {
        if (domain === 'team') throw new MemoryError('unbound_team');
      } else if (teamSemanticOn) {
        const qVecs = await ensureQueryVectors();
        if (!qVecs) {
          // Never downgrade team semantic search to plaintext search.
          if (domain === 'team') throw new MemoryError('semantic_unavailable');
          incomplete = true;
        } else {
          try {
            const found = await fetchRemoteSearch(target.client, 'semantic', {
              fingerprint: embedding.fingerprint,
              vectors: qVecs,
              threshold,
              limit,
            }, g.signal);
            g.signal?.throwIfAborted();
            g.assert('read');
            if (found.incomplete) incomplete = true;
            for (const remoteCard of found.cards) {
              if (isLocallyBlocked(remoteCard.cardId)) continue;
              teamCards.push({raw: remoteCard, isLocal: false, incompleteFeedbacks: remoteCard.hasRefutation === null});
            }
          } catch (error) {
            g.signal?.throwIfAborted();
            g.assert('read');
            if (domain === 'team') {
              if (error?.code === 'unauthorized' || error?.code === 'forbidden') throw error;
              throw new MemoryError('semantic_unavailable');
            }
            incomplete = true;
          }
        }
      } else {
        try {
          const found = await fetchRemoteSearch(target.client, 'lexical', {query: trimmed, limit}, g.signal);
          g.signal?.throwIfAborted();
          g.assert('read');
          if (found.incomplete) incomplete = true;
          for (const remoteCard of found.cards) {
            if (isLocallyBlocked(remoteCard.cardId)) continue;
            teamCards.push({raw: remoteCard, isLocal: false, incompleteFeedbacks: remoteCard.hasRefutation === null});
          }
        } catch (error) {
          g.signal?.throwIfAborted();
          g.assert('read');
          if (domain === 'team') throw error;
          incomplete = true;
        }
      }
    }

    // Resolve team cards that match local shareable cards without copying remote-only cards locally.
    const resolvedTeamCards = [];
    const seenPersonalIds = new Set(personalCards.map(entry => entry.raw.cardId));
    for (const entry of teamCards) {
      const cardId = entry.raw.cardId;
      if (seenPersonalIds.has(cardId)) continue;
      if (isLocallyBlocked(cardId)) continue;
      const localCard = localCardMeta(cardId, g.workspaceId);
      if (localCard) {
        if (localCard.shareScope !== 'shareable') continue;
        const reconciled = await reconcileLocalCard(localCard, g);
        if (!reconciled) continue;
        const unverified = isUnverifiedSyncState(reconciled);
        if (unverified) incomplete = true;
        resolvedTeamCards.push({raw: reconciled, isLocal: true, incompleteFeedbacks: unverified});
      } else {
        resolvedTeamCards.push(entry);
      }
    }

    const combinedLimit = Math.max(limit, personalCards.length + resolvedTeamCards.length);
    const mergedRaw = mergeRetrieval(
      personalCards.map(entry => ({...entry.raw, __entry: entry})),
      resolvedTeamCards.map(entry => ({...entry.raw, __entry: entry})),
      combinedLimit,
    );
    const mergedEntries = (trimmed !== ''
      ? prioritizeRecallCandidates(mergedRaw, limit, item => item.__entry.raw)
      : mergedRaw
    ).slice(0, limit).map(item => item.__entry);

    const remoteStatusCache = new Map();
    const projectedCards = [];
    for (const entry of mergedEntries) {
      if (isLocallyBlocked(entry.raw.cardId)) continue;
      const relDomainMap = entry.isLocal ? loadRelationDomainLookup(entry.raw.cardId) : new Map();
      const relations = view === 'summary'
        ? []
        : await filterRelations(entry.raw, g.workspaceId, g, domain, relDomainMap, remoteStatusCache);
      projectedCards.push(projectCard(entry.raw, {
        isLocal: entry.isLocal,
        relations,
        view,
        op: 'search',
        incompleteFeedbacks: entry.incompleteFeedbacks,
      }));
    }

    // Track local and remote visibility versions separately (including local shareable cards).
    const remoteTrackedIds = projectedCards
      .filter(c => isRemoteCheckEligible(c.cardId, g.workspaceId, domain))
      .map(c => c.cardId);
    const missingRemoteIds = remoteTrackedIds.filter(id => !cursorRemoteVersions.has(id));
    if (missingRemoteIds.length > 0 && cursorRemoteOnline) {
      const fetched = await fetchRemoteStatusMap(missingRemoteIds, g, 'read');
      cursorRemoteOnline = fetched.online;
      for (const [id, ver] of fetched.versionMap.entries()) {
        cursorRemoteVersions.set(id, ver);
      }
      if (fetched.blockedIds.size > 0) {
        if (cursorInfo) throw new MemoryError('blocked');
        const kept = projectedCards.filter(c => !fetched.blockedIds.has(c.cardId));
        projectedCards.length = 0;
        projectedCards.push(...kept);
      }
    }

    const activeRemoteTrackedIds = projectedCards
      .filter(c => isRemoteCheckEligible(c.cardId, g.workspaceId, domain))
      .map(c => c.cardId);
    const localStateVersion = digest(projectedCards.map(c => [
      c.cardId,
      c.revision,
      localCardMeta(c.cardId, g.workspaceId) ? localVisVersion(c.cardId) : null,
    ]));
    const remoteStateVersion = cursorRemoteOnline
      ? digest(activeRemoteTrackedIds.map(id => [id, cursorRemoteVersions.get(id) ?? null]))
      : (cursorInfo?.remoteStateVersion ?? digest(activeRemoteTrackedIds.map(id => [id, null])));

    if (cursorInfo) {
      // Always enforce local state version even when offline.
      if (cursorInfo.localStateVersion !== localStateVersion) {
        throw new MemoryError('invalid_cursor');
      }
      if (cursorRemoteOnline && cursorInfo.remoteStateVersion !== remoteStateVersion) {
        throw new MemoryError('invalid_cursor');
      }
    }
    return paginateProjected(projectedCards, {
      cursorInfo,
      bindingBase,
      localStateVersion,
      remoteStateVersion,
      baseIncomplete: incomplete,
    });
  }

  async function recallCardRead(g, input) {
    const {op, domain, cardId, revision, view, cursor} = input;
    const queryDigest = digest({op, cardId, revision: revision ?? null});
    const baseWithoutRev = {
      v: CURSOR_VERSION,
      workspaceId: g.workspaceId,
      op,
      domain,
      cardId,
      queryDigest,
      view,
    };

    let cursorInfo = null;
    let cursorRemoteVersion = null;
    let cursorRemoteOnline = true;
    if (cursor !== undefined) {
      // Peek binding without revision first so we verify signature & check blocked before revision mismatch.
      check(typeof cursor === 'string' && cursor.length > 0 && cursor.length <= MAX_CURSOR_LEN, 'invalid_cursor');
      const parts = cursor.split('.');
      check(parts.length === 2, 'invalid_cursor');
      const [encoded, mac] = parts;
      const expectedMac = createHmac('sha256', cursorKey).update(encoded).digest('base64url');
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
      for (const [k, v] of Object.entries(baseWithoutRev)) check(parsed[k] === v, 'invalid_cursor');
      check(Number.isSafeInteger(parsed.revision) && parsed.revision >= 1, 'invalid_cursor');
      check(Number.isSafeInteger(parsed.localStateVersion) && parsed.localStateVersion >= 0, 'invalid_cursor');
      check(Number.isSafeInteger(parsed.remoteStateVersion) && parsed.remoteStateVersion >= 0, 'invalid_cursor');
      for (const field of ['cardOffset', 'evOffset', 'fbOffset', 'relOffset']) {
        check(Number.isSafeInteger(parsed[field]) && parsed[field] >= 0, 'invalid_cursor');
      }
      check(Array.isArray(parsed.cardIds), 'invalid_cursor');
      cursorInfo = parsed;
      const checked = await verifyCursorBlocked(parsed, domain, g);
      cursorRemoteVersion = checked.versionMap.get(cardId) ?? null;
      cursorRemoteOnline = checked.online;
    }

    const localCard = localCardMeta(cardId, g.workspaceId);
    let selected = null;
    let isLocal = false;
    let incomplete = false;
    let localStateVersion = 0;
    let remoteStateVersion = 0;

    if (localCard) {
      if (localCard.shareScope === 'personal') {
        // Never leak personal card to team domain or query team server with its ID.
        if (domain === 'team') {
          if (cursorInfo) throw new MemoryError('invalid_cursor');
          return emptyPage(false);
        }
        if (isLocallyBlocked(cardId)) {
          if (cursorInfo) throw new MemoryError('blocked');
          return emptyPage(false);
        }
        if (revision !== undefined && localCard.revision !== revision) {
          return emptyPage(false);
        }
        selected = localCard;
        isLocal = true;
        localStateVersion = localVisVersion(cardId);
        remoteStateVersion = 0;
      } else {
        // Local shareable card.
        if (isLocallyBlocked(cardId)) {
          if (cursorInfo) throw new MemoryError('blocked');
          return emptyPage(false);
        }
        if (revision !== undefined && localCard.revision !== revision) {
          return emptyPage(false);
        }
        const reconciled = await reconcileLocalCard(localCard, g);
        if (g.owner && domain === 'team') checkTeamAccess(reconciled);
        if (!reconciled) {
          if (cursorInfo) throw new MemoryError('blocked');
          return emptyPage(false);
        }
        if (isUnverifiedSyncState(reconciled)) incomplete = true;
        selected = reconciled;
        isLocal = true;
        localStateVersion = localVisVersion(cardId);
        if (cursorRemoteVersion === null && cursorRemoteOnline) {
          const st = await fetchRemoteStatusMap([cardId], g, 'read');
          if (st.blockedIds.has(cardId)) {
            if (cursorInfo) throw new MemoryError('blocked');
            return emptyPage(false);
          }
          cursorRemoteOnline = st.online;
          cursorRemoteVersion = st.versionMap.get(cardId) ?? null;
        }
        remoteStateVersion = cursorRemoteOnline
          ? (cursorRemoteVersion ?? 0)
          : (cursorInfo?.remoteStateVersion ?? 0);
      }
    } else {
      if (isLocallyBlocked(cardId)) {
        if (cursorInfo) throw new MemoryError('blocked');
        return emptyPage(false);
      }
      if (domain === 'personal') {
        return emptyPage(false);
      }
      const target = await resolveCurrentTarget(g);
      if (!target) {
        if (domain === 'team') throw new MemoryError('unbound_team');
        return emptyPage(false);
      }
      const remoteRes = await fetchRemoteDetail(target.client, cardId, {revision, signal: g.signal});
      g.signal?.throwIfAborted();
      g.assert('read');
      if (remoteRes.state === 'blocked') {
        if (!g.readOnly) recordRemoteBlocked(ledger, cardId, g.workspaceId);
        if (cursorInfo) throw new MemoryError('blocked');
        return emptyPage(false);
      }
      if (remoteRes.state === 'blocked_or_gone') {
        const status = await fetchRemoteStatusMap([cardId], g, 'read');
        if (status.blockedIds.has(cardId) || cursorInfo) throw new MemoryError('blocked');
        return emptyPage(false);
      }
      if (remoteRes.state === 'empty') {
        if (cursorInfo) throw new MemoryError('blocked');
        return emptyPage(false);
      }
      if (remoteRes.state === 'unavailable') {
        throw new MemoryError(remoteRes.code ?? 'remote_unavailable');
      }
      selected = remoteRes.card;
      isLocal = false;
      incomplete = remoteRes.incomplete === true;
      localStateVersion = localVisVersion(cardId);
      if (cursorRemoteVersion === null && cursorRemoteOnline) {
        const st = await fetchRemoteStatusMap([cardId], g, 'read');
        if (st.blockedIds.has(cardId)) {
          if (cursorInfo) throw new MemoryError('blocked');
          return emptyPage(false);
        }
        cursorRemoteOnline = st.online;
        cursorRemoteVersion = st.versionMap.get(cardId) ?? null;
      }
      remoteStateVersion = cursorRemoteOnline
        ? (cursorRemoteVersion ?? 0)
        : (cursorInfo?.remoteStateVersion ?? 0);
    }

    if (cursorInfo) {
      // Always enforce local state version and revision even when offline.
      if (cursorInfo.localStateVersion !== localStateVersion || cursorInfo.revision !== selected.revision) {
        throw new MemoryError('invalid_cursor');
      }
      if (cursorRemoteOnline && cursorInfo.remoteStateVersion !== remoteStateVersion) {
        throw new MemoryError('invalid_cursor');
      }
    }

    const remoteStatusCache = new Map();
    const relDomainMap = isLocal ? loadRelationDomainLookup(selected.cardId) : new Map();
    const relations = view === 'summary'
      ? []
      : await filterRelations(selected, g.workspaceId, g, domain, relDomainMap, remoteStatusCache);
    const projected = projectCard(selected, {
      isLocal,
      relations,
      view,
      op,
      incompleteFeedbacks: incomplete && selected.hasRefutation !== true,
    });
    const bindingBase = {...baseWithoutRev, revision: projected.revision};
    const result = paginateProjected([projected], {
      cursorInfo,
      bindingBase,
      localStateVersion,
      remoteStateVersion,
      baseIncomplete: incomplete,
    });
    if (g.owner && op === 'detail' && isLocal) {
      for (const item of result.items) Object.assign(item, ownerMetadata(selected));
    }
    return result;
  }

  function linkedCardIdsForEvidence(evidenceId, workspaceId) {
    const db = ledger?.db;
    if (!db?.prepare) return [];
    const rows = db.prepare(`SELECT DISTINCT c.card_id
      FROM card_evidence ce
      JOIN cards c ON c.card_id = ce.card_id
      WHERE ce.evidence_id = ? AND c.workspace_id = ?
      UNION
      SELECT DISTINCT c.card_id
      FROM feedbacks f
      JOIN feedback_evidence fe ON fe.feedback_id = f.feedback_id
      JOIN cards c ON c.card_id = f.card_id
      WHERE fe.evidence_id = ? AND c.workspace_id = ?`).all(evidenceId, workspaceId, evidenceId, workspaceId);
    return rows.map(r => r.card_id);
  }

  async function verifySourceCardsVisible(cardIds, g) {
    check(cardIds.length > 0, 'original_unavailable');
    const unblockedLocal = cardIds.filter(id => !isLocallyBlocked(id));
    if (unblockedLocal.length === 0) throw new MemoryError('blocked');

    const remoteCheckIds = unblockedLocal.filter(id => {
      const card = localCardMeta(id, g.workspaceId);
      return card?.shareScope === 'shareable';
    });
    if (remoteCheckIds.length > 0) {
      const {blockedIds} = await fetchRemoteStatusMap(remoteCheckIds, g, 'source', {rethrowBlocked: true});
      const remaining = unblockedLocal.filter(id => !blockedIds.has(id) && !isLocallyBlocked(id));
      if (remaining.length === 0) throw new MemoryError('blocked');
    }
  }

  async function recallSource(g, input) {
    g.assert('source');
    check(getConfig()?.originalTool === true, 'original_unavailable');
    const {domain, cardId, revision, sourceRef, cursor} = input;

    if (domain === 'team' && cardId !== undefined) {
      const targetCard = localCardMeta(cardId, g.workspaceId);
      if (!targetCard || targetCard.shareScope !== 'shareable') {
        throw new MemoryError('original_unavailable');
      }
    }

    const filterByDomain = ids => domain === 'team'
      ? ids.filter(id => localCardMeta(id, g.workspaceId)?.shareScope === 'shareable')
      : ids;

    let origin = ledger.getOriginBySourceRef(sourceRef, {
      includeBlocked: false,
      ...(cardId !== undefined ? {cardId} : {}),
      workspaceId: g.workspaceId,
    });

    if (!origin) {
      const rawOrigin = ledger.getOriginBySourceRef(sourceRef, {
        includeBlocked: true,
        ...(cardId !== undefined ? {cardId} : {}),
        workspaceId: g.workspaceId,
      });
      if (rawOrigin) {
        const linked = filterByDomain(
          cardId !== undefined
            ? [cardId]
            : linkedCardIdsForEvidence(rawOrigin.evidenceId, g.workspaceId),
        );
        if (linked.length === 0) throw new MemoryError('original_unavailable');
        if (linked.every(id => isLocallyBlocked(id))) {
          throw new MemoryError('blocked');
        }
      }
      throw new MemoryError('original_unavailable');
    }

    const linkedCardIds = filterByDomain(
      cardId !== undefined
        ? [cardId]
        : linkedCardIdsForEvidence(origin.evidenceId, g.workspaceId),
    );
    if (linkedCardIds.length === 0) throw new MemoryError('original_unavailable');

    if (cardId !== undefined) {
      const card = localCardMeta(cardId, g.workspaceId);
      check(card, 'original_unavailable');
      if (domain === 'team') check(card.shareScope === 'shareable', 'original_unavailable');
      if (revision !== undefined) check(card.revision === revision, 'original_unavailable');
    } else if (revision !== undefined) {
      const matching = linkedCardIds.find(id => localCardMeta(id, g.workspaceId)?.revision === revision);
      check(matching, 'original_unavailable');
    }

    await verifySourceCardsVisible(linkedCardIds, g);

    const reader = getReader();
    check(typeof reader?.readTurn === 'function', 'original_unavailable');

    const output = await readOriginTurn({
      origin,
      sourceRef,
      cursor,
      reader: reader.readTurn.bind(reader),
      signal: g.signal,
      budget: SOURCE_TURN_BUDGET_CHARS,
      sign: parts => signOriginToken(sourceCursorKey, parts),
      authorize: async () => {
        g.assert('source');
        check(getConfig()?.originalTool === true, 'original_unavailable');
        await verifySourceCardsVisible(linkedCardIds, g);
        if (cardId !== undefined && revision !== undefined) {
          const latest = localCardMeta(cardId, g.workspaceId);
          check(latest?.revision === revision, 'original_unavailable');
        }
      },
      assertMembership: (wsId, sessionId) => {
        check(reader === getReader(), 'original_unavailable');
        reader.assertMembership?.(wsId, sessionId);
      },
    });

    g.assert('source');
    const page = {
      items: [],
      nextCursor: output.nextCursor,
      incomplete: output.nextCursor !== null,
      output,
    };
    check(JSON.stringify(page).length <= SOURCE_BUDGET_CHARS, 'original_unavailable');
    return page;
  }

  async function recall(g, q) {
    check(g && typeof g.assert === 'function' && typeof g.workspaceId === 'string' && g.workspaceId.length > 0, 'invalid_scope');
    const input = validateReadInput(q);
    g.assert(input.op === 'source' ? 'source' : 'read');
    if (input.op === 'search') return recallSearch(g, input);
    if (input.op === 'source') return recallSource(g, input);
    return recallCardRead(g, input);
  }

  async function checkVisible(g, refs) {
    check(g && typeof g.assert === 'function' && typeof g.workspaceId === 'string' && g.workspaceId.length > 0, 'invalid_scope');
    g.assert('read');
    check(Array.isArray(refs), 'invalid_shape');
    if (refs.length === 0) return;

    const remoteCheckIds = new Set();
    for (const rawRef of refs) {
      const {cardId, domain} = parseCheckRef(rawRef);
      if (isLocallyBlocked(cardId)) throw new MemoryError('blocked');
      const localCard = localCardMeta(cardId, g.workspaceId);
      if (localCard) {
        // Never send personal card IDs to the team server.
        if (localCard.shareScope === 'shareable') remoteCheckIds.add(cardId);
      } else if (domain === 'team') {
        remoteCheckIds.add(cardId);
      }
    }

    if (remoteCheckIds.size === 0) return;
    // Strictly status-only: never invokes sync.reconcile, detail, execute, or backfill.
    const {blockedIds} = await fetchRemoteStatusMap([...remoteCheckIds], g, 'read', {rethrowBlocked: true});
    if (blockedIds.size > 0) throw new MemoryError('blocked');
  }

  return {recall, checkVisible, browse};
}
