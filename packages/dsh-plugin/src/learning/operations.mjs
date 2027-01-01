import {check, exact, MemoryError, noSecrets, object, text} from '../domain.mjs';

export const MAX_ID_LENGTH = 128;
export const MAX_OPERATIONS = 64;
export const MAX_REPORT_BYTES = 128 * 1024;
export const MAX_EVIDENCE = 32;
export const MAX_TITLE = 256;
export const MAX_CONTENT = 6000;
export const MAX_APPLICABILITY = 1000;
export const MAX_PITFALL_FIELD = 2000;
export const MAX_COMMENT = 2000;
export const MAX_DESCRIPTION = 2000;
export const MAX_SUMMARY = 2000;
export const MAX_QUOTE = 2000;

export const SHARE_SCOPES = Object.freeze(['personal', 'shareable']);
export const MEMORY_KINDS = Object.freeze(['fact', 'preference', 'pitfall']);
export const SOURCE_TYPES = Object.freeze(['user_assertion', 'agent_observation', 'agent_experience', 'agent_inference']);
export const VERDICTS = Object.freeze(['support', 'partial', 'oppose', 'uncertain', 'verified', 'refuted']);
export const FEEDBACK_BASES = Object.freeze(['execution', 'user', 'analysis']);

const PITFALL_KEYS = ['symptom', 'cause', 'resolution', 'verification'];
const ADD_KEYS = ['action', 'as', 'shareScope', 'kind', 'title', 'content', 'applicability', 'sourceType', 'pitfall', 'evidence'];
const OBSERVE_KEYS = ['action', 'target', 'evidence'];
const FEEDBACK_KEYS = ['action', 'target', 'verdict', 'comment', 'evidence', 'basis'];
const LINK_KEYS = ['action', 'from', 'to', 'description'];
const REPORT_KEYS = ['operations', 'summary'];
const REF_KEYS = ['domain', 'cardId'];
const PLACEHOLDER_TOKEN = /^(?:test(?:ing)?|dummy|placeholder|sample|todo|tbd|n\/a|none|null|foo|bar|baz|asdf|tmp|temp|测试|占位|示例)[.!?\d_-]*$/iu;

function isPlaceholderText(value) {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 24) return false;
  const words = trimmed.split(/\s+/u);
  return words.length <= 2 && words.every(word => PLACEHOLDER_TOKEN.test(word));
}

function isPlaceholderCard(title, content) {
  return isPlaceholderText(title) && isPlaceholderText(content);
}

function opaqueId(value, code = 'invalid_ref') {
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

function checkedText(value, max) {
  text(value, max);
  check(value.isWellFormed(), 'invalid_text');
  noSecrets(value);
  return value;
}

function checkSerializedSize(raw) {
  let serialized;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    throw new MemoryError('invalid_shape');
  }
  check(typeof serialized === 'string', 'invalid_shape');
  check(Buffer.byteLength(serialized, 'utf8') <= MAX_REPORT_BYTES, 'too_large');
}

function checkAliasUsable(ref, opIndex, aliasIndex) {
  if (aliasIndex.has(ref)) {
    check(aliasIndex.get(ref) < opIndex, 'invalid_ref');
  }
}

function parseRef(value, opIndex, aliasIndex) {
  if (typeof value === 'string') {
    opaqueId(value, 'invalid_ref');
    checkAliasUsable(value, opIndex, aliasIndex);
    return {normalized: value, identity: `str:${value}`};
  }
  check(object(value), 'invalid_ref');
  exact(value, REF_KEYS);
  check(value.domain === 'personal' || value.domain === 'team', 'invalid_ref');
  const cardId = opaqueId(value.cardId, 'invalid_ref');
  return {normalized: {domain: value.domain, cardId}, identity: `card:${cardId}`};
}

function parseEvidenceRef(value, opIndex, aliasIndex, allowOwnerEvidence = false) {
  if (typeof value === 'string') {
    opaqueId(value, 'invalid_ref');
    checkAliasUsable(value, opIndex, aliasIndex);
    return value;
  }
  check(object(value), 'invalid_evidence');
  if (value.kind === 'owner') {
    check(allowOwnerEvidence === true, 'invalid_evidence');
    exact(value, ['kind', 'quote']);
    return {kind: 'owner', quote: checkedText(value.quote, MAX_QUOTE)};
  }
  if (value.kind === 'user' || value.kind === 'assistant') {
    exact(value, ['kind', 'quote']);
    return {kind: value.kind, quote: checkedText(value.quote, MAX_QUOTE)};
  }
  if (value.kind === 'tool') {
    exact(value, ['kind', 'ordinal', 'quote']);
    check(Number.isSafeInteger(value.ordinal) && value.ordinal >= 1, 'invalid_evidence');
    return {kind: 'tool', ordinal: value.ordinal, quote: checkedText(value.quote, MAX_QUOTE)};
  }
  if (value.kind === 'known') {
    exact(value, ['kind', 'ref']);
    const ref = opaqueId(value.ref, 'invalid_ref');
    checkAliasUsable(ref, opIndex, aliasIndex);
    return {kind: 'known', ref};
  }
  throw new MemoryError('invalid_evidence');
}

function parseEvidenceList(list, opIndex, aliasIndex, allowOwnerEvidence = false) {
  check(Array.isArray(list) && list.length >= 1 && list.length <= MAX_EVIDENCE, 'invalid_evidence');
  return list.map(item => parseEvidenceRef(item, opIndex, aliasIndex, allowOwnerEvidence));
}

function parsePitfall(value, kind) {
  if (kind !== 'pitfall') {
    check(value === undefined, 'invalid_pitfall');
    return undefined;
  }
  check(object(value), 'invalid_pitfall');
  exact(value, PITFALL_KEYS);
  const pitfall = {};
  for (const key of PITFALL_KEYS) {
    pitfall[key] = checkedText(value[key], MAX_PITFALL_FIELD);
  }
  return pitfall;
}

function parseAdd(op, opIndex, aliasIndex) {
  exact(op, ADD_KEYS);
  check(SHARE_SCOPES.includes(op.shareScope), 'invalid_share_scope');
  check(MEMORY_KINDS.includes(op.kind), 'invalid_kind');
  const title = checkedText(op.title, MAX_TITLE);
  const content = checkedText(op.content, MAX_CONTENT);
  if (isPlaceholderCard(title, content)) {
    const err = new MemoryError('invalid_text');
    err.submitDetail = {opIndex, action: 'add', field: 'title/content', reason: 'placeholder'};
    throw err;
  }
  const applicability = checkedText(op.applicability, MAX_APPLICABILITY);
  check(SOURCE_TYPES.includes(op.sourceType), 'invalid_source');
  const pitfall = parsePitfall(op.pitfall, op.kind);
  const evidence = parseEvidenceList(op.evidence, opIndex, aliasIndex);
  const result = {
    action: 'add',
    ...(op.as !== undefined ? {as: op.as} : {}),
    shareScope: op.shareScope,
    kind: op.kind,
    title,
    content,
    applicability,
    sourceType: op.sourceType,
    ...(pitfall !== undefined ? {pitfall} : {}),
    evidence,
  };
  return result;
}

function parseObserve(op, opIndex, aliasIndex) {
  exact(op, OBSERVE_KEYS);
  const target = parseRef(op.target, opIndex, aliasIndex).normalized;
  const evidence = parseEvidenceList(op.evidence, opIndex, aliasIndex);
  return {action: 'observe', target, evidence};
}

function parseFeedback(op, opIndex, aliasIndex, allowOwnerEvidence = false) {
  exact(op, FEEDBACK_KEYS);
  const target = parseRef(op.target, opIndex, aliasIndex).normalized;
  check(VERDICTS.includes(op.verdict), 'invalid_shape');
  const comment = checkedText(op.comment, MAX_COMMENT);
  const basis = op.basis === undefined ? 'analysis' : op.basis;
  check(FEEDBACK_BASES.includes(basis), 'invalid_shape');
  const evidence = parseEvidenceList(op.evidence, opIndex, aliasIndex, allowOwnerEvidence);
  return {action: 'feedback', target, verdict: op.verdict, comment, evidence, basis};
}

function parseLink(op, opIndex, aliasIndex) {
  exact(op, LINK_KEYS);
  const from = parseRef(op.from, opIndex, aliasIndex);
  const to = parseRef(op.to, opIndex, aliasIndex);
  check(from.identity !== to.identity, 'invalid_ref');
  const description = checkedText(op.description, MAX_DESCRIPTION);
  return {action: 'link', from: from.normalized, to: to.normalized, description};
}

/** Validate an immutable-operation Report without semantic merging or text rewriting. */
export function parseReport(raw, options = {}) {
  check(object(raw), 'invalid_shape');
  exact(raw, REPORT_KEYS);
  checkSerializedSize(raw);
  check(Array.isArray(raw.operations), 'invalid_shape');
  check(raw.operations.length <= MAX_OPERATIONS, 'too_large');
  check(typeof raw.summary === 'string' && raw.summary.trim().length > 0, 'invalid_shape');
  const summary = checkedText(raw.summary, MAX_SUMMARY);

  const knownRefs = new Set(options.knownRefs ?? []);
  const aliasIndex = new Map();
  for (let i = 0; i < raw.operations.length; i++) {
    const op = raw.operations[i];
    check(object(op), 'invalid_shape');
    check(op.action === 'add' || op.action === 'observe' || op.action === 'feedback' || op.action === 'link', 'invalid_shape');
    if (op.action === 'add' && op.as !== undefined) {
      const alias = opaqueId(op.as, 'invalid_ref');
      check(!aliasIndex.has(alias) && !knownRefs.has(alias), 'invalid_ref');
      aliasIndex.set(alias, i);
    }
  }

  const allowOwnerEvidence = options.allowOwnerEvidence === true;
  const operations = raw.operations.map((op, i) => {
    try {
      if (op.action === 'add') return parseAdd(op, i, aliasIndex);
      if (op.action === 'observe') return parseObserve(op, i, aliasIndex);
      if (op.action === 'feedback') return parseFeedback(op, i, aliasIndex, allowOwnerEvidence);
      return parseLink(op, i, aliasIndex);
    } catch (error) {
      if (error && typeof error === 'object' && !error.submitDetail) {
        error.submitDetail = {opIndex: i, action: op.action};
      }
      throw error;
    }
  });

  return {operations, summary};
}
