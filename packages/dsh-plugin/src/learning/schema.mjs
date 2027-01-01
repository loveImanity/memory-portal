import {randomBytes} from 'node:crypto';
import {check} from '../domain.mjs';

export const LEARNING_FORMAT = 'memory-portal-learning/v4';
export const LEARNING_SCHEMA_VERSION = '1';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS identity(
  k INTEGER PRIMARY KEY CHECK(k = 1),
  secret TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cards(
  card_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  share_scope TEXT NOT NULL CHECK(share_scope IN ('personal', 'shareable')),
  kind TEXT NOT NULL CHECK(kind IN ('fact', 'preference', 'pitfall')),
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  applicability TEXT NOT NULL,
  pitfall_json TEXT,
  source_type TEXT NOT NULL CHECK(source_type IN ('user_assertion', 'agent_observation', 'agent_experience', 'agent_inference')),
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  content_revision INTEGER NOT NULL CHECK(content_revision = 1),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  first_source_at INTEGER CHECK(first_source_at IS NULL OR first_source_at >= 0),
  last_source_at INTEGER CHECK(last_source_at IS NULL OR last_source_at >= 0),
  source_time_json TEXT NOT NULL,
  body_digest TEXT NOT NULL,
  is_mine INTEGER NOT NULL DEFAULT 1 CHECK(is_mine IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_cards_workspace ON cards(workspace_id, card_id);

CREATE TRIGGER IF NOT EXISTS cards_immutable_body
BEFORE UPDATE ON cards
WHEN NEW.workspace_id IS NOT OLD.workspace_id
  OR NEW.share_scope IS NOT OLD.share_scope
  OR NEW.kind IS NOT OLD.kind
  OR NEW.title IS NOT OLD.title
  OR NEW.content IS NOT OLD.content
  OR NEW.applicability IS NOT OLD.applicability
  OR NEW.pitfall_json IS NOT OLD.pitfall_json
  OR NEW.source_type IS NOT OLD.source_type
  OR NEW.actor_type IS NOT OLD.actor_type
  OR NEW.actor_id IS NOT OLD.actor_id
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
  workspace_id TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  observed_at INTEGER CHECK(observed_at IS NULL OR observed_at >= 0),
  excerpt TEXT NOT NULL,
  payload_digest TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evidence_workspace ON evidence(workspace_id, evidence_id);

CREATE TABLE IF NOT EXISTS evidence_origins(
  evidence_id TEXT PRIMARY KEY REFERENCES evidence(evidence_id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  session_id TEXT,
  turn INTEGER,
  start_seq INTEGER,
  through_seq INTEGER,
  seq INTEGER,
  role TEXT,
  tool_call_id TEXT,
  tool_name TEXT,
  ordinal INTEGER,
  text_digest TEXT,
  locator TEXT,
  origin_digest TEXT NOT NULL,
  source_ref TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS card_evidence(
  card_id TEXT NOT NULL REFERENCES cards(card_id) ON DELETE CASCADE,
  evidence_id TEXT NOT NULL REFERENCES evidence(evidence_id) ON DELETE CASCADE,
  attached_by_type TEXT NOT NULL,
  attached_by_id TEXT NOT NULL,
  attached_at INTEGER NOT NULL CHECK(attached_at >= 0),
  operation_id TEXT NOT NULL,
  PRIMARY KEY(card_id, evidence_id)
);
CREATE INDEX IF NOT EXISTS idx_card_evidence_ev ON card_evidence(evidence_id);

CREATE TABLE IF NOT EXISTS feedbacks(
  feedback_id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(card_id) ON DELETE CASCADE,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  evaluated_at INTEGER CHECK(evaluated_at IS NULL OR evaluated_at >= 0),
  recorded_at INTEGER NOT NULL CHECK(recorded_at >= 0),
  basis TEXT NOT NULL CHECK(basis IN ('execution', 'user', 'analysis')),
  verdict TEXT NOT NULL CHECK(verdict IN ('support', 'partial', 'oppose', 'uncertain', 'verified', 'refuted')),
  comment TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedbacks_card ON feedbacks(card_id, recorded_at, feedback_id);

CREATE TABLE IF NOT EXISTS feedback_evidence(
  feedback_id TEXT NOT NULL REFERENCES feedbacks(feedback_id) ON DELETE CASCADE,
  evidence_id TEXT NOT NULL REFERENCES evidence(evidence_id) ON DELETE CASCADE,
  ord INTEGER NOT NULL CHECK(ord >= 0),
  PRIMARY KEY(feedback_id, evidence_id)
);
CREATE INDEX IF NOT EXISTS idx_feedback_evidence_ev ON feedback_evidence(evidence_id);

CREATE TABLE IF NOT EXISTS relations(
  relation_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  from_id TEXT NOT NULL,
  from_domain TEXT NOT NULL DEFAULT 'personal' CHECK(from_domain IN ('personal', 'team')),
  to_id TEXT NOT NULL,
  to_domain TEXT NOT NULL DEFAULT 'personal' CHECK(to_domain IN ('personal', 'team')),
  description TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  recorded_at INTEGER NOT NULL CHECK(recorded_at >= 0),
  operation_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  CHECK(from_id <> to_id)
);
CREATE INDEX IF NOT EXISTS idx_relations_from ON relations(from_id, recorded_at, relation_id);
CREATE INDEX IF NOT EXISTS idx_relations_to ON relations(to_id, recorded_at, relation_id);

CREATE TABLE IF NOT EXISTS visibility(
  card_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('visible', 'blocked')),
  state_version INTEGER NOT NULL CHECK(state_version >= 0),
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL CHECK(updated_at >= 0),
  reason TEXT,
  remote_sync_status TEXT NOT NULL DEFAULT 'local_only'
    CHECK(remote_sync_status IN ('local_only', 'verified', 'pending_remote_verify'))
);

CREATE TABLE IF NOT EXISTS visibility_audit(
  audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('visible', 'blocked')),
  state_version INTEGER NOT NULL CHECK(state_version >= 0),
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL CHECK(updated_at >= 0),
  reason TEXT,
  remote_sync_status TEXT NOT NULL
    CHECK(remote_sync_status IN ('local_only', 'verified', 'pending_remote_verify'))
);
CREATE INDEX IF NOT EXISTS idx_visibility_audit_card ON visibility_audit(card_id, audit_id);

CREATE TABLE IF NOT EXISTS attempts(
  attempt_key TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  key_kind TEXT NOT NULL CHECK(key_kind IN ('foreground', 'review', 'owner')),
  key_json TEXT NOT NULL,
  session_id TEXT,
  start_seq INTEGER,
  task_id TEXT,
  request_id TEXT,
  action TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('started', 'failed', 'committed', 'unknown')),
  code TEXT,
  payload_hash TEXT,
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  updated_at INTEGER NOT NULL CHECK(updated_at >= 0)
);
CREATE INDEX IF NOT EXISTS idx_attempts_turn ON attempts(workspace_id, key_kind, session_id, start_seq, created_at);
CREATE INDEX IF NOT EXISTS idx_attempts_key_json ON attempts(key_json);

CREATE TABLE IF NOT EXISTS receipts(
  attempt_key TEXT PRIMARY KEY REFERENCES attempts(attempt_key) ON DELETE CASCADE,
  payload_hash TEXT NOT NULL,
  request_hash TEXT,
  receipt_json TEXT NOT NULL,
  committed_at INTEGER NOT NULL CHECK(committed_at >= 0)
);

CREATE TABLE IF NOT EXISTS receipt_items(
  operation_id TEXT PRIMARY KEY,
  attempt_key TEXT NOT NULL REFERENCES attempts(attempt_key) ON DELETE CASCADE,
  seq_index INTEGER NOT NULL CHECK(seq_index >= 0),
  action TEXT NOT NULL,
  card_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision >= 0),
  entity_id TEXT,
  share_scope TEXT NOT NULL CHECK(share_scope IN ('personal', 'shareable')),
  local_state TEXT NOT NULL CHECK(local_state IN ('committed', 'not_applicable')),
  remote_state TEXT NOT NULL CHECK(remote_state IN ('not_applicable', 'committed', 'pending', 'failed', 'unknown')),
  code TEXT,
  payload_json TEXT,
  UNIQUE(attempt_key, seq_index)
);
CREATE INDEX IF NOT EXISTS idx_receipt_items_card ON receipt_items(card_id);

CREATE TABLE IF NOT EXISTS tasks(
  task_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK(trigger IN ('auto', 'manual', 'bulk')),
  redo INTEGER NOT NULL DEFAULT 0 CHECK(redo IN (0, 1)),
  fence TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('running', 'succeeded', 'failed', 'interrupted')),
  started_at INTEGER NOT NULL CHECK(started_at >= 0),
  deadline_at INTEGER NOT NULL CHECK(deadline_at >= 0),
  finished_at INTEGER,
  reason TEXT,
  stats_json TEXT,
  selection_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_scope ON tasks(workspace_id, session_id, state, deadline_at);

CREATE TABLE IF NOT EXISTS task_turns(
  task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn INTEGER NOT NULL CHECK(turn >= 0),
  start_seq INTEGER NOT NULL CHECK(start_seq >= 0),
  through_seq INTEGER NOT NULL CHECK(through_seq >= start_seq),
  PRIMARY KEY(task_id, turn, start_seq, through_seq)
);
CREATE INDEX IF NOT EXISTS idx_task_turns_lookup ON task_turns(workspace_id, session_id, turn, start_seq, through_seq);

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

/** Initialize and verify the v4 personal learning schema inside the caller's write transaction. */
export function initLearningSchema(db) {
  db.exec(SCHEMA_SQL);
  const receiptCols = db.prepare('PRAGMA table_info(receipts)').all();
  if (!receiptCols.some(col => col.name === 'request_hash')) {
    db.exec('ALTER TABLE receipts ADD COLUMN request_hash TEXT');
  }
  const format = db.prepare('SELECT value FROM meta WHERE key = ?').get('format');
  if (format) check(format.value === LEARNING_FORMAT, 'incompatible_library');
  else db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('format', LEARNING_FORMAT);

  const schemaVersion = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
  if (schemaVersion) check(schemaVersion.value === LEARNING_SCHEMA_VERSION, 'incompatible_library');
  else db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('schema_version', LEARNING_SCHEMA_VERSION);

  db.prepare('INSERT OR IGNORE INTO identity(k, secret) VALUES (1, ?)').run(randomBytes(32).toString('hex'));
  const secretRow = db.prepare('SELECT secret FROM identity WHERE k = 1').get();
  check(typeof secretRow?.secret === 'string' && /^[a-f0-9]{64}$/u.test(secretRow.secret), 'identity_unavailable');
  return Buffer.from(secretRow.secret, 'hex');
}
