import {DatabaseSync} from 'node:sqlite';
import {createHmac, randomBytes, randomUUID} from 'node:crypto';
import {dirname} from 'node:path';
import {
  canonical,
  check,
  digest,
  exact,
  MemoryError,
  noSecrets,
  object,
  text,
  validateEntity,
  validateScope,
} from './domain.mjs';
import {openFormat} from './format.mjs';
import {cardText} from './local-embedding.mjs';
import {rankLexical} from './retrieval.mjs';
import {learningSourceTimeOf} from './source-time.mjs';
import {CardVectorIndex, fingerprint, prepareTextVector, prepareVector} from './vector-index.mjs';

// Preserved v4 SQLite format identifier for compatibility with existing team stores.
export const TEAM_FORMAT = 'membridge-team/v4';
const SCHEMA_VERSION = '1';
const VISIBILITY_AUDIT_LIMIT = 100;
const MAX_PAGE_CHARS = 12000;
const MAX_STATUS_BATCH = 100;
const MAX_ENTITY_ID = 128;
const ENTITY_VERDICTS = ['support', 'partial', 'oppose', 'uncertain', 'verified', 'refuted'];
const ENTITY_BASES = ['execution', 'user', 'analysis'];
const SOURCE_KIND_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/u;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cards(
  card_id TEXT PRIMARY KEY,
  share_scope TEXT NOT NULL CHECK(share_scope = 'shareable'),
  kind TEXT NOT NULL CHECK(kind IN ('fact', 'preference', 'pitfall')),
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  applicability TEXT NOT NULL,
  pitfall_json TEXT,
  source_type TEXT NOT NULL CHECK(source_type IN ('user_assertion', 'agent_observation', 'agent_experience', 'agent_inference')),
  author_actor_id TEXT NOT NULL,
  author_actor_type TEXT NOT NULL,
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  content_revision INTEGER NOT NULL CHECK(content_revision = 1),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  first_source_at INTEGER CHECK(first_source_at IS NULL OR first_source_at >= 0),
  last_source_at INTEGER CHECK(last_source_at IS NULL OR last_source_at >= 0),
  source_time_json TEXT NOT NULL,
  body_digest TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS cards_immutable_body
BEFORE UPDATE ON cards
WHEN NEW.card_id IS NOT OLD.card_id
  OR NEW.share_scope IS NOT OLD.share_scope
  OR NEW.kind IS NOT OLD.kind
  OR NEW.title IS NOT OLD.title
  OR NEW.content IS NOT OLD.content
  OR NEW.applicability IS NOT OLD.applicability
  OR NEW.pitfall_json IS NOT OLD.pitfall_json
  OR NEW.source_type IS NOT OLD.source_type
  OR NEW.author_actor_id IS NOT OLD.author_actor_id
  OR NEW.author_actor_type IS NOT OLD.author_actor_type
  OR NEW.created_at IS NOT OLD.created_at
  OR NEW.content_revision IS NOT OLD.content_revision
  OR NEW.first_source_at IS NOT OLD.first_source_at
  OR NEW.last_source_at IS NOT OLD.last_source_at
  OR NEW.source_time_json IS NOT OLD.source_time_json
  OR NEW.body_digest IS NOT OLD.body_digest
BEGIN
  SELECT RAISE(ABORT, 'immutable_card_body');
END;

CREATE TABLE IF NOT EXISTS evidence(
  evidence_id TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL,
  observed_at INTEGER CHECK(observed_at IS NULL OR observed_at >= 0),
  excerpt TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  recorded_at INTEGER NOT NULL CHECK(recorded_at >= 0)
);

CREATE TABLE IF NOT EXISTS card_evidence(
  card_id TEXT NOT NULL REFERENCES cards(card_id) ON DELETE CASCADE,
  evidence_id TEXT NOT NULL REFERENCES evidence(evidence_id) ON DELETE CASCADE,
  attached_by TEXT NOT NULL,
  attached_at INTEGER NOT NULL CHECK(attached_at >= 0),
  added_revision INTEGER NOT NULL CHECK(added_revision >= 1),
  operation_id TEXT NOT NULL,
  PRIMARY KEY(card_id, evidence_id)
);
CREATE INDEX IF NOT EXISTS idx_card_evidence_card ON card_evidence(card_id, added_revision, evidence_id);

CREATE TABLE IF NOT EXISTS feedbacks(
  feedback_id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(card_id) ON DELETE CASCADE,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  evaluated_at INTEGER CHECK(evaluated_at IS NULL OR evaluated_at >= 0),
  recorded_at INTEGER NOT NULL CHECK(recorded_at >= 0),
  added_revision INTEGER NOT NULL CHECK(added_revision >= 1),
  basis TEXT NOT NULL CHECK(basis IN ('execution', 'user', 'analysis')),
  verdict TEXT NOT NULL CHECK(verdict IN ('support', 'partial', 'oppose', 'uncertain', 'verified', 'refuted')),
  comment TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedbacks_card ON feedbacks(card_id, added_revision, recorded_at, feedback_id);

CREATE TABLE IF NOT EXISTS feedback_evidence(
  feedback_id TEXT NOT NULL REFERENCES feedbacks(feedback_id) ON DELETE CASCADE,
  evidence_id TEXT NOT NULL REFERENCES evidence(evidence_id) ON DELETE CASCADE,
  ord INTEGER NOT NULL CHECK(ord >= 0),
  PRIMARY KEY(feedback_id, evidence_id)
);

CREATE TABLE IF NOT EXISTS relations(
  relation_id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL REFERENCES cards(card_id) ON DELETE CASCADE,
  to_id TEXT NOT NULL REFERENCES cards(card_id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  recorded_at INTEGER NOT NULL CHECK(recorded_at >= 0),
  added_revision INTEGER NOT NULL CHECK(added_revision >= 1),
  operation_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  CHECK(from_id <> to_id)
);
CREATE INDEX IF NOT EXISTS idx_relations_from ON relations(from_id, added_revision, recorded_at, relation_id);
CREATE INDEX IF NOT EXISTS idx_relations_to ON relations(to_id, recorded_at, relation_id);

CREATE TABLE IF NOT EXISTS visibility(
  card_id TEXT PRIMARY KEY REFERENCES cards(card_id) ON DELETE CASCADE,
  blocked INTEGER NOT NULL CHECK(blocked IN (0, 1)),
  state_version INTEGER NOT NULL CHECK(state_version >= 0)
);

CREATE TABLE IF NOT EXISTS visibility_audit(
  card_id TEXT NOT NULL REFERENCES cards(card_id) ON DELETE CASCADE,
  state_version INTEGER NOT NULL CHECK(state_version >= 1),
  actor_id TEXT NOT NULL,
  at INTEGER NOT NULL CHECK(at >= 0),
  blocked INTEGER NOT NULL CHECK(blocked IN (0, 1)),
  PRIMARY KEY(card_id, state_version)
);

CREATE TABLE IF NOT EXISTS admin_feedback_audit(
  feedback_id TEXT PRIMARY KEY REFERENCES feedbacks(feedback_id) ON DELETE CASCADE,
  card_id TEXT NOT NULL REFERENCES cards(card_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL,
  role TEXT NOT NULL,
  at INTEGER NOT NULL CHECK(at >= 0),
  verdict TEXT NOT NULL,
  basis TEXT NOT NULL,
  comment TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_feedback_audit_card ON admin_feedback_audit(card_id, at, feedback_id);

CREATE TABLE IF NOT EXISTS receipts(
  actor_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  store_revision INTEGER NOT NULL,
  PRIMARY KEY(actor_id, operation_id)
);

CREATE TABLE IF NOT EXISTS learning_vector_state(
  card_id TEXT PRIMARY KEY REFERENCES cards(card_id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision >= 1),
  projection TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('ready', 'pending')),
  error TEXT
);

CREATE TABLE IF NOT EXISTS learning_vector_chunks(
  card_id TEXT NOT NULL REFERENCES cards(card_id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  chunk INTEGER NOT NULL CHECK(chunk >= 0),
  vector BLOB NOT NULL,
  PRIMARY KEY(card_id, fingerprint, chunk)
);

CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(
  card_id UNINDEXED,
  title,
  content,
  applicability,
  tokenize='unicode61'
);
`;

function opaqueId(value, code = 'invalid_id') {
  check(
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ENTITY_ID &&
    value.isWellFormed() &&
    !/[\s\u0000-\u001f\u007f]/u.test(value),
    code,
  );
  noSecrets(value);
  return value;
}

function cardBodyDigest(card) {
  return digest({
    shareScope: 'shareable',
    kind: card.kind,
    title: card.title,
    content: card.content,
    applicability: card.applicability,
    pitfall: card.pitfall ?? null,
    sourceType: card.sourceType,
  });
}

function evidenceDigest(ev) {
  return digest({
    sourceKind: ev.sourceKind,
    observedAt: ev.observedAt,
    excerpt: ev.excerpt,
  });
}

function emptyPage(incomplete = false) {
  return {items: [], nextCursor: null, incomplete};
}

function signCursor(secret, payload) {
  const encoded = Buffer.from(canonical(payload), 'utf8').toString('base64url');
  const mac = createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${mac}`;
}

function verifyCursor(secret, cursor, expectedBinding) {
  check(typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 2048, 'invalid_cursor');
  const parts = cursor.split('.');
  check(parts.length === 2, 'invalid_cursor');
  const [encoded, mac] = parts;
  const expectedMac = createHmac('sha256', secret).update(encoded).digest('base64url');
  check(mac === expectedMac, 'invalid_cursor');
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw new MemoryError('invalid_cursor');
  }
  check(object(parsed), 'invalid_cursor');
  for (const [key, value] of Object.entries(expectedBinding)) {
    check(parsed[key] === value, 'invalid_cursor');
  }
  for (const field of ['cardOffset', 'evOffset', 'fbOffset', 'relOffset']) {
    check(Number.isSafeInteger(parsed[field]) && parsed[field] >= 0, 'invalid_cursor');
  }
  return parsed;
}

function hasRefutationForSlice(feedbacks, fbOffset, includedCount, totalCount) {
  if (feedbacks.some(fb => fb.verdict === 'refuted')) return true;
  if (fbOffset > 0 || fbOffset + includedCount < totalCount) return null;
  return false;
}

function buildCoreCard(fullCard, isMine) {
  const core = {
    cardId: fullCard.cardId,
    revision: fullCard.revision,
    contentRevision: fullCard.contentRevision,
    shareScope: fullCard.shareScope,
    kind: fullCard.kind,
    title: fullCard.title,
    content: fullCard.content,
    applicability: fullCard.applicability,
    ...(fullCard.pitfall !== undefined ? {pitfall: fullCard.pitfall} : {}),
    sourceType: fullCard.sourceType,
    createdAt: fullCard.createdAt,
    firstSourceAt: fullCard.firstSourceAt,
    lastSourceAt: fullCard.lastSourceAt,
    sourceTime: fullCard.sourceTime,
    evidence: [],
    feedbacks: [],
    relations: [],
    hasRefutation: null,
    ...(isMine !== undefined ? {isMine} : {}),
  };
  return core;
}

function sliceCardIntoPage(fullCard, {startEv, startFb, startRel, budgetChars}) {
  const evList = fullCard.evidence;
  const fbList = fullCard.feedbacks;
  const relList = fullCard.relations;
  let ev = startEv;
  let fb = startFb;
  let rel = startRel;

  // Initialize hasRefutation to `false` (longest literal: 5 chars vs `true`/`null`: 4 chars) while measuring fit.
  const candidate = buildCoreCard(fullCard, fullCard.isMine);
  candidate.hasRefutation = false;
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

  // Guarantee forward progress if a single non-empty element exceeds the remaining budget.
  if (ev === startEv && fb === startFb && rel === startRel) {
    if (startEv < evList.length) {
      candidate.evidence.push(evList[ev]);
      ev++;
    } else if (startFb < fbList.length) {
      candidate.feedbacks.push(fbList[fb]);
      fb++;
    } else if (startRel < relList.length) {
      candidate.relations.push(relList[rel]);
      rel++;
    }
  }

  const done = ev === evList.length && fb === fbList.length && rel === relList.length;
  candidate.hasRefutation = hasRefutationForSlice(
    candidate.feedbacks,
    startFb,
    candidate.feedbacks.length,
    fbList.length,
  );
  return {card: candidate, done, next: {evOffset: ev, fbOffset: fb, relOffset: rel}};
}

/** Public projection helper for admin reads (never exposes member identity or isMine). */
export function projectAdminCard(card) {
  const {isMine, ...visible} = card;
  return visible;
}

/** Fresh v4 append-only SQLite store for a single (teamId, projectId) partition. */
export class MemoryStore {
  #db;
  #scope;
  #clock;
  #vectors;
  #cursorSecret;

  constructor({filename, scope, clock = Date.now}) {
    this.#scope = validateScope(scope);
    check(this.#scope.kind === 'team', 'invalid_scope');
    this.#clock = clock;
    if (filename !== ':memory:') {
      openFormat(dirname(filename), 'team');
    }
    this.#db = new DatabaseSync(filename);
    try {
      this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
      this.#db.exec('BEGIN IMMEDIATE');
      this.#db.exec(SCHEMA_SQL);
      const savedScope = this.#db.prepare('SELECT value FROM meta WHERE key = ?').get('scope');
      if (savedScope) check(savedScope.value === canonical(this.#scope), 'scope_mismatch');
      else this.#db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('scope', canonical(this.#scope));

      const savedFormat = this.#db.prepare('SELECT value FROM meta WHERE key = ?').get('format');
      if (savedFormat) check(savedFormat.value === TEAM_FORMAT, 'incompatible_library');
      else this.#db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('format', TEAM_FORMAT);

      const savedSchema = this.#db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
      if (savedSchema) check(savedSchema.value === SCHEMA_VERSION, 'incompatible_library');
      else this.#db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('schema_version', SCHEMA_VERSION);

      this.#db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run('store_revision', '0');
      this.#db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run('cursor_secret', randomBytes(32).toString('hex'));
      const secretRow = this.#db.prepare('SELECT value FROM meta WHERE key = ?').get('cursor_secret');
      this.#cursorSecret = Buffer.from(secretRow.value, 'hex');
      this.#vectors = new CardVectorIndex(this.#db);
      this.#db.exec('COMMIT');
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      this.#db.close();
      throw error;
    }
  }

  get scope() {
    return structuredClone(this.#scope);
  }

  get revision() {
    return this.#db.prepare('SELECT value FROM meta WHERE key = ?').get('store_revision').value;
  }

  #bumpStoreRevision() {
    const next = String(Number(this.revision) + 1);
    this.#db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(next, 'store_revision');
    return next;
  }

  #now() {
    const value = this.#clock();
    check(Number.isSafeInteger(value) && value >= 0, 'invalid_clock');
    return value;
  }

  #actor(actor) {
    check(object(actor), 'unauthorized');
    opaqueId(actor.id, 'unauthorized');
    const type = actor.type ?? 'member';
    check(['member', 'declared', 'human', 'agent', 'review_agent'].includes(type), 'invalid_shape');
    return {id: actor.id, type};
  }

  #snapshot(read) {
    if (this.#db.isTransaction) return read();
    this.#db.exec('BEGIN');
    try {
      const result = read();
      check(!result?.then, 'async_snapshot_forbidden');
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #isBlocked(cardId) {
    const row = this.#db.prepare('SELECT blocked FROM visibility WHERE card_id = ?').get(cardId);
    return row?.blocked === 1;
  }

  #cardRow(cardId) {
    return this.#db.prepare(`SELECT c.*, COALESCE(v.blocked, 0) AS blocked, COALESCE(v.state_version, 0) AS state_version
      FROM cards c LEFT JOIN visibility v ON v.card_id = c.card_id WHERE c.card_id = ?`).get(cardId) ?? null;
  }

  #storeEvidence(ev, actorId, now) {
    const payloadDigest = evidenceDigest(ev);
    const existing = this.#db.prepare('SELECT payload_digest FROM evidence WHERE evidence_id = ?').get(ev.evidenceId);
    if (existing) {
      check(existing.payload_digest === payloadDigest, 'evidence_conflict');
      return false;
    }
    this.#db.prepare(`INSERT INTO evidence(evidence_id, source_kind, observed_at, excerpt, payload_digest, actor_id, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(ev.evidenceId, ev.sourceKind, ev.observedAt, ev.excerpt, payloadDigest, actorId, now);
    return true;
  }

  #isEvidenceAllowedForCard(cardId, evId, inlineEvidenceIds) {
    if (inlineEvidenceIds.has(evId)) return true;
    if (this.#db.prepare('SELECT 1 FROM card_evidence WHERE card_id = ? AND evidence_id = ?').get(cardId, evId)) return true;
    if (this.#db.prepare(`SELECT 1 FROM feedback_evidence fe
      JOIN feedbacks f ON f.feedback_id = fe.feedback_id
      WHERE f.card_id = ? AND fe.evidence_id = ?`).get(cardId, evId)) return true;
    return false;
  }

  #hydrateCard(row, {viewerId = null, targetRevision, pinned = false, maxRelationRowId = null, includeBlocked = false} = {}) {
    if (!row) return null;
    if (!includeBlocked && row.blocked === 1) return null;
    const revLimit = targetRevision ?? row.revision;
    if (revLimit > row.revision) return null;
    const isHistorical = pinned || revLimit < row.revision;

    const cardEvRows = this.#db.prepare(`SELECT e.evidence_id, e.source_kind, e.observed_at, e.excerpt
      FROM card_evidence ce
      JOIN evidence e ON e.evidence_id = ce.evidence_id
      WHERE ce.card_id = ? AND ce.added_revision <= ?
      ORDER BY ce.added_revision ASC, ce.attached_at ASC, e.evidence_id ASC`)
      .all(row.card_id, revLimit);

    const fbRows = this.#db.prepare(`SELECT * FROM feedbacks
      WHERE card_id = ? AND added_revision <= ?
      ORDER BY added_revision ASC, recorded_at ASC, feedback_id ASC`)
      .all(row.card_id, revLimit);

    const findFbEv = this.#db.prepare(`SELECT fe.evidence_id, e.source_kind, e.observed_at, e.excerpt
      FROM feedback_evidence fe
      JOIN evidence e ON e.evidence_id = fe.evidence_id
      WHERE fe.feedback_id = ?
      ORDER BY fe.ord ASC`);

    const evidenceMap = new Map();
    for (const ev of cardEvRows) {
      evidenceMap.set(ev.evidence_id, {
        evidenceId: ev.evidence_id,
        sourceKind: ev.source_kind,
        observedAt: ev.observed_at,
        excerpt: ev.excerpt,
      });
    }

    const feedbacks = fbRows.map(fb => {
      const evItems = findFbEv.all(fb.feedback_id);
      for (const ev of evItems) {
        if (!evidenceMap.has(ev.evidence_id)) {
          evidenceMap.set(ev.evidence_id, {
            evidenceId: ev.evidence_id,
            sourceKind: ev.source_kind,
            observedAt: ev.observed_at,
            excerpt: ev.excerpt,
          });
        }
      }
      return {
        feedbackId: fb.feedback_id,
        cardId: fb.card_id,
        actorType: fb.actor_type,
        actorId: fb.actor_id,
        recordedBy: fb.recorded_by,
        evaluatedAt: fb.evaluated_at,
        recordedAt: fb.recorded_at,
        basis: fb.basis,
        verdict: fb.verdict,
        comment: fb.comment,
        evidenceIds: evItems.map(ev => ev.evidence_id),
      };
    });

    // Always filter relations against CURRENT visibility so blocked endpoints never leak even in history.
    const relRows = isHistorical
      ? this.#db.prepare(`SELECT r.* FROM relations r
          WHERE r.from_id = ? AND r.added_revision <= ?
            AND (? = 1 OR (
              NOT EXISTS (SELECT 1 FROM visibility vf WHERE vf.card_id = r.from_id AND vf.blocked = 1)
              AND NOT EXISTS (SELECT 1 FROM visibility vt WHERE vt.card_id = r.to_id AND vt.blocked = 1)
            ))
          ORDER BY r.recorded_at ASC, r.relation_id ASC`).all(row.card_id, revLimit, includeBlocked ? 1 : 0)
      : maxRelationRowId !== null
        ? this.#db.prepare(`SELECT r.* FROM relations r
            WHERE (r.from_id = ? OR r.to_id = ?) AND r.rowid <= ?
              AND (? = 1 OR (
                NOT EXISTS (SELECT 1 FROM visibility vf WHERE vf.card_id = r.from_id AND vf.blocked = 1)
                AND NOT EXISTS (SELECT 1 FROM visibility vt WHERE vt.card_id = r.to_id AND vt.blocked = 1)
              ))
            ORDER BY r.recorded_at ASC, r.relation_id ASC`).all(row.card_id, row.card_id, maxRelationRowId, includeBlocked ? 1 : 0)
        : this.#db.prepare(`SELECT r.* FROM relations r
            WHERE (r.from_id = ? OR r.to_id = ?)
              AND (? = 1 OR (
                NOT EXISTS (SELECT 1 FROM visibility vf WHERE vf.card_id = r.from_id AND vf.blocked = 1)
                AND NOT EXISTS (SELECT 1 FROM visibility vt WHERE vt.card_id = r.to_id AND vt.blocked = 1)
              ))
            ORDER BY r.recorded_at ASC, r.relation_id ASC`).all(row.card_id, row.card_id, includeBlocked ? 1 : 0);

    const relations = relRows.map(rel => ({
      relationId: rel.relation_id,
      fromId: rel.from_id,
      toId: rel.to_id,
      description: rel.description,
      actorId: rel.actor_id,
      recordedAt: rel.recorded_at,
    }));

    const view = {
      cardId: row.card_id,
      revision: isHistorical ? revLimit : row.revision,
      contentRevision: row.content_revision,
      shareScope: row.share_scope,
      kind: row.kind,
      title: row.title,
      content: row.content,
      applicability: row.applicability,
      ...(row.pitfall_json !== null ? {pitfall: JSON.parse(row.pitfall_json)} : {}),
      sourceType: row.source_type,
      createdAt: row.created_at,
      firstSourceAt: row.first_source_at,
      lastSourceAt: row.last_source_at,
      sourceTime: JSON.parse(row.source_time_json),
      evidence: [...evidenceMap.values()],
      feedbacks,
      relations,
      hasRefutation: feedbacks.some(fb => fb.verdict === 'refuted'),
      ...(viewerId !== null ? {isMine: row.author_actor_id === viewerId} : {}),
    };
    return view;
  }

  #visibleCards(viewerId, cardId) {
    const rows = this.#db.prepare(`SELECT c.*, 0 AS blocked, COALESCE(v.state_version, 0) AS state_version
      FROM cards c
      LEFT JOIN visibility v ON v.card_id = c.card_id
      WHERE COALESCE(v.blocked, 0) = 0
      ${cardId === undefined ? '' : 'AND c.card_id = ?'}
      ORDER BY c.card_id ASC`).all(...(cardId === undefined ? [] : [cardId]));
    return rows.map(row => this.#hydrateCard(row, {viewerId}));
  }

  #paginateCards(cards, {cursor, binding, baseIncomplete = false}) {
    let cardOffset = 0;
    let evOffset = 0;
    let fbOffset = 0;
    let relOffset = 0;
    if (cursor !== undefined) {
      const parsed = verifyCursor(this.#cursorSecret, cursor, binding);
      cardOffset = parsed.cardOffset;
      evOffset = parsed.evOffset;
      fbOffset = parsed.fbOffset;
      relOffset = parsed.relOffset;
    }

    if (cardOffset >= cards.length) {
      return emptyPage(baseIncomplete);
    }

    // Reserve the real signed cursor length using worst-case offset widths so paged responses stay <= MAX_PAGE_CHARS.
    const maxCursorSample = signCursor(this.#cursorSecret, {
      ...binding,
      cardOffset: 999999,
      evOffset: 999999,
      fbOffset: 999999,
      relOffset: 999999,
    });
    const fullSize = (list, cur, inc) => JSON.stringify({items: list, nextCursor: cur, incomplete: inc}).length;
    const items = [];
    let index = cardOffset;
    let nextCursorPayload = null;

    while (index < cards.length) {
      const card = cards[index];
      const startEv = index === cardOffset ? evOffset : 0;
      const startFb = index === cardOffset ? fbOffset : 0;
      const startRel = index === cardOffset ? relOffset : 0;
      const isFreshCard = startEv === 0 && startFb === 0 && startRel === 0;
      const isLastCard = index === cards.length - 1;

      if (isFreshCard) {
        const candidateList = [...items, card];
        if (isLastCard && fullSize(candidateList, null, baseIncomplete) <= MAX_PAGE_CHARS) {
          items.push(card);
          index++;
          continue;
        }
        if (fullSize(candidateList, maxCursorSample, true) <= MAX_PAGE_CHARS) {
          items.push(card);
          index++;
          continue;
        }
        if (items.length > 0) {
          nextCursorPayload = {...binding, cardOffset: index, evOffset: 0, fbOffset: 0, relOffset: 0};
          break;
        }
      }

      const emptyWithCursor = fullSize(items, maxCursorSample, true);
      const separatorOverhead = items.length > 0 ? 1 : 0;
      const remaining = Math.max(512, MAX_PAGE_CHARS - emptyWithCursor - separatorOverhead);
      const sliced = sliceCardIntoPage(card, {startEv, startFb, startRel, budgetChars: remaining});
      if (isLastCard && sliced.done && fullSize([...items, sliced.card], null, baseIncomplete) <= MAX_PAGE_CHARS) {
        items.push(sliced.card);
        index++;
        evOffset = 0;
        fbOffset = 0;
        relOffset = 0;
        break;
      }
      items.push(sliced.card);
      if (!sliced.done) {
        nextCursorPayload = {...binding, cardOffset: index, ...sliced.next};
        break;
      }
      index++;
      evOffset = 0;
      fbOffset = 0;
      relOffset = 0;
      if (index < cards.length) {
        nextCursorPayload = {...binding, cardOffset: index, evOffset: 0, fbOffset: 0, relOffset: 0};
        break;
      }
    }

    const nextCursor = nextCursorPayload ? signCursor(this.#cursorSecret, nextCursorPayload) : null;
    return {
      items,
      nextCursor,
      incomplete: Boolean(baseIncomplete || nextCursor !== null),
    };
  }

  #parseExecuteEnvelope(command) {
    check(object(command), 'invalid_shape');
    exact(command, ['operationId', 'action', 'cardId', 'entityId', 'payload']);
    const operationId = opaqueId(command.operationId, 'invalid_id');
    const action = command.action;
    check(['add', 'observe', 'feedback', 'link'].includes(action), 'invalid_operation');
    const cardId = opaqueId(command.cardId, 'invalid_id');
    const entityId = command.entityId === undefined ? undefined : opaqueId(command.entityId, 'invalid_id');
    check(object(command.payload), 'invalid_shape');
    const payloadHash = digest({
      teamId: this.#scope.teamId,
      projectId: this.#scope.projectId,
      operation: 'execute',
      operationId,
      action,
      cardId,
      entityId: entityId ?? null,
      payload: command.payload,
    });
    return {operationId, action, cardId, entityId, payloadHash};
  }

  peekReceipt(command, actor) {
    const caller = this.#actor(actor);
    const {operationId, payloadHash} = this.#parseExecuteEnvelope(command);
    const existingReceipt = this.#db.prepare(
      'SELECT payload_hash, receipt_json FROM receipts WHERE actor_id = ? AND operation_id = ?',
    ).get(caller.id, operationId);
    if (!existingReceipt) return {hit: false};
    check(existingReceipt.payload_hash === payloadHash, 'idempotency_conflict');
    return {hit: true, receipt: JSON.parse(existingReceipt.receipt_json)};
  }

  prepare(command, provider, signal) {
    return prepareVector(command, provider, signal);
  }

  execute(command, actor, {prepared} = {}) {
    const caller = this.#actor(actor);
    const {operationId, action, cardId, entityId, payloadHash} = this.#parseExecuteEnvelope(command);

    this.#db.exec('BEGIN IMMEDIATE');
    try {
      // 1. Check receipt FIRST before any mutable state, version, or visibility checks.
      const existingReceipt = this.#db.prepare(
        'SELECT payload_hash, receipt_json FROM receipts WHERE actor_id = ? AND operation_id = ?',
      ).get(caller.id, operationId);
      if (existingReceipt) {
        check(existingReceipt.payload_hash === payloadHash, 'idempotency_conflict');
        this.#db.exec('COMMIT');
        return JSON.parse(existingReceipt.receipt_json);
      }

      const payload = validateEntity(command.payload);
      const now = this.#now();
      let receipt;
      let mutated = false;

      if (action === 'add') {
        check(entityId === undefined, 'invalid_shape');
        check(Object.hasOwn(payload, 'card') && Object.hasOwn(payload, 'evidence'), 'invalid_shape');
        const bodyDigest = cardBodyDigest(payload.card);
        const existingCard = this.#cardRow(cardId);
        if (existingCard) {
          check(existingCard.blocked !== 1, 'blocked');
          check(existingCard.author_actor_id === caller.id, 'forbidden');
          check(existingCard.body_digest === bodyDigest, 'body_conflict');
          const existingEvIds = new Set(
            this.#db.prepare('SELECT evidence_id FROM card_evidence WHERE card_id = ?').all(cardId).map(r => r.evidence_id),
          );
          const sameEvidence = payload.evidence.every(ev => {
            if (!existingEvIds.has(ev.evidenceId)) return false;
            const row = this.#db.prepare('SELECT payload_digest FROM evidence WHERE evidence_id = ?').get(ev.evidenceId);
            return row?.payload_digest === evidenceDigest(ev);
          }) && payload.evidence.length === existingEvIds.size;
          check(sameEvidence, 'body_conflict');
          receipt = {operationId, cardId, revision: existingCard.revision};
        } else {
          const {firstSourceAt, lastSourceAt, sourceTime} = learningSourceTimeOf(payload.evidence);
          const createdAt = payload.card.createdAt ?? now;
          const pitfallJson = payload.card.pitfall ? canonical(payload.card.pitfall) : null;
          this.#db.prepare(`INSERT INTO cards(
            card_id, share_scope, kind, title, content, applicability, pitfall_json,
            source_type, author_actor_id, author_actor_type, created_at, content_revision, revision,
            first_source_at, last_source_at, source_time_json, body_digest
          ) VALUES (?, 'shareable', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?)`)
            .run(
              cardId,
              payload.card.kind,
              payload.card.title,
              payload.card.content,
              payload.card.applicability,
              pitfallJson,
              payload.card.sourceType,
              caller.id,
              caller.type,
              createdAt,
              firstSourceAt,
              lastSourceAt,
              canonical(sourceTime),
              bodyDigest,
            );
          for (const ev of payload.evidence) {
            this.#storeEvidence(ev, caller.id, now);
            this.#db.prepare(`INSERT INTO card_evidence(card_id, evidence_id, attached_by, attached_at, added_revision, operation_id)
              VALUES (?, ?, ?, ?, 1, ?)`)
              .run(cardId, ev.evidenceId, caller.id, now, operationId);
          }
          this.#db.prepare('INSERT INTO visibility(card_id, blocked, state_version) VALUES (?, 0, 0)').run(cardId);
          this.#db.prepare('INSERT INTO search_index(card_id, title, content, applicability) VALUES (?, ?, ?, ?)')
            .run(cardId, payload.card.title, payload.card.content, payload.card.applicability);
          this.#vectors.save({
            cardId,
            revision: 1,
            title: payload.card.title,
            content: payload.card.content,
            applicability: payload.card.applicability,
            ...(payload.card.pitfall ? {pitfall: payload.card.pitfall} : {}),
          }, prepared);
          mutated = true;
          receipt = {operationId, cardId, revision: 1};
        }
      } else if (action === 'observe') {
        check(entityId === undefined, 'invalid_shape');
        check(Object.keys(payload).length === 1 && Object.hasOwn(payload, 'evidence'), 'invalid_shape');
        const target = this.#cardRow(cardId);
        check(target, 'not_found');
        check(target.blocked !== 1, 'blocked');

        const nextRevision = target.revision + 1;
        let attachedAny = false;
        for (const ev of payload.evidence) {
          this.#storeEvidence(ev, caller.id, now);
          const info = this.#db.prepare(`INSERT OR IGNORE INTO card_evidence(card_id, evidence_id, attached_by, attached_at, added_revision, operation_id)
            VALUES (?, ?, ?, ?, ?, ?)`)
            .run(cardId, ev.evidenceId, caller.id, now, nextRevision, operationId);
          if (info.changes > 0) attachedAny = true;
        }
        let finalRevision = target.revision;
        if (attachedAny) {
          this.#db.prepare('UPDATE cards SET revision = ? WHERE card_id = ?').run(nextRevision, cardId);
          this.#db.prepare('UPDATE learning_vector_state SET revision = ? WHERE card_id = ?').run(nextRevision, cardId);
          finalRevision = nextRevision;
          mutated = true;
        }
        receipt = {operationId, cardId, revision: finalRevision};
      } else if (action === 'feedback') {
        check(Object.hasOwn(payload, 'feedback') && Object.hasOwn(payload, 'evidence'), 'invalid_shape');
        const fb = payload.feedback;
        check(entityId === undefined || entityId === fb.feedbackId, 'invalid_id');
        const target = this.#cardRow(cardId);
        check(target, 'not_found');
        check(target.blocked !== 1, 'blocked');

        const fbDigest = digest({
          cardId,
          actorType: caller.type,
          actorId: caller.id,
          verdict: fb.verdict,
          comment: fb.comment,
          basis: fb.basis,
          evaluatedAt: fb.evaluatedAt,
          evidenceIds: fb.evidenceIds,
        });
        const existingFb = this.#db.prepare('SELECT card_id, actor_id, payload_digest FROM feedbacks WHERE feedback_id = ?').get(fb.feedbackId);
        if (existingFb) {
          check(
            existingFb.card_id === cardId &&
            existingFb.actor_id === caller.id &&
            existingFb.payload_digest === fbDigest,
            'entity_conflict',
          );
          receipt = {operationId, cardId, revision: target.revision, entityId: fb.feedbackId};
        } else {
          const inlineEvidenceIds = new Set(payload.evidence.map(ev => ev.evidenceId));
          for (const evId of fb.evidenceIds) {
            check(this.#isEvidenceAllowedForCard(cardId, evId, inlineEvidenceIds), 'invalid_evidence');
          }
          for (const ev of payload.evidence) this.#storeEvidence(ev, caller.id, now);
          const nextRevision = target.revision + 1;
          this.#db.prepare(`INSERT INTO feedbacks(
            feedback_id, card_id, actor_type, actor_id, recorded_by, evaluated_at, recorded_at,
            added_revision, basis, verdict, comment, operation_id, payload_digest
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(
              fb.feedbackId,
              cardId,
              caller.type,
              caller.id,
              caller.id,
              fb.evaluatedAt,
              now,
              nextRevision,
              fb.basis,
              fb.verdict,
              fb.comment,
              operationId,
              fbDigest,
            );
          for (let ord = 0; ord < fb.evidenceIds.length; ord++) {
            this.#db.prepare('INSERT INTO feedback_evidence(feedback_id, evidence_id, ord) VALUES (?, ?, ?)')
              .run(fb.feedbackId, fb.evidenceIds[ord], ord);
          }
          this.#db.prepare('UPDATE cards SET revision = ? WHERE card_id = ?').run(nextRevision, cardId);
          this.#db.prepare('UPDATE learning_vector_state SET revision = ? WHERE card_id = ?').run(nextRevision, cardId);
          mutated = true;
          receipt = {operationId, cardId, revision: nextRevision, entityId: fb.feedbackId};
        }
      } else {
        // link
        check(Object.keys(payload).length === 1 && Object.hasOwn(payload, 'relation'), 'invalid_shape');
        const rel = payload.relation;
        check(cardId === rel.fromId, 'invalid_ref');
        check(entityId === undefined || entityId === rel.relationId, 'invalid_id');
        check(rel.fromId !== rel.toId, 'invalid_ref');

        const fromCard = this.#cardRow(rel.fromId);
        const toCard = this.#cardRow(rel.toId);
        check(fromCard && toCard, 'not_found');
        check(fromCard.blocked !== 1 && toCard.blocked !== 1, 'blocked');

        const relDigest = digest({
          fromId: rel.fromId,
          toId: rel.toId,
          description: rel.description,
          actorId: caller.id,
        });
        const existingRel = this.#db.prepare('SELECT payload_digest FROM relations WHERE relation_id = ?').get(rel.relationId);
        if (existingRel) {
          check(existingRel.payload_digest === relDigest, 'entity_conflict');
          receipt = {operationId, cardId: rel.fromId, revision: fromCard.revision, entityId: rel.relationId};
        } else {
          const nextRevision = fromCard.revision + 1;
          this.#db.prepare(`INSERT INTO relations(
            relation_id, from_id, to_id, description, actor_id, recorded_at, added_revision, operation_id, payload_digest
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(rel.relationId, rel.fromId, rel.toId, rel.description, caller.id, now, nextRevision, operationId, relDigest);
          this.#db.prepare('UPDATE cards SET revision = ? WHERE card_id = ?').run(nextRevision, rel.fromId);
          this.#db.prepare('UPDATE learning_vector_state SET revision = ? WHERE card_id = ?').run(nextRevision, rel.fromId);
          mutated = true;
          receipt = {operationId, cardId: rel.fromId, revision: nextRevision, entityId: rel.relationId};
        }
      }

      const storeRevision = mutated ? Number(this.#bumpStoreRevision()) : Number(this.revision);
      this.#db.prepare('INSERT INTO receipts(actor_id, operation_id, payload_hash, receipt_json, store_revision) VALUES (?, ?, ?, ?, ?)')
        .run(caller.id, operationId, payloadHash, canonical(receipt), storeRevision);
      this.#db.exec('COMMIT');
      return receipt;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  status(cardIds, actor) {
    const caller = this.#actor(actor);
    check(Array.isArray(cardIds) && cardIds.length >= 1 && cardIds.length <= MAX_STATUS_BATCH, 'invalid_shape');
    const validated = cardIds.map(cardId => opaqueId(cardId, 'invalid_id'));
    return this.#snapshot(() => {
      const items = validated.map(cardId => {
        const row = this.#cardRow(cardId);
        if (!row) return {cardId, state: 'missing', stateVersion: 0};
        if (row.blocked === 1) return {cardId, state: 'blocked', stateVersion: row.state_version};
        return {
          cardId,
          state: 'visible',
          stateVersion: row.state_version,
          revision: row.revision,
          isMine: row.author_actor_id === caller.id,
        };
      });
      return {items};
    });
  }

  detail(cardId, actor, options = {}) {
    const caller = this.#actor(actor);
    const cleanId = opaqueId(cardId, 'invalid_id');
    check(object(options), 'invalid_shape');
    exact(options, ['revision', 'cursor']);
    const {revision, cursor} = options;
    if (revision !== undefined) {
      check(Number.isSafeInteger(revision) && revision > 0, 'invalid_revision');
    }
    return this.#snapshot(() => {
      const row = this.#cardRow(cleanId);
      if (!row || row.blocked === 1) return emptyPage(false);
      const pinned = revision !== undefined;
      let resolvedRevision = revision ?? row.revision;
      let maxRelationRowId = pinned
        ? null
        : (this.#db.prepare('SELECT COALESCE(MAX(rowid), 0) AS maxRowId FROM relations').get()?.maxRowId ?? 0);
      if (cursor !== undefined) {
        const baseBinding = {
          op: 'detail',
          actorId: caller.id,
          teamId: this.#scope.teamId,
          projectId: this.#scope.projectId,
          cardId: cleanId,
          requestedRevision: revision ?? null,
        };
        const parsed = verifyCursor(this.#cursorSecret, cursor, baseBinding);
        check(Number.isSafeInteger(parsed.resolvedRevision) && parsed.resolvedRevision > 0, 'invalid_cursor');
        resolvedRevision = parsed.resolvedRevision;
        if (!pinned) {
          check(Number.isSafeInteger(parsed.maxRelationRowId) && parsed.maxRelationRowId >= 0, 'invalid_cursor');
          maxRelationRowId = parsed.maxRelationRowId;
        }
      }
      if (resolvedRevision > row.revision) return emptyPage(false);
      const card = this.#hydrateCard(row, {
        viewerId: caller.id,
        targetRevision: resolvedRevision,
        pinned,
        maxRelationRowId,
      });
      if (!card) return emptyPage(false);
      return this.#paginateCards([card], {
        cursor,
        binding: {
          op: 'detail',
          actorId: caller.id,
          teamId: this.#scope.teamId,
          projectId: this.#scope.projectId,
          cardId: cleanId,
          requestedRevision: revision ?? null,
          resolvedRevision,
          ...(!pinned ? {maxRelationRowId} : {}),
        },
      });
    });
  }

  browse({query, page, limit, filter, threshold = 0.74}, actor) {
    const caller = this.#actor(actor);
    check([10, 20, 50].includes(limit) && Number.isSafeInteger(page) && page > 0 && Number.isSafeInteger(page * limit), 'invalid_limit');
    check(['all', 'published', 'pitfall'].includes(filter), 'invalid_shape');
    check(typeof query === 'string' ? query.length <= 512 : object(query), 'invalid_query');
    return this.#snapshot(() => {
      const visible = this.#visibleCards(caller.id);
      const candidates = filter === 'pitfall' ? visible.filter(c => c.kind === 'pitfall') : visible;
      let ranked = candidates, incomplete = false;
      if (typeof query !== 'string') {
        const result = this.#vectors.rank(candidates, query, threshold);
        ranked = result.cards;
        incomplete = result.incomplete;
      } else if (query.trim()) {
        ranked = rankLexical(candidates.map(c => ({body: JSON.stringify(c)})), query.trim(), candidates.length);
      }
      const matched = ranked.length;
      const current = Math.min(page, Math.ceil(matched / limit) || 1);
      const items = ranked.slice((current - 1) * limit, current * limit).map(c => ({
        cardId: c.cardId, revision: c.revision, shareScope: c.shareScope, kind: c.kind,
        title: c.title, content: c.content.slice(0, 512), isMine: c.isMine,
        evidenceCount: c.evidence.length, hasRefutation: c.hasRefutation,
        verified: !c.hasRefutation && c.feedbacks.some(f => f.verdict === 'verified'),
      }));
      return {total: visible.length, matched, page: current, items, incomplete};
    });
  }

  search(query, actor, options = {}) {
    const caller = this.#actor(actor);
    check(typeof query === 'string' && query.length <= 512, 'invalid_query');
    check(object(options), 'invalid_shape');
    exact(options, ['limit', 'cursor']);
    const limit = options.limit ?? 5;
    check(Number.isInteger(limit) && limit >= 1 && limit <= 10, 'invalid_limit');
    const queryDigest = digest(query.trim());
    return this.#snapshot(() => {
      const allVisible = this.#visibleCards(caller.id);
      let matched;
      if (query.trim()) {
        const rows = allVisible.map(card => ({body: JSON.stringify(card)}));
        matched = rankLexical(rows, query.trim(), limit);
      } else {
        matched = allVisible.slice(0, limit);
      }
      return this.#paginateCards(matched, {
        cursor: options.cursor,
        binding: {
          op: 'search',
          actorId: caller.id,
          teamId: this.#scope.teamId,
          projectId: this.#scope.projectId,
          queryDigest,
          limit,
        },
      });
    });
  }

  semanticSearch(query, actor, options = {}) {
    const caller = this.#actor(actor);
    check(object(options), 'invalid_shape');
    exact(options, ['threshold', 'limit', 'cursor']);
    const threshold = options.threshold ?? 0.74;
    const limit = options.limit ?? 5;
    check(Number.isInteger(limit) && limit >= 1 && limit <= 10, 'invalid_limit');
    check(typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= -1 && threshold <= 1, 'invalid_threshold');
    const queryDigest = digest({
      fingerprint: query?.fingerprint,
      vectors: query?.vectors,
      threshold,
      limit,
    });
    return this.#snapshot(() => {
      const visible = this.#visibleCards(caller.id);
      const found = this.#vectors.search(visible, query, {limit, threshold});
      return this.#paginateCards(found.cards, {
        cursor: options.cursor,
        binding: {
          op: 'semanticSearch',
          actorId: caller.id,
          teamId: this.#scope.teamId,
          projectId: this.#scope.projectId,
          queryDigest,
          limit,
        },
        baseIncomplete: found.incomplete,
      });
    });
  }

  async backfill(provider, {limit = 20, cursor = '', signal} = {}) {
    const model = fingerprint(provider?.fingerprint);
    check(Number.isInteger(limit) && limit >= 1 && limit <= 100, 'invalid_limit');
    check(typeof cursor === 'string', 'invalid_cursor');
    signal?.throwIfAborted();

    const batch = this.#snapshot(() => {
      const out = [];
      const rows = this.#db.prepare(`SELECT c.* FROM cards c
        LEFT JOIN visibility v ON v.card_id = c.card_id
        WHERE COALESCE(v.blocked, 0) = 0 AND c.card_id > ?
        ORDER BY c.card_id ASC`).all(cursor);
      for (const row of rows) {
        if (this.#vectors.missing(row.card_id, model)) {
          out.push({
            cardId: row.card_id,
            revision: row.revision,
            title: row.title,
            content: row.content,
            applicability: row.applicability,
            ...(row.pitfall_json !== null ? {pitfall: JSON.parse(row.pitfall_json)} : {}),
          });
        }
        if (out.length === limit) break;
      }
      return out;
    });

    let indexed = 0;
    for (const card of batch) {
      signal?.throwIfAborted();
      const prepared = await prepareTextVector(cardText(card), provider, signal);
      signal?.throwIfAborted();
      this.#db.exec('BEGIN IMMEDIATE');
      try {
        const current = this.#cardRow(card.cardId);
        if (current && current.blocked !== 1 && current.revision === card.revision) {
          this.#vectors.save(card, prepared);
          if (!this.#vectors.missing(card.cardId, model)) indexed++;
        }
        this.#db.exec('COMMIT');
      } catch (error) {
        if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
        throw error;
      }
    }

    let incomplete = false;
    let more = false;
    const last = batch.at(-1)?.cardId ?? cursor;
    this.#snapshot(() => {
      const rows = this.#db.prepare(`SELECT c.card_id FROM cards c
        LEFT JOIN visibility v ON v.card_id = c.card_id
        WHERE COALESCE(v.blocked, 0) = 0
        ORDER BY c.card_id ASC`).all();
      for (const row of rows) {
        if (this.#vectors.missing(row.card_id, model)) {
          incomplete = true;
          if (row.card_id > last) more = true;
        }
      }
    });
    return {indexed, processed: batch.length, cursor: more ? last : null, incomplete};
  }

  adminList({query = '', status = 'all', page = 1, pageSize = 20} = {}) {
    check(typeof query === 'string' && query.length <= 512, 'invalid_query');
    check(['all', 'normal', 'blocked'].includes(status), 'invalid_status');
    check(Number.isSafeInteger(page) && page >= 1 && Number.isSafeInteger(pageSize) && pageSize >= 1, 'invalid_page');
    const size = Math.min(pageSize, 50);
    const offset = (page - 1) * size;
    const keyword = query.toLowerCase();
    const filter = "LEFT JOIN visibility v ON v.card_id = c.card_id WHERE (? = 'all' OR COALESCE(v.blocked, 0) = ?)";
    const args = [status, status === 'blocked' ? 1 : 0];
    const item = row => ({
      cardId: row.card_id,
      title: row.title,
      shareScope: row.share_scope,
      blocked: Boolean(row.blocked),
      stateVersion: row.state_version ?? 0,
      revision: row.revision,
    });
    return this.#snapshot(() => {
      if (!keyword) {
        const {total} = this.#db.prepare(`SELECT COUNT(*) AS total FROM cards c ${filter}`).get(...args);
        if (offset >= total) return {items: [], total};
        const rows = this.#db.prepare(`SELECT c.card_id, c.title, c.share_scope, c.revision,
          COALESCE(v.blocked, 0) AS blocked, COALESCE(v.state_version, 0) AS state_version
          FROM cards c ${filter} ORDER BY c.card_id ASC LIMIT ? OFFSET ?`).all(...args, size, offset);
        return {items: rows.map(item), total};
      }
      let total = 0;
      const items = [];
      const rows = this.#db.prepare(`SELECT c.card_id, c.title, c.content, c.share_scope, c.revision,
        COALESCE(v.blocked, 0) AS blocked, COALESCE(v.state_version, 0) AS state_version
        FROM cards c ${filter} ORDER BY c.card_id ASC`).iterate(...args);
      for (const row of rows) {
        if (!row.title.toLowerCase().includes(keyword) && !row.content.toLowerCase().includes(keyword)) continue;
        if (total >= offset && items.length < size) items.push(item(row));
        total++;
      }
      return {items, total};
    });
  }

  adminDetail(cardId) {
    const cleanId = opaqueId(cardId, 'invalid_id');
    return this.#snapshot(() => {
      const row = this.#cardRow(cleanId);
      if (!row) return null;
      const card = this.#hydrateCard(row, {viewerId: null, includeBlocked: true});
      const audit = this.#db.prepare(`SELECT actor_id AS actorId, at, blocked
        FROM visibility_audit WHERE card_id = ? ORDER BY state_version DESC LIMIT ?`)
        .all(cleanId, VISIBILITY_AUDIT_LIMIT)
        .reverse()
        .map(entry => ({...entry, blocked: Boolean(entry.blocked)}));
      const feedbackAudit = this.#db.prepare(`SELECT feedback_id AS feedbackId, actor_id AS actorId, role, at, verdict, basis, comment
        FROM admin_feedback_audit WHERE card_id = ? ORDER BY at ASC, feedback_id ASC`)
        .all(cleanId);
      return {
        card,
        blocked: row.blocked === 1,
        stateVersion: row.state_version,
        audit,
        feedbackAudit,
      };
    });
  }

  setVisibility(cardId, options, actor) {
    check(object(actor), 'unauthorized');
    opaqueId(actor.id, 'unauthorized');
    check(['contributor', 'reviewer'].includes(actor.role), 'forbidden');
    const cleanId = opaqueId(cardId, 'invalid_id');
    exact(options, ['blocked', 'expectedStateVersion']);
    const {blocked, expectedStateVersion} = options;
    check(typeof blocked === 'boolean', 'invalid_shape');
    check(Number.isSafeInteger(expectedStateVersion) && expectedStateVersion >= 0, 'invalid_state_version');
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.#cardRow(cleanId);
      check(current, 'not_found');
      let stateVersion = current.state_version;
      check(stateVersion === expectedStateVersion, 'state_version_conflict');
      if (Boolean(current.blocked) !== blocked) {
        stateVersion++;
        const at = this.#now();
        const value = blocked ? 1 : 0;
        this.#db.prepare(`INSERT INTO visibility(card_id, blocked, state_version) VALUES (?, ?, ?)
          ON CONFLICT(card_id) DO UPDATE SET blocked = excluded.blocked, state_version = excluded.state_version`)
          .run(cleanId, value, stateVersion);
        this.#db.prepare('INSERT INTO visibility_audit(card_id, state_version, actor_id, at, blocked) VALUES (?, ?, ?, ?, ?)')
          .run(cleanId, stateVersion, actor.id, at, value);
      }
      const audit = this.#db.prepare(`SELECT actor_id AS actorId, at, blocked FROM visibility_audit
        WHERE card_id = ? ORDER BY state_version DESC LIMIT ?`)
        .all(cleanId, VISIBILITY_AUDIT_LIMIT)
        .reverse()
        .map(entry => ({...entry, blocked: Boolean(entry.blocked)}));
      this.#db.exec('COMMIT');
      return {blocked, stateVersion, audit};
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  adminFeedback(cardId, input, actor) {
    check(object(actor), 'unauthorized');
    opaqueId(actor.id, 'unauthorized');
    check(['contributor', 'reviewer'].includes(actor.role), 'forbidden');
    const cleanId = opaqueId(cardId, 'invalid_id');
    check(object(input), 'invalid_shape');
    exact(input, ['feedbackId', 'verdict', 'comment', 'basis', 'evaluatedAt', 'evidence', 'evidenceIds']);
    const feedbackId = input.feedbackId === undefined ? `fb_${randomUUID()}` : opaqueId(input.feedbackId, 'invalid_id');
    check(ENTITY_VERDICTS.includes(input.verdict), 'invalid_shape');
    const comment = text(input.comment, 2000);
    noSecrets(comment);
    const basis = input.basis === undefined ? 'user' : input.basis;
    check(ENTITY_BASES.includes(basis), 'invalid_shape');
    const evaluatedAt = input.evaluatedAt === undefined ? null : input.evaluatedAt;
    check(evaluatedAt === null || (Number.isSafeInteger(evaluatedAt) && evaluatedAt >= 0), 'invalid_shape');
    const evidenceList = input.evidence ?? [];
    check(Array.isArray(evidenceList) && evidenceList.length <= 32, 'invalid_evidence');
    const validatedEvidence = evidenceList.map(item => {
      exact(item, ['evidenceId', 'sourceKind', 'observedAt', 'excerpt']);
      const evId = opaqueId(item.evidenceId, 'invalid_evidence');
      check(typeof item.sourceKind === 'string' && SOURCE_KIND_PATTERN.test(item.sourceKind), 'invalid_evidence');
      noSecrets(item.sourceKind);
      check(item.observedAt === null || (Number.isSafeInteger(item.observedAt) && item.observedAt >= 0), 'invalid_evidence');
      const excerpt = text(item.excerpt, 2000);
      noSecrets(excerpt);
      return {evidenceId: evId, sourceKind: item.sourceKind, observedAt: item.observedAt, excerpt};
    });
    const extraEvidenceIds = input.evidenceIds ?? [];
    check(Array.isArray(extraEvidenceIds) && extraEvidenceIds.length <= 32, 'invalid_evidence');
    const cleanExtraIds = extraEvidenceIds.map(evId => opaqueId(evId, 'invalid_evidence'));
    const evidenceIds = [...new Set([...validatedEvidence.map(e => e.evidenceId), ...cleanExtraIds])];

    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const target = this.#cardRow(cleanId);
      check(target, 'not_found');
      const now = this.#now();
      const fbDigest = digest({
        cardId: cleanId,
        actorType: 'human',
        actorId: actor.id,
        verdict: input.verdict,
        comment,
        basis,
        evaluatedAt,
        evidenceIds,
      });
      const existing = this.#db.prepare('SELECT 1 FROM feedbacks WHERE feedback_id = ?').get(feedbackId);
      check(!existing, 'entity_conflict');

      const inlineEvidenceIds = new Set(validatedEvidence.map(ev => ev.evidenceId));
      for (const evId of evidenceIds) {
        check(this.#isEvidenceAllowedForCard(cleanId, evId, inlineEvidenceIds), 'invalid_evidence');
      }
      for (const ev of validatedEvidence) this.#storeEvidence(ev, actor.id, now);

      const nextRevision = target.revision + 1;
      const operationId = `admin_fb_${feedbackId}`;
      this.#db.prepare(`INSERT INTO feedbacks(
        feedback_id, card_id, actor_type, actor_id, recorded_by, evaluated_at, recorded_at,
        added_revision, basis, verdict, comment, operation_id, payload_digest
      ) VALUES (?, ?, 'human', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(feedbackId, cleanId, actor.id, actor.id, evaluatedAt, now, nextRevision, basis, input.verdict, comment, operationId, fbDigest);
      for (let ord = 0; ord < evidenceIds.length; ord++) {
        this.#db.prepare('INSERT INTO feedback_evidence(feedback_id, evidence_id, ord) VALUES (?, ?, ?)')
          .run(feedbackId, evidenceIds[ord], ord);
      }
      this.#db.prepare('INSERT INTO admin_feedback_audit(feedback_id, card_id, actor_id, role, at, verdict, basis, comment) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(feedbackId, cleanId, actor.id, actor.role, now, input.verdict, basis, comment);
      this.#db.prepare('UPDATE cards SET revision = ? WHERE card_id = ?').run(nextRevision, cleanId);
      this.#db.prepare('UPDATE learning_vector_state SET revision = ? WHERE card_id = ?').run(nextRevision, cleanId);
      this.#bumpStoreRevision();

      const audit = this.#db.prepare(`SELECT feedback_id AS feedbackId, actor_id AS actorId, role, at, verdict, basis, comment
        FROM admin_feedback_audit WHERE card_id = ? ORDER BY at ASC, feedback_id ASC`).all(cleanId);
      const feedback = {
        feedbackId,
        cardId: cleanId,
        actorType: 'human',
        actorId: actor.id,
        recordedBy: actor.id,
        evaluatedAt,
        recordedAt: now,
        basis,
        verdict: input.verdict,
        comment,
        evidenceIds,
      };
      this.#db.exec('COMMIT');
      return {feedback, audit, revision: nextRevision};
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  close() {
    this.#db.close();
  }
}
