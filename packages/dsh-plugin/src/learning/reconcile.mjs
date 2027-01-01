import {digest, object} from '../domain.mjs';

/** Shared in-memory exponential backoff delays (1, 2, 4, 8, 16 minutes). */
export const BACKOFF_DELAYS_MS = Object.freeze([60000, 120000, 240000, 480000, 960000]);

const MAX_DETAIL_PAGES = 200;

export const PERMANENT_ERROR_CODES = new Set([
  'blocked',
  'forbidden',
  'unauthorized',
  'idempotency_conflict',
  'body_conflict',
  'entity_conflict',
  'invalid_share_scope',
  'invalid_shape',
  'invalid_kind',
  'invalid_text',
  'invalid_id',
  'invalid_ref',
  'invalid_evidence',
  'duplicate_evidence',
  'invalid_pitfall',
  'invalid_source',
  'invalid_operation',
  'invalid_request',
  'secret_evidence',
  'too_large',
  'unsupported_protocol',
  'not_found',
]);

export function normalizeTarget(raw) {
  if (!object(raw)) return null;
  if (!object(raw.client)) return null;
  if (
    typeof raw.client.status !== 'function' ||
    typeof raw.client.detail !== 'function' ||
    typeof raw.client.execute !== 'function'
  ) {
    return null;
  }
  const targetKey = typeof raw.targetKey === 'string' && raw.targetKey.length > 0
    ? raw.targetKey
    : (raw.endpoint && raw.teamId && raw.projectId
      ? `${raw.endpoint}\0${raw.teamId}\0${raw.projectId}`
      : null);
  if (!targetKey) return null;
  return {
    client: raw.client,
    endpoint: raw.endpoint ?? null,
    teamId: raw.teamId ?? null,
    projectId: raw.projectId ?? null,
    workspaceId: raw.workspaceId ?? null,
    actorId: raw.actorId ?? null,
    targetKey,
    generation: raw.generation ?? raw.bindingFingerprint ?? targetKey,
    bindingFingerprint: raw.bindingFingerprint ?? null,
    contributeRemote: raw.contributeRemote === true,
    writable: raw.writable === true,
  };
}

export function targetIdentityMatches(pinned, current) {
  if (!pinned || !current) return false;
  return (
    pinned.targetKey === current.targetKey &&
    pinned.actorId === current.actorId &&
    pinned.generation === current.generation &&
    pinned.endpoint === current.endpoint &&
    pinned.teamId === current.teamId &&
    pinned.projectId === current.projectId &&
    pinned.workspaceId === current.workspaceId &&
    pinned.bindingFingerprint === current.bindingFingerprint
  );
}

export function queueKeyFor(target, jobKey) {
  return `${target.targetKey}\0${target.actorId ?? ''}\0${jobKey}`;
}

export function classifyRemoteError(error) {
  const code = typeof error?.code === 'string' && error.code.length > 0
    ? error.code
    : 'remote_unavailable';
  const status = typeof error?.status === 'number' ? error.status : null;

  if (code === 'blocked') {
    return {kind: 'blocked', code: 'blocked', unknown: false, transient: false};
  }
  if (code === 'request_aborted') {
    return {kind: 'aborted', code, unknown: true, transient: true};
  }
  if (code === 'transport_unknown') {
    return {kind: 'transient', code, unknown: true, transient: true};
  }
  if (code === 'remote_unavailable') {
    return {kind: 'transient', code, unknown: false, transient: true};
  }
  if (status === 408 || status === 429 || (status !== null && status >= 500)) {
    return {kind: 'transient', code, unknown: false, transient: true};
  }
  if (/^remote_http_(?:408|429|5\d\d)$/u.test(code)) {
    return {kind: 'transient', code, unknown: false, transient: true};
  }
  if (
    PERMANENT_ERROR_CODES.has(code) ||
    (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429)
  ) {
    return {kind: 'permanent', code, unknown: false, transient: false};
  }
  // Network/unknown failures without a permanent protocol rejection are treated as transient.
  return {kind: 'transient', code, unknown: status === null, transient: true};
}

export function isLocallyBlocked(ledger, cardId) {
  if (!ledger || typeof ledger.getVisibility !== 'function' || !cardId) return false;
  return ledger.getVisibility(cardId)?.state === 'blocked';
}

export function localVisibilityVersion(ledger, cardId) {
  if (!ledger || typeof ledger.getVisibility !== 'function' || !cardId) return 0;
  return ledger.getVisibility(cardId)?.stateVersion ?? 0;
}

export function recordRemoteBlocked(ledger, cardId, workspaceId, statusItem = {}) {
  if (!ledger || typeof ledger.upsertRemoteVisibility !== 'function') return;
  const resolvedWorkspaceId = workspaceId ?? ledger.getVisibility?.(cardId)?.workspaceId ?? ledger.card?.(cardId, {includeBlocked: true})?.workspaceId;
  if (!resolvedWorkspaceId) return;
  const currentVersion = localVisibilityVersion(ledger, cardId);
  const incomingVersion = Number.isSafeInteger(statusItem?.stateVersion) && statusItem.stateVersion >= 0
    ? statusItem.stateVersion
    : 0;
  const stateVersion = Math.max(incomingVersion, currentVersion);
  ledger.upsertRemoteVisibility(cardId, {
    workspaceId: resolvedWorkspaceId,
    state: 'blocked',
    stateVersion,
    updatedBy: typeof statusItem?.updatedBy === 'string' && statusItem.updatedBy.length > 0
      ? statusItem.updatedBy
      : 'remote-admin',
    ...(Number.isSafeInteger(statusItem?.updatedAt) && statusItem.updatedAt >= 0
      ? {updatedAt: statusItem.updatedAt}
      : {}),
    reason: typeof statusItem?.reason === 'string' && statusItem.reason.trim().length > 0
      ? statusItem.reason
      : 'remote_blocked',
    remoteSyncStatus: 'verified',
  });
}

/** Normalized remote evidence projection (never leaks local `ref`, `origin`, or `locator`). */
export function projectEvidence(ev) {
  return {
    evidenceId: ev.evidenceId,
    sourceKind: ev.sourceKind,
    observedAt: ev.observedAt ?? null,
    excerpt: ev.excerpt,
  };
}

export function projectCardBody(card) {
  const projected = {
    shareScope: card.shareScope,
    kind: card.kind,
    title: card.title,
    content: card.content,
    applicability: card.applicability,
    sourceType: card.sourceType,
  };
  if (card.kind === 'pitfall' && card.pitfall !== undefined && card.pitfall !== null) {
    projected.pitfall = {
      symptom: card.pitfall.symptom,
      cause: card.pitfall.cause,
      resolution: card.pitfall.resolution,
      verification: card.pitfall.verification,
    };
  }
  if (Number.isSafeInteger(card.createdAt) && card.createdAt >= 0) {
    projected.createdAt = card.createdAt;
  }
  if (card.firstSourceAt !== undefined) projected.firstSourceAt = card.firstSourceAt;
  if (card.lastSourceAt !== undefined) projected.lastSourceAt = card.lastSourceAt;
  if (card.sourceTime !== undefined) projected.sourceTime = card.sourceTime;
  return projected;
}

export function projectFeedback(fb) {
  return {
    feedbackId: fb.feedbackId,
    verdict: fb.verdict,
    comment: fb.comment,
    basis: fb.basis ?? 'analysis',
    evaluatedAt: fb.evaluatedAt ?? null,
    evidenceIds: [...fb.evidenceIds],
  };
}

export function projectRelation(rel) {
  return {
    relationId: rel.relationId,
    fromId: rel.fromId,
    toId: rel.toId,
    description: rel.description,
  };
}

export function projectExecutePayload(action, payload) {
  if (!object(payload)) return payload;
  if (action === 'add') {
    return {
      card: projectCardBody(payload.card),
      evidence: (payload.evidence ?? []).map(projectEvidence),
    };
  }
  if (action === 'observe') {
    return {
      evidence: (payload.evidence ?? []).map(projectEvidence),
    };
  }
  if (action === 'feedback') {
    return {
      feedback: projectFeedback(payload.feedback),
      evidence: (payload.evidence ?? []).map(projectEvidence),
    };
  }
  if (action === 'link') {
    return {
      relation: projectRelation(payload.relation),
    };
  }
  return payload;
}

export function cardBodyDigestForCompare(card) {
  return digest({
    shareScope: card.shareScope,
    kind: card.kind,
    title: card.title,
    content: card.content,
    applicability: card.applicability,
    pitfall: card.pitfall ?? null,
    sourceType: card.sourceType,
  });
}

export function cardBodyMatches(local, remote) {
  return cardBodyDigestForCompare(local) === cardBodyDigestForCompare(remote);
}

function evidenceDigest(ev) {
  return digest({
    sourceKind: ev.sourceKind,
    observedAt: ev.observedAt ?? null,
    excerpt: ev.excerpt,
  });
}

function syntheticOpId(prefix, parts) {
  return `${prefix}_${digest(parts).slice(0, 32)}`;
}

function getDb(ledger) {
  return ledger?.db && typeof ledger.db.prepare === 'function' ? ledger.db : null;
}

function lookupCardAddOpId(ledger, cardId) {
  const db = getDb(ledger);
  if (db) {
    const row = db.prepare(
      "SELECT operation_id FROM receipt_items WHERE card_id = ? AND action = 'add' ORDER BY seq_index ASC LIMIT 1",
    ).get(cardId);
    if (row?.operation_id) return row.operation_id;
  }
  return syntheticOpId('op_add', [cardId]);
}

function lookupCardEvidenceOps(ledger, cardId) {
  const db = getDb(ledger);
  if (!db) return new Map();
  const rows = db.prepare(
    'SELECT evidence_id, operation_id FROM card_evidence WHERE card_id = ? ORDER BY attached_at ASC, evidence_id ASC',
  ).all(cardId);
  const map = new Map();
  for (const row of rows) map.set(row.evidence_id, row.operation_id);
  return map;
}

function lookupFeedbackOpId(ledger, feedbackId) {
  const db = getDb(ledger);
  if (db) {
    const row = db.prepare('SELECT operation_id FROM feedbacks WHERE feedback_id = ?').get(feedbackId);
    if (row?.operation_id) return row.operation_id;
  }
  return syntheticOpId('op_fb', [feedbackId]);
}

function lookupRelationOpId(ledger, relationId) {
  const db = getDb(ledger);
  if (db) {
    const row = db.prepare('SELECT operation_id FROM relations WHERE relation_id = ?').get(relationId);
    if (row?.operation_id) return row.operation_id;
  }
  return syntheticOpId('op_rel', [relationId]);
}

function getLocalEvidenceById(ledger, localCard, evidenceId) {
  const inline = localCard?.evidence?.find(item => item.evidenceId === evidenceId);
  if (inline) return inline;
  if (typeof ledger?.getEvidence === 'function') {
    return ledger.getEvidence(evidenceId, localCard?.workspaceId ? {workspaceId: localCard.workspaceId} : undefined);
  }
  return null;
}

function lookupFeedbackEvidence(ledger, localCard, feedback, excludeIds = new Set()) {
  const out = [];
  for (const evId of feedback.evidenceIds ?? []) {
    if (excludeIds.has(evId)) continue;
    const ev = getLocalEvidenceById(ledger, localCard, evId);
    if (ev) out.push(projectEvidence(ev));
  }
  return out;
}

export function buildAddCommand(ledger, localCard, explicitOpId) {
  const operationId = explicitOpId ?? lookupCardAddOpId(ledger, localCard.cardId);
  const evOpMap = lookupCardEvidenceOps(ledger, localCard.cardId);
  const addEvidence = localCard.evidence.filter(ev => {
    const ownerOp = evOpMap.get(ev.evidenceId);
    return ownerOp === undefined || ownerOp === operationId;
  });
  const selected = addEvidence.length > 0 ? addEvidence : localCard.evidence;
  return {
    operationId,
    action: 'add',
    cardId: localCard.cardId,
    payload: {
      card: projectCardBody(localCard),
      evidence: selected.map(projectEvidence),
    },
  };
}

export function checkRelationEligibility(ledger, relation, workspaceId) {
  const fromCard = ledger?.card?.(relation.fromId, {includeBlocked: true}) ?? null;
  const toCard = ledger?.card?.(relation.toId, {includeBlocked: true}) ?? null;
  if (fromCard && fromCard.shareScope !== 'shareable') return 'not_applicable';
  if (toCard && toCard.shareScope !== 'shareable') return 'not_applicable';
  if (fromCard && toCard && fromCard.workspaceId !== toCard.workspaceId) return 'not_applicable';
  if (workspaceId && ((fromCard && fromCard.workspaceId !== workspaceId) || (toCard && toCard.workspaceId !== workspaceId))) {
    return 'not_applicable';
  }
  if (isLocallyBlocked(ledger, relation.fromId) || isLocallyBlocked(ledger, relation.toId)) {
    return 'blocked';
  }
  return 'eligible';
}

/** Build a normalized execute command for a receipt item (from local ledger or remote-only payload). */
export function buildCommandForReceiptItem(ledger, item, workspaceId) {
  const db = getDb(ledger);
  if (item.local === 'not_applicable') {
    let payload = item.payload;
    if (!payload && db) {
      const row = db.prepare('SELECT payload_json FROM receipt_items WHERE operation_id = ?').get(item.operationId);
      if (typeof row?.payload_json === 'string' && row.payload_json.length > 0) {
        try {
          payload = JSON.parse(row.payload_json);
        } catch {
          payload = undefined;
        }
      }
    }
    if (item.action === 'link' && payload?.relation) {
      const eligibility = checkRelationEligibility(ledger, payload.relation, workspaceId);
      if (eligibility !== 'eligible') return {skip: eligibility, relation: payload.relation};
    }
    if (!payload) return {skip: 'missing_payload'};
    const relation = item.action === 'link' ? payload.relation : undefined;
    return {
      command: {
        operationId: item.operationId,
        action: item.action,
        cardId: relation ? relation.fromId : item.cardId,
        ...(item.entityId !== undefined ? {entityId: item.entityId} : {}),
        payload: projectExecutePayload(item.action, payload),
      },
      relation,
    };
  }

  const localCard = ledger.card(item.cardId, {includeBlocked: true});

  if (item.action === 'add') {
    if (!localCard) return {skip: 'missing_payload'};
    if (localCard.shareScope !== 'shareable') return {skip: 'not_applicable'};
    return {command: buildAddCommand(ledger, localCard, item.operationId)};
  }

  if (item.action === 'observe') {
    if (!localCard) return {skip: 'missing_payload'};
    if (localCard.shareScope !== 'shareable') return {skip: 'not_applicable'};
    let evidence = [];
    if (db) {
      const rows = db.prepare(`SELECT e.evidence_id, e.source_kind, e.observed_at, e.excerpt
        FROM card_evidence ce
        JOIN evidence e ON e.evidence_id = ce.evidence_id
        WHERE ce.card_id = ? AND ce.operation_id = ?
        ORDER BY ce.attached_at ASC, e.evidence_id ASC`).all(item.cardId, item.operationId);
      evidence = rows.map(row => ({
        evidenceId: row.evidence_id,
        sourceKind: row.source_kind,
        observedAt: row.observed_at,
        excerpt: row.excerpt,
      }));
    } else if (item.payload?.evidence) {
      evidence = item.payload.evidence.map(projectEvidence);
    }
    if (evidence.length === 0) return {skip: 'missing_payload'};
    return {
      command: {
        operationId: item.operationId,
        action: 'observe',
        cardId: item.cardId,
        payload: {evidence},
      },
    };
  }

  if (item.action === 'feedback') {
    if (!localCard) return {skip: 'missing_payload'};
    if (localCard.shareScope !== 'shareable') return {skip: 'not_applicable'};
    const feedback = localCard.feedbacks.find(fb => fb.feedbackId === item.entityId) ?? null;
    if (!feedback) return {skip: 'missing_payload'};
    const evidence = lookupFeedbackEvidence(ledger, localCard, feedback);
    return {
      command: {
        operationId: item.operationId,
        action: 'feedback',
        cardId: item.cardId,
        entityId: feedback.feedbackId,
        payload: {
          feedback: projectFeedback(feedback),
          evidence,
        },
      },
    };
  }

  // link
  let relation = null;
  if (db) {
    const row = item.entityId
      ? db.prepare('SELECT relation_id, from_id, to_id, description FROM relations WHERE relation_id = ?').get(item.entityId)
      : db.prepare('SELECT relation_id, from_id, to_id, description FROM relations WHERE operation_id = ?').get(item.operationId);
    if (row) {
      relation = {
        relationId: row.relation_id,
        fromId: row.from_id,
        toId: row.to_id,
        description: row.description,
      };
    }
  } else if (item.payload?.relation) {
    relation = projectRelation(item.payload.relation);
  }
  if (!relation) return {skip: 'missing_payload'};
  const eligibility = checkRelationEligibility(ledger, relation, workspaceId);
  if (eligibility !== 'eligible') return {skip: eligibility, relation};
  return {
    command: {
      operationId: item.operationId,
      action: 'link',
      cardId: relation.fromId,
      entityId: relation.relationId,
      payload: {relation},
    },
    relation,
  };
}

/**
 * Fetch all pages of remote `detail(cardId)` following `nextCursor` until `null`.
 * Treats empty pages (initial or mid-pagination) as `blocked_or_gone`.
 */
export async function fetchFullRemoteDetail(client, cardId, signal) {
  let cursor;
  const seenCursors = new Set();
  let merged = null;
  const evMap = new Map();
  const fbMap = new Map();
  const relMap = new Map();

  for (let pageNo = 0; pageNo < MAX_DETAIL_PAGES; pageNo++) {
    signal?.throwIfAborted();
    const page = await client.detail(cardId, cursor !== undefined ? {cursor} : {}, signal);
    signal?.throwIfAborted();
    if (!object(page) || !Array.isArray(page.items)) {
      return {state: 'unavailable', code: 'invalid_response', transient: true};
    }
    if (page.items.length === 0) {
      return {state: 'blocked_or_gone'};
    }
    const item = page.items.find(entry => entry?.cardId === cardId) ?? page.items[0];
    if (!object(item) || item.cardId !== cardId) {
      return {state: 'unavailable', code: 'invalid_response', transient: true};
    }
    if (!merged) {
      merged = {
        ...item,
        evidence: [],
        feedbacks: [],
        relations: [],
        hasRefutation: false,
      };
    } else if (!cardBodyMatches(merged, item)) {
      return {state: 'conflict', code: 'body_conflict'};
    }

    for (const ev of item.evidence ?? []) {
      const existing = evMap.get(ev.evidenceId);
      if (existing) {
        if (evidenceDigest(existing) !== evidenceDigest(ev)) {
          return {state: 'conflict', code: 'evidence_conflict'};
        }
        continue;
      }
      evMap.set(ev.evidenceId, ev);
    }
    for (const fb of item.feedbacks ?? []) {
      if (!fbMap.has(fb.feedbackId)) fbMap.set(fb.feedbackId, fb);
    }
    for (const rel of item.relations ?? []) {
      if (!relMap.has(rel.relationId)) relMap.set(rel.relationId, rel);
    }

    if (page.nextCursor === null || page.nextCursor === undefined) {
      if (page.incomplete === true) {
        return {state: 'incomplete', code: 'incomplete_detail', transient: true};
      }
      merged.evidence = [...evMap.values()];
      merged.feedbacks = [...fbMap.values()];
      merged.relations = [...relMap.values()];
      merged.hasRefutation = merged.feedbacks.some(fb => fb.verdict === 'refuted');
      return {state: 'ok', card: merged};
    }
    if (typeof page.nextCursor !== 'string' || seenCursors.has(page.nextCursor)) {
      return {state: 'unavailable', code: 'invalid_cursor', transient: true};
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  return {state: 'incomplete', code: 'detail_page_limit', transient: true};
}

/**
 * Merge local card and full remote card by independent entity ID (`ABC + ABD -> ABCD`).
 * Preserves local entries (including local `Evidence.ref`), filters relations targeting
 * locally blocked endpoints, and returns the exact local-only diff commands.
 */
export function mergeAndDiffCard(ledger, localCard, remoteCard) {
  if (!cardBodyMatches(localCard, remoteCard)) {
    return {conflict: true, code: 'body_conflict'};
  }

  const remoteEvMap = new Map(remoteCard.evidence.map(ev => [ev.evidenceId, ev]));
  const remoteFbIds = new Set(remoteCard.feedbacks.map(fb => fb.feedbackId));
  const remoteRelIds = new Set(remoteCard.relations.map(rel => rel.relationId));

  // Verify no same-ID evidence payload conflict before merging.
  for (const ev of localCard.evidence) {
    const remoteEv = remoteEvMap.get(ev.evidenceId);
    if (remoteEv && evidenceDigest(ev) !== evidenceDigest(remoteEv)) {
      return {conflict: true, code: 'evidence_conflict'};
    }
  }

  const mergedEvidence = localCard.evidence.map(ev => ({...ev}));
  const seenEvIds = new Set(mergedEvidence.map(ev => ev.evidenceId));
  for (const ev of remoteCard.evidence) {
    if (!seenEvIds.has(ev.evidenceId)) {
      seenEvIds.add(ev.evidenceId);
      mergedEvidence.push({...ev, ref: ev.ref ?? null});
    }
  }

  const mergedFeedbacks = localCard.feedbacks.map(fb => ({...fb}));
  const seenFbIds = new Set(mergedFeedbacks.map(fb => fb.feedbackId));
  for (const fb of remoteCard.feedbacks) {
    if (!seenFbIds.has(fb.feedbackId)) {
      seenFbIds.add(fb.feedbackId);
      mergedFeedbacks.push({...fb});
    }
  }

  const mergedRelations = [];
  const seenRelIds = new Set();
  for (const rel of [...localCard.relations, ...remoteCard.relations]) {
    if (seenRelIds.has(rel.relationId)) continue;
    const otherId = rel.fromId === localCard.cardId ? rel.toId : rel.fromId;
    if (isLocallyBlocked(ledger, otherId)) continue;
    seenRelIds.add(rel.relationId);
    mergedRelations.push({...rel});
  }

  const diffCommands = [];
  const evOpMap = lookupCardEvidenceOps(ledger, localCard.cardId);
  const missingEvByOp = new Map();
  for (const ev of localCard.evidence) {
    if (remoteEvMap.has(ev.evidenceId)) continue;
    const opId = evOpMap.get(ev.evidenceId) ?? syntheticOpId('op_obs', [localCard.cardId, ev.evidenceId]);
    let list = missingEvByOp.get(opId);
    if (!list) {
      list = [];
      missingEvByOp.set(opId, list);
    }
    list.push(projectEvidence(ev));
  }
  for (const [operationId, evidence] of missingEvByOp.entries()) {
    diffCommands.push({
      operationId,
      action: 'observe',
      cardId: localCard.cardId,
      payload: {evidence},
    });
  }

  const knownRemoteEvIds = new Set(remoteEvMap.keys());
  for (const fb of localCard.feedbacks) {
    if (remoteFbIds.has(fb.feedbackId)) continue;
    const operationId = lookupFeedbackOpId(ledger, fb.feedbackId);
    const evidence = lookupFeedbackEvidence(ledger, localCard, fb, knownRemoteEvIds);
    diffCommands.push({
      operationId,
      action: 'feedback',
      cardId: localCard.cardId,
      entityId: fb.feedbackId,
      payload: {
        feedback: projectFeedback(fb),
        evidence,
      },
    });
  }

  for (const rel of localCard.relations) {
    if (remoteRelIds.has(rel.relationId)) continue;
    if (checkRelationEligibility(ledger, rel, localCard.workspaceId) !== 'eligible') continue;
    const operationId = lookupRelationOpId(ledger, rel.relationId);
    diffCommands.push({
      operationId,
      action: 'link',
      cardId: rel.fromId,
      entityId: rel.relationId,
      payload: {relation: projectRelation(rel)},
      relation: projectRelation(rel),
    });
  }

  const merged = {
    ...localCard,
    evidence: mergedEvidence,
    feedbacks: mergedFeedbacks,
    relations: mergedRelations,
    hasRefutation: mergedFeedbacks.some(fb => fb.verdict === 'refuted'),
    ...(localCard.visibility
      ? {visibility: {...localCard.visibility, remoteSyncStatus: 'verified'}}
      : {}),
  };

  return {conflict: false, merged, diffCommands};
}

/**
 * Compute remaining append commands after backfilling a previously `missing` card
 * using its initial `add` command (excluding evidence already uploaded with `add`).
 */
export function buildPostAddDiffCommands(ledger, localCard, addCmd) {
  const addEvIds = new Set(addCmd.payload.evidence.map(ev => ev.evidenceId));
  const syntheticRemote = {
    ...projectCardBody(localCard),
    cardId: localCard.cardId,
    evidence: addCmd.payload.evidence,
    feedbacks: [],
    relations: [],
  };
  const res = mergeAndDiffCard(ledger, localCard, syntheticRemote);
  if (res.conflict) return [];
  // Filter out any evidence already included in addCmd (already covered by remoteEvMap).
  return res.diffCommands.filter(cmd => {
    if (cmd.action !== 'observe') return true;
    return cmd.payload.evidence.some(ev => !addEvIds.has(ev.evidenceId));
  });
}
