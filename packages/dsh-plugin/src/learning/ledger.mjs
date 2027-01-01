import {randomUUID} from 'node:crypto';
import {isAbsolute, join, resolve} from 'node:path';
import {canonical, check, digest, MemoryError, noSecrets, object, text} from '../domain.mjs';
import {LOCAL_LIBRARY_FILES, openLocalDatabase, requireLocalWal, stampLocalWrite} from '../local-storage.mjs';
import {cardText} from '../local-embedding.mjs';
import {signOriginToken} from '../origin.mjs';
import {rankLexical} from '../retrieval.mjs';
import {learningSourceTimeOf} from '../source-time.mjs';
import {CardVectorIndex, fingerprint, prepareTextVector} from '../vector-index.mjs';
import {openFormat} from './format.mjs';
import {projectExecutePayload} from './reconcile.mjs';
import {
  attemptKeyFor,
  formatItemReceipt,
  opaqueId,
  operationIdFor,
  REMOTE_STATES,
  REMOTE_SYNC_STATUSES,
  resolveBatch,
  validateActor,
  validateCallKey,
  validateRemoteCode,
  VISIBILITY_STATES,
} from './receipts.mjs';
import {initLearningSchema} from './schema.mjs';

function normalizeDir(dir) {
  check(typeof dir === 'string' && isAbsolute(dir), 'absolute_data_dir_required');
  return resolve(dir);
}

function nowMs(clock) {
  const value = clock();
  check(Number.isSafeInteger(value) && value >= 0, 'invalid_clock');
  return value;
}

function cardBodyDigest(fields) {
  return digest({
    workspaceId: fields.workspaceId,
    shareScope: fields.shareScope,
    kind: fields.kind,
    title: fields.title,
    content: fields.content,
    applicability: fields.applicability,
    pitfall: fields.pitfall ?? null,
    sourceType: fields.sourceType,
  });
}

function deriveActionName(operations) {
  if (operations.length === 0) return 'empty';
  if (operations.length === 1) return operations[0].action;
  return 'batch';
}

function refCardId(ref) {
  return typeof ref === 'string' ? ref : ref.cardId;
}

function refDomain(ref) {
  return typeof ref === 'string' ? undefined : ref.domain;
}

/**
 * Open the v4 personal learning ledger inside `dir`.
 * Always calls F1's openFormat(dir, 'personal') before touching any SQLite file.
 */
export function openLedger({dir, clock = Date.now, embedding} = {}) {
  const root = normalizeDir(dir);
  const readClock = typeof clock === 'function' ? clock : () => clock.now();
  openFormat(root, 'personal');

  const dbPath = join(root, LOCAL_LIBRARY_FILES.personal);
  const db = openLocalDatabase(dbPath, 'personal');
  let originKey;
  let vectors;
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    requireLocalWal(db);
    db.exec('BEGIN IMMEDIATE');
    originKey = initLearningSchema(db);
    vectors = new CardVectorIndex(db);
    stampLocalWrite(db);
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
    throw error;
  }

  function runTx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(db);
      check(!result?.then, 'async_transaction_forbidden');
      stampLocalWrite(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  function visibilityRow(cardId) {
    return db.prepare('SELECT * FROM visibility WHERE card_id = ?').get(cardId) ?? null;
  }

  function isBlocked(cardId) {
    return visibilityRow(cardId)?.state === 'blocked';
  }

  function insertVisibilityRow({cardId, workspaceId, state, stateVersion, updatedBy, updatedAt, reason, remoteSyncStatus}) {
    db.prepare(`INSERT INTO visibility(card_id, workspace_id, state, state_version, updated_by, updated_at, reason, remote_sync_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(card_id) DO UPDATE SET
        workspace_id = excluded.workspace_id,
        state = excluded.state,
        state_version = excluded.state_version,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at,
        reason = excluded.reason,
        remote_sync_status = excluded.remote_sync_status`)
      .run(cardId, workspaceId, state, stateVersion, updatedBy, updatedAt, reason ?? null, remoteSyncStatus);
    db.prepare(`INSERT INTO visibility_audit(card_id, workspace_id, state, state_version, updated_by, updated_at, reason, remote_sync_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(cardId, workspaceId, state, stateVersion, updatedBy, updatedAt, reason ?? null, remoteSyncStatus);
    return {
      cardId,
      workspaceId,
      state,
      stateVersion,
      updatedBy,
      updatedAt,
      reason: reason ?? null,
      remoteSyncStatus,
    };
  }

  function storeEvidence(ev, workspaceId) {
    const inserted = db.prepare(`INSERT OR IGNORE INTO evidence(evidence_id, workspace_id, source_kind, observed_at, excerpt, payload_digest)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(ev.evidenceId, workspaceId, ev.sourceKind, ev.observedAt, ev.excerpt, ev.payloadDigest);
    const existing = db.prepare('SELECT workspace_id, payload_digest FROM evidence WHERE evidence_id = ?').get(ev.evidenceId);
    check(existing?.workspace_id === workspaceId, 'evidence_conflict');
    check(existing?.payload_digest === ev.payloadDigest, 'evidence_conflict');

    const existingOrigin = db.prepare('SELECT workspace_id, origin_digest FROM evidence_origins WHERE evidence_id = ?').get(ev.evidenceId);
    if (inserted.changes === 0) {
      check(Boolean(existingOrigin) === Boolean(ev.origin), 'origin_conflict');
    }

    if (ev.origin) {
      check(ev.origin.workspaceId === workspaceId, 'invalid_source');
      const sourceRef = signOriginToken(originKey, [
        'evidence-origin-v4',
        ev.evidenceId,
        ev.origin.workspaceId,
        ev.origin.sessionId,
        ev.origin.turn,
        ev.origin.seq,
        ev.origin.textDigest,
      ]);
      db.prepare(`INSERT OR IGNORE INTO evidence_origins(
        evidence_id, workspace_id, session_id, turn, start_seq, through_seq, seq,
        role, tool_call_id, tool_name, ordinal, text_digest, locator, origin_digest, source_ref
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          ev.evidenceId,
          ev.origin.workspaceId,
          ev.origin.sessionId,
          ev.origin.turn,
          ev.origin.startSeq,
          ev.origin.throughSeq,
          ev.origin.seq,
          ev.origin.role,
          ev.origin.toolCallId,
          ev.origin.toolName,
          ev.origin.ordinal,
          ev.origin.textDigest,
          ev.origin.locator,
          ev.origin.originDigest,
          sourceRef,
        );
      const savedOrigin = db.prepare('SELECT workspace_id, origin_digest, through_seq FROM evidence_origins WHERE evidence_id = ?').get(ev.evidenceId);
      check(savedOrigin?.workspace_id === workspaceId && savedOrigin?.origin_digest === ev.origin.originDigest, 'origin_conflict');
      if (savedOrigin.through_seq === null && ev.origin.throughSeq !== null) {
        db.prepare('UPDATE evidence_origins SET through_seq = ? WHERE evidence_id = ?').run(ev.origin.throughSeq, ev.evidenceId);
      } else if (savedOrigin.through_seq !== null && ev.origin.throughSeq !== null) {
        check(savedOrigin.through_seq === ev.origin.throughSeq, 'origin_conflict');
      }
    }
  }

  function relationRowToView(row) {
    return {
      relationId: row.relation_id,
      fromId: row.from_id,
      toId: row.to_id,
      description: row.description,
      actorId: row.actor_id,
      recordedAt: row.recorded_at,
    };
  }

  function getRelationsFor(cardId, {includeBlocked = false} = {}) {
    opaqueId(cardId, 'invalid_ref');
    if (!includeBlocked && isBlocked(cardId)) return [];
    const rows = db.prepare(`SELECT * FROM relations
      WHERE from_id = ? OR to_id = ?
      ORDER BY recorded_at ASC, relation_id ASC`).all(cardId, cardId);
    const out = [];
    for (const row of rows) {
      if (!includeBlocked && (isBlocked(row.from_id) || isBlocked(row.to_id))) continue;
      out.push(relationRowToView(row));
    }
    return out;
  }

  function hydrateEvidenceRows(cardId, workspaceId) {
    const rows = db.prepare(`SELECT e.evidence_id, e.source_kind, e.observed_at, e.excerpt, o.source_ref
      FROM card_evidence ce
      JOIN evidence e ON e.evidence_id = ce.evidence_id AND e.workspace_id = ?
      LEFT JOIN evidence_origins o ON o.evidence_id = e.evidence_id AND o.workspace_id = e.workspace_id
      WHERE ce.card_id = ?
      ORDER BY ce.attached_at ASC, e.evidence_id ASC`).all(workspaceId, cardId);
    return rows.map(row => ({
      evidenceId: row.evidence_id,
      sourceKind: row.source_kind,
      observedAt: row.observed_at,
      excerpt: row.excerpt,
      ref: row.source_ref ?? null,
    }));
  }

  function hydrateFeedbackRows(cardId) {
    const rows = db.prepare(`SELECT * FROM feedbacks
      WHERE card_id = ?
      ORDER BY recorded_at ASC, feedback_id ASC`).all(cardId);
    const findEvidenceIds = db.prepare(`SELECT evidence_id FROM feedback_evidence
      WHERE feedback_id = ?
      ORDER BY ord ASC`);
    return rows.map(row => ({
      feedbackId: row.feedback_id,
      cardId: row.card_id,
      actorType: row.actor_type,
      actorId: row.actor_id,
      recordedBy: row.recorded_by,
      evaluatedAt: row.evaluated_at,
      recordedAt: row.recorded_at,
      basis: row.basis,
      verdict: row.verdict,
      comment: row.comment,
      evidenceIds: findEvidenceIds.all(row.feedback_id).map(r => r.evidence_id),
    }));
  }

  function hydrateCardRow(row, {includeBlocked = false} = {}) {
    if (!row) return null;
    const vis = visibilityRow(row.card_id);
    if (!includeBlocked && vis?.state === 'blocked') return null;
    const feedbacks = hydrateFeedbackRows(row.card_id);
    const view = {
      cardId: row.card_id,
      workspaceId: row.workspace_id,
      revision: row.revision,
      contentRevision: row.content_revision,
      shareScope: row.share_scope,
      kind: row.kind,
      title: row.title,
      content: row.content,
      applicability: row.applicability,
      sourceType: row.source_type,
      actorType: row.actor_type,
      actorId: row.actor_id,
      createdAt: row.created_at,
      isMine: row.is_mine === 1,
      firstSourceAt: row.first_source_at,
      lastSourceAt: row.last_source_at,
      sourceTime: JSON.parse(row.source_time_json),
      evidence: hydrateEvidenceRows(row.card_id, row.workspace_id),
      feedbacks,
      relations: getRelationsFor(row.card_id, {includeBlocked}),
      hasRefutation: feedbacks.some(fb => fb.verdict === 'refuted'),
      visibility: vis ? {
        state: vis.state,
        stateVersion: vis.state_version,
        updatedBy: vis.updated_by,
        updatedAt: vis.updated_at,
        reason: vis.reason,
        remoteSyncStatus: vis.remote_sync_status,
      } : {
        state: 'visible',
        stateVersion: 0,
        updatedBy: row.actor_id,
        updatedAt: row.created_at,
        reason: null,
        remoteSyncStatus: row.share_scope === 'personal' ? 'local_only' : 'pending_remote_verify',
      },
    };
    if (row.pitfall_json !== null) view.pitfall = JSON.parse(row.pitfall_json);
    return view;
  }

  function card(cardId, {includeBlocked = false, workspaceId} = {}) {
    opaqueId(cardId, 'invalid_ref');
    const row = db.prepare('SELECT * FROM cards WHERE card_id = ?').get(cardId);
    if (!row) return null;
    if (workspaceId !== undefined && row.workspace_id !== workspaceId) return null;
    return hydrateCardRow(row, {includeBlocked});
  }

  // Only the creation receipt identifies how a card originated. Later feedback can
  // belong to a different task and must never change that attribution.
  function originKind(cardId, workspaceId) {
    const row = db.prepare(`SELECT a.key_kind, t.trigger FROM receipt_items i
      JOIN attempts a ON a.attempt_key = i.attempt_key
      LEFT JOIN tasks t ON t.task_id = a.task_id AND t.workspace_id = a.workspace_id
      WHERE i.card_id = ? AND i.action = 'add' AND a.workspace_id = ? LIMIT 1`).get(cardId, workspaceId);
    return row?.key_kind === 'review' ? row.trigger ?? 'review' : row?.key_kind;
  }

  function listCards(workspaceId, {includeBlocked = false, shareScope, limit, cursor} = {}) {
    opaqueId(workspaceId, 'invalid_id');
    if (shareScope !== undefined) check(shareScope === 'personal' || shareScope === 'shareable', 'invalid_share_scope');
    if (limit !== undefined) check(Number.isInteger(limit) && limit >= 1 && limit <= 500, 'invalid_limit');
    if (cursor !== undefined) check(typeof cursor === 'string', 'invalid_cursor');

    const rows = db.prepare(`SELECT * FROM cards
      WHERE workspace_id = ?
      ${shareScope ? 'AND share_scope = ?' : ''}
      ${cursor !== undefined ? 'AND card_id > ?' : ''}
      ORDER BY card_id ASC`)
      .all(workspaceId, ...(shareScope ? [shareScope] : []), ...(cursor !== undefined ? [cursor] : []));
    const out = [];
    for (const row of rows) {
      const hydrated = hydrateCardRow(row, {includeBlocked});
      if (!hydrated) continue;
      out.push(hydrated);
      if (limit !== undefined && out.length >= limit) break;
    }
    return out;
  }

  function formatAttemptRow(row, {filterBlocked = false} = {}) {
    const key = JSON.parse(row.key_json);
    const rawItems = db.prepare(`SELECT * FROM receipt_items
      WHERE attempt_key = ?
      ORDER BY seq_index ASC`).all(row.attempt_key);
    const items = [];
    const seenCardIds = new Set();
    const cards = [];

    for (const item of rawItems) {
      if (filterBlocked) {
        if (isBlocked(item.card_id)) continue;
        if (item.action === 'link' && item.entity_id) {
          const rel = db.prepare('SELECT from_id, to_id FROM relations WHERE relation_id = ?').get(item.entity_id);
          if (rel && (isBlocked(rel.from_id) || isBlocked(rel.to_id))) continue;
        }
      }
      items.push(formatItemReceipt(item));
      if (!seenCardIds.has(item.card_id)) {
        const view = card(item.card_id, {includeBlocked: !filterBlocked});
        if (view) {
          seenCardIds.add(item.card_id);
          cards.push(view);
        }
      }
    }

    const attempt = {
      key,
      action: row.action,
      state: row.state,
      items,
      cards,
    };
    if (row.code !== null && row.code !== undefined) attempt.code = row.code;
    return attempt;
  }

  function resolveAttemptRow(keyOrAttemptKey, scope) {
    if (typeof keyOrAttemptKey === 'string') {
      return db.prepare('SELECT * FROM attempts WHERE attempt_key = ?').get(keyOrAttemptKey) ?? null;
    }
    const normalizedKey = validateCallKey(keyOrAttemptKey);
    if (scope !== undefined) {
      const actor = validateActor(scope);
      const attemptKey = attemptKeyFor({...actor, key: normalizedKey});
      return db.prepare('SELECT * FROM attempts WHERE attempt_key = ?').get(attemptKey) ?? null;
    }
    const matches = db.prepare('SELECT * FROM attempts WHERE key_json = ?').all(canonical(normalizedKey));
    if (matches.length === 0) return null;
    check(matches.length === 1, 'ambiguous_ref');
    return matches[0];
  }

  function attempt(keyOrAttemptKey, scope, options = {}) {
    const row = resolveAttemptRow(keyOrAttemptKey, scope);
    if (!row) return null;
    return formatAttemptRow(row, {filterBlocked: Boolean(options.filterBlocked)});
  }

  function noteAttempt({workspaceId, actorType, actorId, key, action}) {
    const actor = validateActor({workspaceId, actorType, actorId});
    const normalizedKey = validateCallKey(key);
    check(typeof action === 'string' && action.length > 0 && action.length <= 64, 'invalid_shape');
    noSecrets(action);
    const attemptKey = attemptKeyFor({...actor, key: normalizedKey});
    const now = nowMs(readClock);
    runTx(() => {
      db.prepare(`INSERT OR IGNORE INTO attempts(
        attempt_key, workspace_id, actor_type, actor_id, key_kind, key_json,
        session_id, start_seq, task_id, request_id, action, state, code, payload_hash, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'started', NULL, NULL, ?, ?)`)
        .run(
          attemptKey,
          actor.workspaceId,
          actor.actorType,
          actor.actorId,
          normalizedKey.kind,
          canonical(normalizedKey),
          normalizedKey.kind === 'foreground' ? normalizedKey.sessionId : null,
          normalizedKey.kind === 'foreground' ? normalizedKey.startSeq : null,
          normalizedKey.kind === 'review' ? normalizedKey.taskId : null,
          normalizedKey.kind === 'owner' ? normalizedKey.requestId : null,
          action,
          now,
          now,
        );
    });
    return attempt(attemptKey);
  }

  function failAttempt({workspaceId, actorType, actorId, key, action = 'unknown', code}) {
    const actor = validateActor({workspaceId, actorType, actorId});
    const normalizedKey = validateCallKey(key);
    const cleanCode = validateRemoteCode(code);
    check(cleanCode !== null, 'invalid_shape');
    check(typeof action === 'string' && action.length > 0 && action.length <= 64, 'invalid_shape');
    noSecrets(action);
    const attemptKey = attemptKeyFor({...actor, key: normalizedKey});
    const now = nowMs(readClock);
    runTx(() => {
      // Never overwrite an already-committed attempt (cancel-after-commit safety).
      db.prepare(`INSERT INTO attempts(
        attempt_key, workspace_id, actor_type, actor_id, key_kind, key_json,
        session_id, start_seq, task_id, request_id, action, state, code, payload_hash, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?, NULL, ?, ?)
      ON CONFLICT(attempt_key) DO UPDATE SET
        state = 'failed',
        code = excluded.code,
        updated_at = excluded.updated_at
      WHERE attempts.state != 'committed'`)
        .run(
          attemptKey,
          actor.workspaceId,
          actor.actorType,
          actor.actorId,
          normalizedKey.kind,
          canonical(normalizedKey),
          normalizedKey.kind === 'foreground' ? normalizedKey.sessionId : null,
          normalizedKey.kind === 'foreground' ? normalizedKey.startSeq : null,
          normalizedKey.kind === 'review' ? normalizedKey.taskId : null,
          normalizedKey.kind === 'owner' ? normalizedKey.requestId : null,
          action,
          cleanCode,
          now,
          now,
        );
    });
    return attempt(attemptKey);
  }

  function resolveTarget(ref, aliasMap, workspaceId, remoteRefs, {allowRemote = false, submitDetail} = {}) {
    const failNotFound = () => {
      const err = new MemoryError('not_found');
      if (submitDetail) err.submitDetail = submitDetail;
      throw err;
    };
    const domain = refDomain(ref);
    const rawId = refCardId(ref);
    if (domain === undefined && aliasMap.has(rawId)) {
      return aliasMap.get(rawId);
    }
    const localRow = db.prepare('SELECT card_id, workspace_id, share_scope, revision FROM cards WHERE card_id = ?').get(rawId);
    if (localRow) {
      if (localRow.workspace_id !== workspaceId) failNotFound();
      if (domain === 'team' && localRow.share_scope !== 'shareable') failNotFound();
      check(!isBlocked(localRow.card_id), 'blocked');
      return {
        cardId: localRow.card_id,
        shareScope: localRow.share_scope,
        revision: localRow.revision,
        domain: domain ?? 'personal',
        isLocal: true,
      };
    }
    if (allowRemote && domain === 'team' && Object.hasOwn(remoteRefs, rawId)) {
      check(!isBlocked(rawId), 'blocked');
      return {
        cardId: rawId,
        shareScope: remoteRefs[rawId].shareScope,
        revision: 0,
        domain: 'team',
        isLocal: false,
      };
    }
    failNotFound();
  }

  async function prepare(batch, signal) {
    check(!db.isTransaction, 'async_in_transaction');
    signal?.throwIfAborted();
    const resolved = resolveBatch(batch);
    const tokens = new Map();
    if (!embedding) return tokens;
    for (let i = 0; i < resolved.operations.length; i++) {
      const op = resolved.operations[i];
      if (op.action !== 'add') continue;
      signal?.throwIfAborted();
      tokens.set(i, await prepareTextVector(cardText(op), embedding, signal));
    }
    return tokens;
  }

  function commit(batch, options = {}) {
    const resolved = resolveBatch(batch);
    const {actor, key, attemptKey, payloadHash, operations, opEvidence, feedbackMeta, linkEvidence, remoteRefs, settle} = resolved;
    const preparedMap = options.prepared instanceof Map
      ? options.prepared
      : object(options.prepared)
        ? new Map(Object.entries(options.prepared).map(([k, v]) => [Number(k), v]))
        : new Map();
    const now = nowMs(readClock);

    return runTx(() => {
      // 1. Check existing committed receipt FIRST before entity/version/settle checks.
      const existingReceipt = db.prepare('SELECT payload_hash, request_hash, receipt_json FROM receipts WHERE attempt_key = ?').get(attemptKey);
      if (existingReceipt) {
        if (typeof options.requestHash === 'string' && existingReceipt.request_hash !== null) {
          check(existingReceipt.request_hash === options.requestHash, 'idempotency_conflict');
        } else {
          check(existingReceipt.payload_hash === payloadHash, 'idempotency_conflict');
        }
        return {...JSON.parse(existingReceipt.receipt_json), replayed: true};
      }

      // 2. Verify task fence inside the same transaction before applying writes.
      if (settle) {
        const taskRow = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(settle.taskId);
        check(
          taskRow &&
          taskRow.workspace_id === actor.workspaceId &&
          (options.sessionId === undefined || taskRow.session_id === options.sessionId) &&
          taskRow.fence === settle.fence &&
          taskRow.state === 'running' &&
          now < taskRow.deadline_at,
          'stale_fence',
        );
      }

      const aliasMap = new Map();
      const items = [];
      const returnedItems = [];
      const receiptItemRows = [];

      for (let i = 0; i < operations.length; i++) {
        const op = operations[i];
        const operationId = operationIdFor(attemptKey, i);
        const evList = opEvidence[i];

        if (op.action === 'add') {
          const cardId = randomUUID();
          const {firstSourceAt, lastSourceAt, sourceTime} = learningSourceTimeOf(evList);
          const pitfallJson = op.pitfall ? canonical(op.pitfall) : null;
          const bodyDigest = cardBodyDigest({
            workspaceId: actor.workspaceId,
            shareScope: op.shareScope,
            kind: op.kind,
            title: op.title,
            content: op.content,
            applicability: op.applicability,
            pitfall: op.pitfall,
            sourceType: op.sourceType,
          });
          const remoteSyncStatus = op.shareScope === 'personal' ? 'local_only' : 'pending_remote_verify';

          db.prepare(`INSERT INTO cards(
            card_id, workspace_id, share_scope, kind, title, content, applicability, pitfall_json,
            source_type, actor_type, actor_id, created_at, content_revision, revision,
            first_source_at, last_source_at, source_time_json, body_digest, is_mine
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, 1)`)
            .run(
              cardId,
              actor.workspaceId,
              op.shareScope,
              op.kind,
              op.title,
              op.content,
              op.applicability,
              pitfallJson,
              op.sourceType,
              actor.actorType,
              actor.actorId,
              now,
              firstSourceAt,
              lastSourceAt,
              canonical(sourceTime),
              bodyDigest,
            );

          for (const ev of evList) {
            storeEvidence(ev, actor.workspaceId);
            db.prepare(`INSERT OR IGNORE INTO card_evidence(
              card_id, evidence_id, attached_by_type, attached_by_id, attached_at, operation_id
            ) VALUES (?, ?, ?, ?, ?, ?)`)
              .run(cardId, ev.evidenceId, actor.actorType, actor.actorId, now, operationId);
          }

          insertVisibilityRow({
            cardId,
            workspaceId: actor.workspaceId,
            state: 'visible',
            stateVersion: 0,
            updatedBy: actor.actorId,
            updatedAt: now,
            reason: null,
            remoteSyncStatus,
          });

          db.prepare('INSERT INTO search_index(card_id, title, content, applicability) VALUES (?, ?, ?, ?)')
            .run(cardId, op.title, op.content, op.applicability);

          vectors.save({
            cardId,
            revision: 1,
            title: op.title,
            content: op.content,
            applicability: op.applicability,
            ...(op.pitfall ? {pitfall: op.pitfall} : {}),
          }, preparedMap.get(i));

          const targetInfo = {cardId, shareScope: op.shareScope, revision: 1, domain: 'personal', isLocal: true};
          if (op.as !== undefined) aliasMap.set(op.as, targetInfo);

          const remoteState = op.shareScope === 'shareable' ? 'pending' : 'not_applicable';
          const receiptItem = {
            operationId,
            action: 'add',
            cardId,
            revision: 1,
            shareScope: op.shareScope,
            local: 'committed',
            remote: remoteState,
          };
          items.push(receiptItem);
          returnedItems.push(receiptItem);
          receiptItemRows.push({...receiptItem, seqIndex: i, entityId: null, code: null, payloadJson: null});
          continue;
        }

        if (op.action === 'observe') {
          const target = resolveTarget(op.target, aliasMap, actor.workspaceId, remoteRefs, {
            allowRemote: true,
            submitDetail: {opIndex: i, action: 'observe', field: 'target'},
          });
          if (!target.isLocal) {
            check(target.shareScope === 'shareable', 'invalid_share_scope');
            const payload = projectExecutePayload('observe', {evidence: evList});
            const receiptItem = {
              operationId,
              action: 'observe',
              cardId: target.cardId,
              revision: target.revision ?? 0,
              shareScope: 'shareable',
              local: 'not_applicable',
              remote: 'pending',
            };
            items.push(receiptItem);
            returnedItems.push({...receiptItem, payload});
            receiptItemRows.push({...receiptItem, seqIndex: i, entityId: null, code: null, payloadJson: canonical(payload)});
            continue;
          }
          let attachedAny = false;
          for (const ev of evList) {
            storeEvidence(ev, actor.workspaceId);
            const info = db.prepare(`INSERT OR IGNORE INTO card_evidence(
              card_id, evidence_id, attached_by_type, attached_by_id, attached_at, operation_id
            ) VALUES (?, ?, ?, ?, ?, ?)`)
              .run(target.cardId, ev.evidenceId, actor.actorType, actor.actorId, now, operationId);
            if (info.changes > 0) attachedAny = true;
          }
          let nextRevision = target.revision;
          if (attachedAny) {
            db.prepare('UPDATE cards SET revision = revision + 1 WHERE card_id = ?').run(target.cardId);
            nextRevision = target.revision + 1;
            target.revision = nextRevision;
            db.prepare('UPDATE learning_vector_state SET revision = ? WHERE card_id = ?').run(nextRevision, target.cardId);
          }
          const remoteState = target.shareScope === 'shareable' ? 'pending' : 'not_applicable';
          const receiptItem = {
            operationId,
            action: 'observe',
            cardId: target.cardId,
            revision: nextRevision,
            shareScope: target.shareScope,
            local: 'committed',
            remote: remoteState,
          };
          items.push(receiptItem);
          returnedItems.push(receiptItem);
          receiptItemRows.push({...receiptItem, seqIndex: i, entityId: null, code: null, payloadJson: null});
          continue;
        }

        if (op.action === 'feedback') {
          const target = resolveTarget(op.target, aliasMap, actor.workspaceId, remoteRefs, {
            allowRemote: true,
            submitDetail: {opIndex: i, action: 'feedback', field: 'target'},
          });
          const meta = feedbackMeta[i] ?? {};
          const fbActorType = meta.actorType ?? actor.actorType;
          const fbActorId = meta.actorId ?? actor.actorId;
          const evaluatedAt = meta.evaluatedAt !== undefined ? meta.evaluatedAt : null;
          const feedbackId = `fb_${operationId.slice(3)}`;
          if (!target.isLocal) {
            check(target.shareScope === 'shareable', 'invalid_share_scope');
            const payload = projectExecutePayload('feedback', {
              feedback: {
                feedbackId,
                verdict: op.verdict,
                comment: op.comment,
                basis: op.basis,
                evaluatedAt,
                evidenceIds: evList.map(ev => ev.evidenceId),
              },
              evidence: evList,
            });
            const receiptItem = {
              operationId,
              action: 'feedback',
              cardId: target.cardId,
              revision: target.revision ?? 0,
              entityId: feedbackId,
              shareScope: 'shareable',
              local: 'not_applicable',
              remote: 'pending',
            };
            items.push(receiptItem);
            returnedItems.push({...receiptItem, payload});
            receiptItemRows.push({...receiptItem, seqIndex: i, entityId: feedbackId, code: null, payloadJson: canonical(payload)});
            continue;
          }
          const payloadDigest = digest({
            cardId: target.cardId,
            actorType: fbActorType,
            actorId: fbActorId,
            recordedBy: actor.recordedBy,
            evaluatedAt,
            basis: op.basis,
            verdict: op.verdict,
            comment: op.comment,
            evidenceIds: evList.map(ev => ev.evidenceId),
          });

          for (const ev of evList) storeEvidence(ev, actor.workspaceId);

          db.prepare(`INSERT INTO feedbacks(
            feedback_id, card_id, actor_type, actor_id, recorded_by, evaluated_at,
            recorded_at, basis, verdict, comment, operation_id, payload_digest
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(
              feedbackId,
              target.cardId,
              fbActorType,
              fbActorId,
              actor.recordedBy,
              evaluatedAt,
              now,
              op.basis,
              op.verdict,
              op.comment,
              operationId,
              payloadDigest,
            );

          for (let ord = 0; ord < evList.length; ord++) {
            db.prepare('INSERT INTO feedback_evidence(feedback_id, evidence_id, ord) VALUES (?, ?, ?)')
              .run(feedbackId, evList[ord].evidenceId, ord);
          }

          db.prepare('UPDATE cards SET revision = revision + 1 WHERE card_id = ?').run(target.cardId);
          const nextRevision = target.revision + 1;
          target.revision = nextRevision;
          db.prepare('UPDATE learning_vector_state SET revision = ? WHERE card_id = ?').run(nextRevision, target.cardId);

          const remoteState = target.shareScope === 'shareable' ? 'pending' : 'not_applicable';
          const receiptItem = {
            operationId,
            action: 'feedback',
            cardId: target.cardId,
            revision: nextRevision,
            entityId: feedbackId,
            shareScope: target.shareScope,
            local: 'committed',
            remote: remoteState,
          };
          items.push(receiptItem);
          returnedItems.push(receiptItem);
          receiptItemRows.push({...receiptItem, seqIndex: i, entityId: feedbackId, code: null, payloadJson: null});
          continue;
        }

        // link
        const fromTarget = resolveTarget(op.from, aliasMap, actor.workspaceId, remoteRefs, {
          allowRemote: true,
          submitDetail: {opIndex: i, action: 'link', field: 'from'},
        });
        const toTarget = resolveTarget(op.to, aliasMap, actor.workspaceId, remoteRefs, {
          allowRemote: true,
          submitDetail: {opIndex: i, action: 'link', field: 'to'},
        });
        check(fromTarget.cardId !== toTarget.cardId, 'invalid_ref');

        for (const ev of linkEvidence[i] ?? []) storeEvidence(ev, actor.workspaceId);

        const relationId = `rel_${operationId.slice(3)}`;
        const shareScope = fromTarget.shareScope === 'shareable' && toTarget.shareScope === 'shareable'
          ? 'shareable'
          : 'personal';
        const payloadDigest = digest({
          fromId: fromTarget.cardId,
          toId: toTarget.cardId,
          description: op.description,
          actorType: actor.actorType,
          actorId: actor.actorId,
        });

        db.prepare(`INSERT INTO relations(
          relation_id, workspace_id, from_id, from_domain, to_id, to_domain,
          description, actor_type, actor_id, recorded_at, operation_id, payload_digest
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            relationId,
            actor.workspaceId,
            fromTarget.cardId,
            fromTarget.domain,
            toTarget.cardId,
            toTarget.domain,
            op.description,
            actor.actorType,
            actor.actorId,
            now,
            operationId,
            payloadDigest,
          );

        let nextRevision = fromTarget.revision;
        if (fromTarget.isLocal) {
          db.prepare('UPDATE cards SET revision = revision + 1 WHERE card_id = ?').run(fromTarget.cardId);
          nextRevision = fromTarget.revision + 1;
          fromTarget.revision = nextRevision;
          db.prepare('UPDATE learning_vector_state SET revision = ? WHERE card_id = ?').run(nextRevision, fromTarget.cardId);
        }

        const remoteState = shareScope === 'shareable' ? 'pending' : 'not_applicable';
        const receiptItem = {
          operationId,
          action: 'link',
          cardId: fromTarget.cardId,
          revision: nextRevision,
          entityId: relationId,
          shareScope,
          local: 'committed',
          remote: remoteState,
        };
        items.push(receiptItem);
        returnedItems.push(receiptItem);
        receiptItemRows.push({...receiptItem, seqIndex: i, entityId: relationId, code: null, payloadJson: null});
      }

      const actionName = deriveActionName(operations);
      db.prepare(`INSERT INTO attempts(
        attempt_key, workspace_id, actor_type, actor_id, key_kind, key_json,
        session_id, start_seq, task_id, request_id, action, state, code, payload_hash, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'committed', NULL, ?, ?, ?)
      ON CONFLICT(attempt_key) DO UPDATE SET
        action = excluded.action,
        state = 'committed',
        code = NULL,
        payload_hash = excluded.payload_hash,
        updated_at = excluded.updated_at`)
        .run(
          attemptKey,
          actor.workspaceId,
          actor.actorType,
          actor.actorId,
          key.kind,
          canonical(key),
          key.kind === 'foreground' ? key.sessionId : null,
          key.kind === 'foreground' ? key.startSeq : null,
          key.kind === 'review' ? key.taskId : null,
          key.kind === 'owner' ? key.requestId : null,
          actionName,
          payloadHash,
          now,
          now,
        );

      const storedReceipt = {
        items,
        replayed: false,
        ...(key.kind === 'review' ? {taskId: key.taskId} : settle ? {taskId: settle.taskId} : {}),
      };
      db.prepare('INSERT INTO receipts(attempt_key, payload_hash, request_hash, receipt_json, committed_at) VALUES (?, ?, ?, ?, ?)')
        .run(attemptKey, payloadHash, typeof options.requestHash === 'string' ? options.requestHash : null, canonical(storedReceipt), now);

      const insertItem = db.prepare(`INSERT INTO receipt_items(
        operation_id, attempt_key, seq_index, action, card_id, revision, entity_id,
        share_scope, local_state, remote_state, code, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const row of receiptItemRows) {
        insertItem.run(
          row.operationId,
          attemptKey,
          row.seqIndex,
          row.action,
          row.cardId,
          row.revision,
          row.entityId,
          row.shareScope,
          row.local,
          row.remote,
          row.code,
          row.payloadJson ?? null,
        );
      }

      if (settle) {
        const settled = db.prepare(`UPDATE tasks
          SET state = 'succeeded', finished_at = ?, stats_json = ?, reason = NULL
          WHERE task_id = ? AND workspace_id = ? AND fence = ? AND state = 'running' AND deadline_at > ?${options.sessionId !== undefined ? ' AND session_id = ?' : ''}`)
          .run(now, canonical(settle.stats), settle.taskId, actor.workspaceId, settle.fence, now, ...(options.sessionId !== undefined ? [options.sessionId] : []));
        check(settled.changes === 1, 'stale_fence');
      }

      return {...storedReceipt, items: returnedItems};
    });
  }

  function updateRemoteReceipt(operationId, {remote, code} = {}) {
    opaqueId(operationId, 'invalid_id');
    check(REMOTE_STATES.includes(remote), 'invalid_shape');
    const cleanCode = validateRemoteCode(code);
    return runTx(() => {
      const item = db.prepare('SELECT attempt_key, seq_index, share_scope FROM receipt_items WHERE operation_id = ?').get(operationId);
      if (!item) return false;
      if (item.share_scope === 'personal') check(remote === 'not_applicable', 'invalid_share_scope');
      db.prepare('UPDATE receipt_items SET remote_state = ?, code = ? WHERE operation_id = ?')
        .run(remote, cleanCode, operationId);
      const receiptRow = db.prepare('SELECT receipt_json FROM receipts WHERE attempt_key = ?').get(item.attempt_key);
      if (receiptRow) {
        const parsed = JSON.parse(receiptRow.receipt_json);
        const target = parsed.items[item.seq_index];
        if (target && target.operationId === operationId) {
          target.remote = remote;
          if (cleanCode === null) delete target.code;
          else target.code = cleanCode;
          db.prepare('UPDATE receipts SET receipt_json = ? WHERE attempt_key = ?')
            .run(canonical(parsed), item.attempt_key);
        }
      }
      return true;
    });
  }

  function setVisibility(cardId, {workspaceId, state, expectedStateVersion, updatedBy, reason, remoteSyncStatus} = {}) {
    const cleanCardId = opaqueId(cardId, 'invalid_ref');
    const cleanWorkspaceId = opaqueId(workspaceId, 'invalid_id');
    check(VISIBILITY_STATES.includes(state), 'invalid_shape');
    const cleanUpdatedBy = opaqueId(updatedBy, 'invalid_id');
    const cleanReason = reason === undefined || reason === null ? null : text(reason, 1000);
    if (cleanReason !== null) noSecrets(cleanReason);
    if (remoteSyncStatus !== undefined) check(REMOTE_SYNC_STATUSES.includes(remoteSyncStatus), 'invalid_shape');
    const now = nowMs(readClock);

    return runTx(() => {
      const localCard = db.prepare('SELECT workspace_id FROM cards WHERE card_id = ?').get(cleanCardId);
      if (localCard) check(localCard.workspace_id === cleanWorkspaceId, 'not_found');
      const existing = visibilityRow(cleanCardId);
      if (existing) check(existing.workspace_id === cleanWorkspaceId, 'not_found');
      const currentVersion = existing ? existing.state_version : 0;
      if (expectedStateVersion !== undefined) {
        check(Number.isSafeInteger(expectedStateVersion) && expectedStateVersion === currentVersion, 'revision_conflict');
      }
      const nextStatus = remoteSyncStatus ?? existing?.remote_sync_status ?? 'local_only';
      return insertVisibilityRow({
        cardId: cleanCardId,
        workspaceId: cleanWorkspaceId,
        state,
        stateVersion: currentVersion + 1,
        updatedBy: cleanUpdatedBy,
        updatedAt: now,
        reason: cleanReason,
        remoteSyncStatus: nextStatus,
      });
    });
  }

  function upsertRemoteVisibility(cardId, {workspaceId, state, stateVersion, updatedBy, updatedAt, reason, remoteSyncStatus = 'verified'} = {}) {
    const cleanCardId = opaqueId(cardId, 'invalid_ref');
    const cleanWorkspaceId = opaqueId(workspaceId, 'invalid_id');
    check(VISIBILITY_STATES.includes(state), 'invalid_shape');
    check(Number.isSafeInteger(stateVersion) && stateVersion >= 0, 'invalid_shape');
    const cleanUpdatedBy = opaqueId(updatedBy, 'invalid_id');
    const cleanUpdatedAt = updatedAt === undefined ? nowMs(readClock) : updatedAt;
    check(Number.isSafeInteger(cleanUpdatedAt) && cleanUpdatedAt >= 0, 'invalid_shape');
    const cleanReason = reason === undefined || reason === null ? null : text(reason, 1000);
    if (cleanReason !== null) noSecrets(cleanReason);
    check(REMOTE_SYNC_STATUSES.includes(remoteSyncStatus), 'invalid_shape');

    return runTx(() => {
      const localCard = db.prepare('SELECT workspace_id FROM cards WHERE card_id = ?').get(cleanCardId);
      if (localCard) check(localCard.workspace_id === cleanWorkspaceId, 'not_found');
      const existing = visibilityRow(cleanCardId);
      if (existing) {
        check(existing.workspace_id === cleanWorkspaceId, 'not_found');
        if (stateVersion < existing.state_version) return null;
        if (stateVersion === existing.state_version && !(state === 'blocked' && existing.state === 'visible')) {
          return null;
        }
      }
      return insertVisibilityRow({
        cardId: cleanCardId,
        workspaceId: cleanWorkspaceId,
        state,
        stateVersion,
        updatedBy: cleanUpdatedBy,
        updatedAt: cleanUpdatedAt,
        reason: cleanReason,
        remoteSyncStatus,
      });
    });
  }

  function getVisibility(cardId) {
    opaqueId(cardId, 'invalid_ref');
    const row = visibilityRow(cardId);
    if (!row) return null;
    return {
      cardId: row.card_id,
      workspaceId: row.workspace_id,
      state: row.state,
      stateVersion: row.state_version,
      updatedBy: row.updated_by,
      updatedAt: row.updated_at,
      reason: row.reason,
      remoteSyncStatus: row.remote_sync_status,
    };
  }

  function listTurnWrites(workspaceId, sessionId, turns) {
    const cleanWorkspace = opaqueId(workspaceId, 'invalid_id');
    const cleanSession = opaqueId(sessionId, 'invalid_id');
    check(Array.isArray(turns), 'invalid_shape');
    if (turns.length === 0) return [];
    const startSeqs = [];
    const seen = new Set();
    for (const t of turns) {
      check(
        object(t) &&
        Number.isSafeInteger(t.turn) && t.turn >= 0 &&
        Number.isSafeInteger(t.startSeq) && t.startSeq >= 0 &&
        Number.isSafeInteger(t.throughSeq) && t.throughSeq >= t.startSeq,
        'invalid_shape',
      );
      if (!seen.has(t.startSeq)) {
        seen.add(t.startSeq);
        startSeqs.push(t.startSeq);
      }
    }
    const placeholders = startSeqs.map(() => '?').join(', ');
    const rows = db.prepare(`SELECT * FROM attempts
      WHERE workspace_id = ?
        AND key_kind = 'foreground'
        AND session_id = ?
        AND start_seq IN (${placeholders})
      ORDER BY created_at ASC, attempt_key ASC`).all(cleanWorkspace, cleanSession, ...startSeqs);
    return rows.map(row => formatAttemptRow(row, {filterBlocked: true}));
  }

  function getEvidence(evidenceId, {workspaceId} = {}) {
    opaqueId(evidenceId, 'invalid_evidence');
    if (workspaceId !== undefined) opaqueId(workspaceId, 'invalid_id');
    const row = db.prepare(`SELECT e.evidence_id, e.workspace_id, e.source_kind, e.observed_at, e.excerpt, o.source_ref
      FROM evidence e
      LEFT JOIN evidence_origins o ON o.evidence_id = e.evidence_id AND o.workspace_id = e.workspace_id
      WHERE e.evidence_id = ?
      ${workspaceId !== undefined ? 'AND e.workspace_id = ?' : ''}`)
      .get(...(workspaceId !== undefined ? [evidenceId, workspaceId] : [evidenceId]));
    if (!row) return null;
    return {
      evidenceId: row.evidence_id,
      sourceKind: row.source_kind,
      observedAt: row.observed_at,
      excerpt: row.excerpt,
      ref: row.source_ref ?? null,
    };
  }

  function getOriginBySourceRef(sourceRef, {includeBlocked = false, cardId, workspaceId} = {}) {
    check(typeof sourceRef === 'string' && sourceRef.length > 0 && sourceRef.length <= 256, 'invalid_ref');
    if (workspaceId !== undefined) opaqueId(workspaceId, 'invalid_id');
    const row = db.prepare('SELECT * FROM evidence_origins WHERE source_ref = ?').get(sourceRef);
    if (!row) return null;
    if (workspaceId !== undefined && row.workspace_id !== workspaceId) return null;
    if (cardId !== undefined) {
      opaqueId(cardId, 'invalid_ref');
      const cardRow = db.prepare('SELECT workspace_id FROM cards WHERE card_id = ?').get(cardId);
      if (!cardRow || cardRow.workspace_id !== row.workspace_id) return null;
      if (!includeBlocked && isBlocked(cardId)) return null;
      const attached = db.prepare(`SELECT 1 FROM card_evidence WHERE card_id = ? AND evidence_id = ?
        UNION SELECT 1 FROM feedbacks f JOIN feedback_evidence fe ON fe.feedback_id = f.feedback_id
        WHERE f.card_id = ? AND fe.evidence_id = ?`).get(cardId, row.evidence_id, cardId, row.evidence_id);
      if (!attached) return null;
    } else if (!includeBlocked) {
      const linkedCards = db.prepare(`SELECT card_id FROM card_evidence WHERE evidence_id = ?
        UNION SELECT f.card_id FROM feedbacks f JOIN feedback_evidence fe ON fe.feedback_id = f.feedback_id
        WHERE fe.evidence_id = ?`).all(row.evidence_id, row.evidence_id);
      if (linkedCards.length > 0 && linkedCards.every(entry => isBlocked(entry.card_id))) return null;
    }
    return {
      evidenceId: row.evidence_id,
      workspaceId: row.workspace_id,
      sessionId: row.session_id,
      turn: row.turn,
      startSeq: row.start_seq,
      throughSeq: row.through_seq,
      seq: row.seq,
      role: row.role,
      toolCallId: row.tool_call_id,
      toolName: row.tool_name,
      ordinal: row.ordinal,
      textDigest: row.text_digest,
      locator: row.locator,
      sourceRef: row.source_ref,
    };
  }

  function searchLexical(workspaceId, query, {limit = 10, includeBlocked = false, missingOnly} = {}) {
    opaqueId(workspaceId, 'invalid_id');
    check(typeof query === 'string' && query.length <= 512, 'invalid_query');
    check(Number.isInteger(limit) && limit >= 1 && limit <= 100, 'invalid_limit');
    if (missingOnly !== undefined) fingerprint(missingOnly);
    const all = listCards(workspaceId, {includeBlocked});
    const candidates = missingOnly === undefined
      ? all
      : all.filter(item => vectors.missing(item.cardId, missingOnly));
    if (!query.trim()) {
      return {cards: candidates.slice(0, limit), incomplete: false};
    }
    const rows = candidates.map(item => ({body: JSON.stringify(item)}));
    return {cards: rankLexical(rows, query.trim(), limit), incomplete: false};
  }

  function searchSemantic(workspaceId, query, options = {}) {
    opaqueId(workspaceId, 'invalid_id');
    const all = listCards(workspaceId, {includeBlocked: Boolean(options.includeBlocked)});
    return vectors.search(all, query, options);
  }

  async function backfill({limit = 20, cursor = '', signal} = {}) {
    check(!db.isTransaction, 'async_in_transaction');
    check(Number.isInteger(limit) && limit >= 1 && limit <= 100, 'invalid_limit');
    check(typeof cursor === 'string', 'invalid_cursor');
    signal?.throwIfAborted();
    if (!embedding) return {indexed: 0, processed: 0, cursor: null, incomplete: true};
    const model = fingerprint(embedding.fingerprint);

    const rows = db.prepare('SELECT * FROM cards WHERE card_id > ? ORDER BY card_id ASC').all(cursor);
    const batch = [];
    for (const row of rows) {
      if (isBlocked(row.card_id)) continue;
      if (!vectors.missing(row.card_id, model)) continue;
      const view = hydrateCardRow(row);
      if (view) batch.push(view);
      if (batch.length >= limit) break;
    }

    let indexed = 0;
    for (const item of batch) {
      signal?.throwIfAborted();
      const prepared = await prepareTextVector(cardText(item), embedding, signal);
      signal?.throwIfAborted();
      runTx(() => {
        const current = db.prepare('SELECT card_id, revision FROM cards WHERE card_id = ?').get(item.cardId);
        if (current && !isBlocked(current.card_id)) {
          vectors.save({...item, revision: current.revision}, prepared);
          if (!vectors.missing(current.card_id, model)) indexed++;
        }
      });
    }

    let incomplete = false;
    let more = false;
    const last = batch.at(-1)?.cardId ?? cursor;
    for (const row of db.prepare('SELECT card_id FROM cards ORDER BY card_id ASC').all()) {
      if (isBlocked(row.card_id)) continue;
      if (vectors.missing(row.card_id, model)) {
        incomplete = true;
        if (row.card_id > last) more = true;
      }
    }
    return {indexed, processed: batch.length, cursor: more ? last : null, incomplete};
  }

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    db.close();
  }

  return {
    get db() { return db; },
    transaction: runTx,
    stampWrite: () => stampLocalWrite(db),
    prepare,
    commit,
    attempt,
    card,
    listCards,
    listTurnWrites,
    noteAttempt,
    failAttempt,
    updateRemoteReceipt,
    setVisibility,
    upsertRemoteVisibility,
    getVisibility,
    blockedIds: workspaceId => new Set(db.prepare("SELECT card_id FROM visibility WHERE workspace_id = ? AND state = 'blocked'").all(workspaceId).map(r => r.card_id)),
    getEvidence,
    getOriginBySourceRef,
    getRelationsFor,
    originKind,
    searchLexical,
    searchSemantic,
    rankSemantic: (cards, query, threshold) => vectors.rank(cards, query, threshold),
    backfill,
    close,
  };
}
