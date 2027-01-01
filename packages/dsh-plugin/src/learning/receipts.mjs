import {createHash} from 'node:crypto';
import {canonical, check, digest, exact, MemoryError, noSecrets, object, text} from '../domain.mjs';
import {MAX_ID_LENGTH, MAX_QUOTE, parseReport} from './operations.mjs';

export const ACTOR_TYPES = Object.freeze(['user', 'human', 'agent', 'review_agent', 'owner']);
export const REMOTE_STATES = Object.freeze(['not_applicable', 'committed', 'pending', 'failed', 'unknown']);
export const VISIBILITY_STATES = Object.freeze(['visible', 'blocked']);
export const REMOTE_SYNC_STATUSES = Object.freeze(['local_only', 'verified', 'pending_remote_verify']);

const MAX_SOURCE_KIND = 64;
const MAX_LOCATOR = 512;
const MAX_CODE = 128;

export function opaqueId(value, code = 'invalid_id') {
  check(
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH &&
    value.isWellFormed() &&
    !/[\s\u0000-\u001f\u007f]/u.test(value),
    code,
  );
  noSecrets(value);
  return value;
}

export function validateActor({workspaceId, actorType, actorId, recordedBy}) {
  const ws = opaqueId(workspaceId, 'invalid_id');
  check(ACTOR_TYPES.includes(actorType), 'invalid_shape');
  const id = opaqueId(actorId, 'invalid_id');
  const recorder = recordedBy === undefined ? id : opaqueId(recordedBy, 'invalid_id');
  return {workspaceId: ws, actorType, actorId: id, recordedBy: recorder};
}

export function validateCallKey(key) {
  check(object(key), 'invalid_shape');
  if (key.kind === 'foreground') {
    exact(key, ['kind', 'sessionId', 'startSeq', 'rootCallId', 'callId']);
    check(Number.isSafeInteger(key.startSeq) && key.startSeq >= 0, 'invalid_shape');
    return {
      kind: 'foreground',
      sessionId: opaqueId(key.sessionId, 'invalid_id'),
      startSeq: key.startSeq,
      rootCallId: opaqueId(key.rootCallId, 'invalid_id'),
      callId: opaqueId(key.callId, 'invalid_id'),
    };
  }
  if (key.kind === 'review') {
    exact(key, ['kind', 'taskId']);
    return {kind: 'review', taskId: opaqueId(key.taskId, 'invalid_id')};
  }
  if (key.kind === 'owner') {
    exact(key, ['kind', 'requestId']);
    return {kind: 'owner', requestId: opaqueId(key.requestId, 'invalid_id')};
  }
  throw new MemoryError('invalid_shape');
}

export function attemptKeyFor({workspaceId, actorType, actorId, key}) {
  const normalizedKey = validateCallKey(key);
  return digest(['attempt-v4', workspaceId, actorType, actorId, normalizedKey]);
}

export function operationIdFor(attemptKey, seqIndex) {
  check(Number.isSafeInteger(seqIndex) && seqIndex >= 0, 'invalid_shape');
  const hash = createHash('sha256').update(canonical([attemptKey, seqIndex])).digest('hex');
  return `op_${hash.slice(0, 32)}`;
}

function nullableSafeInt(value, code = 'invalid_evidence') {
  if (value === undefined || value === null) return null;
  check(Number.isSafeInteger(value) && value >= 0, code);
  return value;
}

function nullableId(value, code = 'invalid_source') {
  if (value === undefined || value === null) return null;
  return opaqueId(value, code);
}

export function validateOrigin(origin, fallbackWorkspaceId) {
  if (origin === undefined || origin === null) return null;
  check(object(origin), 'invalid_source');
  exact(origin, [
    'workspaceId',
    'sessionId',
    'turn',
    'startSeq',
    'throughSeq',
    'seq',
    'role',
    'toolCallId',
    'toolName',
    'ordinal',
    'textDigest',
    'locator',
  ]);
  const expectedWorkspaceId = opaqueId(fallbackWorkspaceId, 'invalid_id');
  const workspaceId = origin.workspaceId === undefined
    ? expectedWorkspaceId
    : opaqueId(origin.workspaceId, 'invalid_id');
  check(workspaceId === expectedWorkspaceId, 'invalid_source');
  const role = origin.role === undefined || origin.role === null ? null : origin.role;
  check(role === null || ['user', 'assistant', 'tool', 'owner'].includes(role), 'invalid_source');
  const toolName = origin.toolName === undefined || origin.toolName === null ? null : text(origin.toolName, MAX_ID_LENGTH);
  if (toolName !== null) noSecrets(toolName);
  const locator = origin.locator === undefined || origin.locator === null ? null : text(origin.locator, MAX_LOCATOR);
  if (locator !== null) noSecrets(locator);
  const textDigest = origin.textDigest === undefined || origin.textDigest === null ? null : origin.textDigest;
  check(textDigest === null || (typeof textDigest === 'string' && /^[a-f0-9]{64}$/u.test(textDigest)), 'invalid_source');
  const ordinal = origin.ordinal === undefined || origin.ordinal === null ? null : origin.ordinal;
  check(ordinal === null || (Number.isSafeInteger(ordinal) && ordinal >= 1), 'invalid_source');

  const normalized = {
    workspaceId,
    sessionId: nullableId(origin.sessionId),
    turn: nullableSafeInt(origin.turn, 'invalid_source'),
    startSeq: nullableSafeInt(origin.startSeq, 'invalid_source'),
    throughSeq: nullableSafeInt(origin.throughSeq, 'invalid_source'),
    seq: nullableSafeInt(origin.seq, 'invalid_source'),
    role,
    toolCallId: nullableId(origin.toolCallId),
    toolName,
    ordinal,
    textDigest,
    locator,
  };
  const {throughSeq: _mutableThroughSeq, ...stableOrigin} = normalized;
  return {
    ...normalized,
    originDigest: digest(stableOrigin),
  };
}

export function validateResolvedEvidence(raw, fallbackWorkspaceId) {
  check(object(raw), 'invalid_evidence');
  exact(raw, ['evidenceId', 'sourceKind', 'observedAt', 'excerpt', 'origin', 'ref']);
  const evidenceId = opaqueId(raw.evidenceId, 'invalid_evidence');
  check(typeof raw.sourceKind === 'string' && raw.sourceKind.length > 0 && raw.sourceKind.length <= MAX_SOURCE_KIND, 'invalid_evidence');
  check(raw.sourceKind.isWellFormed() && !/[\s\u0000-\u001f\u007f]/u.test(raw.sourceKind), 'invalid_evidence');
  noSecrets(raw.sourceKind);
  const observedAt = nullableSafeInt(raw.observedAt, 'invalid_evidence');
  const excerpt = text(raw.excerpt, MAX_QUOTE);
  check(excerpt.isWellFormed(), 'invalid_evidence');
  noSecrets(excerpt);
  const origin = validateOrigin(raw.origin, fallbackWorkspaceId);
  const publicPayload = {sourceKind: raw.sourceKind, observedAt, excerpt};
  return {
    evidenceId,
    ...publicPayload,
    payloadDigest: digest(publicPayload),
    origin,
  };
}

function buildEvidenceLookup(rawEvidence) {
  const map = new Map();
  if (rawEvidence === undefined || rawEvidence === null) return map;
  if (rawEvidence instanceof Map) {
    for (const [k, v] of rawEvidence.entries()) map.set(k, v);
    return map;
  }
  if (Array.isArray(rawEvidence)) {
    for (const item of rawEvidence) {
      check(object(item) && typeof item.evidenceId === 'string', 'invalid_evidence');
      map.set(item.evidenceId, item);
    }
    return map;
  }
  check(object(rawEvidence), 'invalid_evidence');
  for (const [k, v] of Object.entries(rawEvidence)) map.set(k, v);
  return map;
}

function resolveRefKey(ref) {
  return typeof ref === 'string' ? ref : canonical(ref);
}

export function validateStats(stats) {
  check(object(stats), 'invalid_shape');
  const countFields = ['modelCalls', 'toolCalls', 'elapsedMs', 'reviewedWrites', 'added', 'observed', 'feedbacks', 'relations'];
  const nullableCountFields = ['inputTokens', 'outputTokens'];
  exact(stats, [...countFields, ...nullableCountFields]);
  const normalized = {};
  for (const field of countFields) {
    check(Number.isSafeInteger(stats[field]) && stats[field] >= 0, 'invalid_shape');
    normalized[field] = stats[field];
  }
  for (const field of nullableCountFields) {
    const val = stats[field];
    check(val === null || (Number.isSafeInteger(val) && val >= 0), 'invalid_shape');
    normalized[field] = val;
  }
  return normalized;
}

export function validateSettle(settle) {
  if (settle === undefined || settle === null) return null;
  check(object(settle), 'invalid_shape');
  const taskObj = settle.task ?? settle;
  check(object(taskObj), 'invalid_shape');
  const taskId = opaqueId(taskObj.taskId, 'stale_fence');
  const fence = opaqueId(taskObj.fence, 'stale_fence');
  const stats = validateStats(settle.stats);
  return {taskId, fence, stats};
}

function normalizeRemoteRefs(remoteRefs) {
  if (remoteRefs === undefined || remoteRefs === null) return {};
  check(object(remoteRefs), 'invalid_ref');
  const out = {};
  for (const [cardId, meta] of Object.entries(remoteRefs)) {
    const cleanId = opaqueId(cardId, 'invalid_ref');
    check(object(meta), 'invalid_ref');
    exact(meta, ['domain', 'shareScope']);
    check(meta.domain === 'team', 'invalid_ref');
    check(meta.shareScope === 'personal' || meta.shareScope === 'shareable', 'invalid_share_scope');
    out[cleanId] = {domain: 'team', shareScope: meta.shareScope};
  }
  return out;
}

function normalizeFeedbackMeta(feedbackMeta, opCount) {
  if (feedbackMeta === undefined || feedbackMeta === null) return {};
  check(object(feedbackMeta), 'invalid_shape');
  const out = {};
  for (const [indexKey, meta] of Object.entries(feedbackMeta)) {
    const index = Number(indexKey);
    check(Number.isSafeInteger(index) && index >= 0 && index < opCount, 'invalid_shape');
    check(object(meta), 'invalid_shape');
    exact(meta, ['actorType', 'actorId', 'evaluatedAt']);
    const entry = {};
    if (meta.actorType !== undefined) {
      check(ACTOR_TYPES.includes(meta.actorType), 'invalid_shape');
      entry.actorType = meta.actorType;
    }
    if (meta.actorId !== undefined) entry.actorId = opaqueId(meta.actorId, 'invalid_id');
    if (meta.evaluatedAt !== undefined) entry.evaluatedAt = nullableSafeInt(meta.evaluatedAt, 'invalid_shape');
    out[index] = entry;
  }
  return out;
}

/**
 * Validate and normalize a ResolvedBatch through F1's parseReport while separating
 * verified evidence objects and local origin coordinates from model-facing Report fields.
 */
export function resolveBatch(batch) {
  check(object(batch), 'invalid_shape');
  exact(batch, [
    'workspaceId',
    'actorType',
    'actorId',
    'recordedBy',
    'key',
    'report',
    'operations',
    'summary',
    'knownRefs',
    'evidence',
    'opEvidence',
    'feedbackMeta',
    'linkEvidence',
    'remoteRefs',
    'settle',
  ]);
  const actor = validateActor(batch);
  const key = validateCallKey(batch.key);
  check((batch.report !== undefined) !== (batch.operations !== undefined), 'invalid_shape');

  const lookup = buildEvidenceLookup(batch.evidence);
  const inlineOpEvidence = [];
  let reportInput;
  if (batch.report !== undefined) {
    reportInput = batch.report;
  } else {
    check(Array.isArray(batch.operations), 'invalid_shape');
    const ops = batch.operations.map((op, i) => {
      check(object(op), 'invalid_shape');
      if (!Array.isArray(op.evidence)) return op;
      const converted = op.evidence.map((item, j) => {
        if (typeof item === 'object' && item !== null && Object.hasOwn(item, 'evidenceId')) {
          const validated = validateResolvedEvidence(item, actor.workspaceId);
          inlineOpEvidence[i] ??= [];
          inlineOpEvidence[i][j] = validated;
          return validated.evidenceId;
        }
        return item;
      });
      return {...op, evidence: converted};
    });
    reportInput = {
      operations: ops,
      summary: batch.summary === undefined ? 'Resolved batch.' : batch.summary,
    };
  }

  const parsed = parseReport(reportInput, {knownRefs: batch.knownRefs});
  const opEvidence = parsed.operations.map((op, i) => {
    if (op.action === 'link') return [];
    const positional = batch.opEvidence?.[i];
    if (positional !== undefined) {
      check(Array.isArray(positional) && positional.length === op.evidence.length, 'invalid_evidence');
      return positional.map(item => validateResolvedEvidence(item, actor.workspaceId));
    }
    return op.evidence.map((ref, j) => {
      if (inlineOpEvidence[i]?.[j] !== undefined) return inlineOpEvidence[i][j];
      const found = lookup.get(resolveRefKey(ref)) ?? (typeof ref === 'string' ? lookup.get(ref) : undefined);
      check(found !== undefined, 'invalid_evidence');
      return validateResolvedEvidence(found, actor.workspaceId);
    });
  });

  // Deduplicate identical evidence within a single operation while rejecting same-ID payload conflicts.
  const dedupedOpEvidence = opEvidence.map(list => {
    const seen = new Map();
    const out = [];
    for (const ev of list) {
      const prior = seen.get(ev.evidenceId);
      if (prior) {
        check(prior.payloadDigest === ev.payloadDigest, 'evidence_conflict');
        check((prior.origin?.originDigest ?? null) === (ev.origin?.originDigest ?? null), 'origin_conflict');
        if (prior.origin && ev.origin) {
          if (prior.origin.throughSeq !== null && ev.origin.throughSeq !== null) {
            check(prior.origin.throughSeq === ev.origin.throughSeq, 'origin_conflict');
          } else if (prior.origin.throughSeq === null && ev.origin.throughSeq !== null) {
            prior.origin.throughSeq = ev.origin.throughSeq;
          }
        }
        continue;
      }
      seen.set(ev.evidenceId, ev);
      out.push(ev);
    }
    return out;
  });

  const remoteRefs = normalizeRemoteRefs(batch.remoteRefs);
  const feedbackMeta = normalizeFeedbackMeta(batch.feedbackMeta, parsed.operations.length);
  const linkEvidence = {};
  if (batch.linkEvidence !== undefined && batch.linkEvidence !== null) {
    check(object(batch.linkEvidence), 'invalid_evidence');
    for (const [indexKey, list] of Object.entries(batch.linkEvidence)) {
      const index = Number(indexKey);
      check(Number.isSafeInteger(index) && index >= 0 && index < parsed.operations.length, 'invalid_evidence');
      check(Array.isArray(list), 'invalid_evidence');
      linkEvidence[index] = list.map(item => validateResolvedEvidence(item, actor.workspaceId));
    }
  }
  const settle = validateSettle(batch.settle);
  const attemptKey = attemptKeyFor({...actor, key});

  const payloadHash = digest({
    actor,
    key,
    operations: parsed.operations,
    summary: parsed.summary,
    opEvidence: dedupedOpEvidence.map(list => list.map(ev => ({
      evidenceId: ev.evidenceId,
      payloadDigest: ev.payloadDigest,
      originDigest: ev.origin?.originDigest ?? null,
    }))),
    feedbackMeta,
    linkEvidence: Object.fromEntries(
      Object.entries(linkEvidence).map(([k, list]) => [k, list.map(ev => ({
        evidenceId: ev.evidenceId,
        payloadDigest: ev.payloadDigest,
        originDigest: ev.origin?.originDigest ?? null,
      }))]),
    ),
    remoteRefs,
    settle,
  });

  return {
    actor,
    key,
    attemptKey,
    payloadHash,
    operations: parsed.operations,
    summary: parsed.summary,
    opEvidence: dedupedOpEvidence,
    feedbackMeta,
    linkEvidence,
    remoteRefs,
    settle,
  };
}

export function validateRemoteCode(code) {
  if (code === undefined || code === null) return null;
  check(typeof code === 'string' && code.length > 0 && code.length <= MAX_CODE && !/[\s\u0000-\u001f\u007f]/u.test(code), 'invalid_shape');
  noSecrets(code);
  return code;
}

export function formatItemReceipt(row) {
  const item = {
    operationId: row.operation_id,
    action: row.action,
    cardId: row.card_id,
    revision: row.revision,
    shareScope: row.share_scope,
    local: row.local_state,
    remote: row.remote_state,
  };
  if (row.entity_id !== null && row.entity_id !== undefined) item.entityId = row.entity_id;
  if (row.code !== null && row.code !== undefined) item.code = row.code;
  return item;
}
