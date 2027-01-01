import { createHash } from 'node:crypto';
export class MemoryError extends Error { constructor(code) { super(code); this.name = 'MemoryError'; this.code = code; } }
export function check(condition, code) { if (!condition) throw new MemoryError(code); }
export function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
export function exact(value, allowed) { check(object(value) && Object.keys(value).every(key => allowed.includes(key)), 'invalid_shape'); }
export function text(value, max = 4096) { check(typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value), 'invalid_text'); return value; }
export function id(value) { check(typeof value === 'string' && /^[\w.-]{1,128}$/u.test(value), 'invalid_id'); return value; }
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (object(value)) return '{' + Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',') + '}';
  check(value !== undefined && (typeof value !== 'number' || Number.isFinite(value)), 'invalid_json'); return JSON.stringify(value);
}
export function digest(value) { return createHash('sha256').update(canonical(value)).digest('hex'); }
export function validateScope(scope) {
  check(object(scope), 'invalid_scope');
  if(scope.kind === 'personal') { exact(scope,['kind','ownerId']); id(scope.ownerId); }
  else { exact(scope,['kind','teamId','projectId']); check(scope.kind === 'team','invalid_scope'); id(scope.teamId); id(scope.projectId); }
  return structuredClone(scope);
}
export const MAX_ENTITY_BYTES = 64 * 1024;
const MAX_ENTITY_ID = 128;
const MAX_ENTITY_EVIDENCE = 32;
const ENTITY_KINDS = ['fact', 'preference', 'pitfall'];
const ENTITY_SOURCE_TYPES = ['user_assertion', 'agent_observation', 'agent_experience', 'agent_inference'];
const ENTITY_VERDICTS = ['support', 'partial', 'oppose', 'uncertain', 'verified', 'refuted'];
const ENTITY_BASES = ['execution', 'user', 'analysis'];
const ENTITY_PITFALL_KEYS = ['symptom', 'cause', 'resolution', 'verification'];
const SOURCE_KIND_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/u;
const SECRET_PATTERN = /(?:sk-[A-Za-z0-9_-]{16,}|-----BEGIN .*PRIVATE KEY|Bearer\s+[A-Za-z0-9._-]{16,}|\b(?:gh[pousr]_[a-z0-9_]{12,}|github_pat_[a-z0-9_]{12,}|xox[bapsr]-[a-z0-9-]{12,}|AKIA[A-Z0-9]{16}|eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+)\b|(?:https?|ssh|ftp):\/\/[^\s/?#]+@|\b(?:password|passphrase|passwd|api[-_ ]?key|(?:access|refresh|auth|session)[-_ ]?token|client[-_ ]?secret|secret[-_ ]?key)\s*[:=]\s*\S+|\b(?:token|authorization)\s*[:=]\s*(?:\\?['"])?(?:basic\s+[A-Za-z0-9+/=]{8,}|(?:(?:token|apikey|digest)\s+)?(?=[A-Za-z0-9._+/=-]*(?:\d|[+/=]))[A-Za-z0-9._+/=-]{16,})(?=$|[\s'",;)}\\\]])|(?:密码|口令|访问令牌|密钥|凭证|验证码)\s*[:：=]\s*\S+)/iu;
export function noSecrets(value) {
  const sample = (typeof value === 'string' ? value : canonical(value)).normalize('NFKC');
  check(!SECRET_PATTERN.test(sample), 'secret_evidence');
}
export function declaredActorId(username) {
  check(typeof username==='string'&&username.length>0&&username.length<=128&&username.isWellFormed()&&
    username===username.trim()&&!/[\p{Cc}\p{Cf}]/u.test(username),'invalid_username');
  noSecrets(username);
  // Separate namespace from configured tokens and registration UUIDs, including for Unicode names.
  return `declared-${digest(username)}`;
}
export function validateEvidence(input, scope) {
  exact(input,['id','kind','visibility','excerpt',scope.kind==='team'?'username':'locator','observedAt','outcome']);
  id(input.id); text(input.excerpt,2000);
  if(scope.kind==='team') {
    text(input.username,128);
    check(input.username===input.username.trim()&&!/[\p{Cc}\p{Cf}]/u.test(input.username),'invalid_username');
  } else text(input.locator,512);
  check(['user-assertion','test-result','artifact','reproduction'].includes(input.kind),'invalid_evidence');
  if(input.visibility!==undefined) check(['personal','team'].includes(input.visibility),'invalid_evidence');
  check(Number.isSafeInteger(input.observedAt) && input.observedAt >= 0,'invalid_evidence');
  if(input.outcome!==undefined) check(['passed','failed','observed'].includes(input.outcome),'invalid_evidence');
  // Block obvious credentials without rewriting prose, paths, numbers, or timestamps.
  noSecrets(input);
  return structuredClone(input);
}
export function validateCard(input,scope,{maxEvidence=32}={}) {
  noSecrets(input);
  exact(input,['kind','title','content','applicability','pitfall','evidence']);
  check(['preference','fact','pitfall'].includes(input.kind),'invalid_kind');
  text(input.title,256);text(input.content,6000);text(input.applicability,1000);
  check(Array.isArray(input.evidence)&&input.evidence.length>0&&input.evidence.length<=maxEvidence,'invalid_evidence');
  const evidence=input.evidence.map(item=>validateEvidence(item,scope));
  check(new Set(evidence.map(e=>e.id)).size===evidence.length,'duplicate_evidence');
  if(input.kind==='pitfall') {
    check(object(input.pitfall),'invalid_pitfall');exact(input.pitfall,['symptom','cause','resolution','verification']);
    for(const key of ['symptom','cause','resolution','verification']) text(input.pitfall[key],2000);
  } else check(input.pitfall===undefined,'invalid_pitfall');
  return {...structuredClone(input),evidence};
}

function opaqueEntityId(value, code = 'invalid_id') {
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

function entityText(value, max) {
  text(value, max);
  check(value.isWellFormed(), 'invalid_text');
  noSecrets(value);
  return value;
}

function optionalEpoch(value, code = 'invalid_shape') {
  if (value === undefined) return undefined;
  check(value === null || (Number.isSafeInteger(value) && value >= 0), code);
  return value;
}

function validateSourceTime(value) {
  if (value === undefined) return undefined;
  exact(value, ['trust', 'usable', 'total']);
  check(['unknown', 'direct', 'partial'].includes(value.trust), 'invalid_shape');
  check(Number.isSafeInteger(value.usable) && value.usable >= 0, 'invalid_shape');
  check(Number.isSafeInteger(value.total) && value.total >= 0 && value.usable <= value.total, 'invalid_shape');
  return {trust: value.trust, usable: value.usable, total: value.total};
}

function validateRemoteCard(input) {
  exact(input, ['shareScope', 'kind', 'title', 'content', 'applicability', 'sourceType', 'pitfall', 'createdAt', 'firstSourceAt', 'lastSourceAt', 'sourceTime']);
  check(input.shareScope === 'shareable', 'invalid_share_scope');
  check(ENTITY_KINDS.includes(input.kind), 'invalid_kind');
  const title = entityText(input.title, 256);
  const content = entityText(input.content, 6000);
  const applicability = entityText(input.applicability, 1000);
  check(ENTITY_SOURCE_TYPES.includes(input.sourceType), 'invalid_source');
  let pitfall;
  if (input.kind === 'pitfall') {
    check(object(input.pitfall), 'invalid_pitfall');
    exact(input.pitfall, ENTITY_PITFALL_KEYS);
    pitfall = {};
    for (const key of ENTITY_PITFALL_KEYS) pitfall[key] = entityText(input.pitfall[key], 2000);
  } else {
    check(input.pitfall === undefined, 'invalid_pitfall');
  }
  const createdAt = optionalEpoch(input.createdAt, 'invalid_shape');
  const firstSourceAt = optionalEpoch(input.firstSourceAt, 'invalid_shape');
  const lastSourceAt = optionalEpoch(input.lastSourceAt, 'invalid_shape');
  const sourceTime = validateSourceTime(input.sourceTime);
  return {
    shareScope: 'shareable',
    kind: input.kind,
    title,
    content,
    applicability,
    sourceType: input.sourceType,
    ...(pitfall !== undefined ? {pitfall} : {}),
    ...(createdAt !== undefined ? {createdAt} : {}),
    ...(firstSourceAt !== undefined ? {firstSourceAt} : {}),
    ...(lastSourceAt !== undefined ? {lastSourceAt} : {}),
    ...(sourceTime !== undefined ? {sourceTime} : {}),
  };
}

function validateRemoteEvidence(input) {
  exact(input, ['evidenceId', 'sourceKind', 'observedAt', 'excerpt']);
  const evidenceId = opaqueEntityId(input.evidenceId, 'invalid_evidence');
  check(typeof input.sourceKind === 'string' && SOURCE_KIND_PATTERN.test(input.sourceKind), 'invalid_evidence');
  noSecrets(input.sourceKind);
  check(input.observedAt === null || (Number.isSafeInteger(input.observedAt) && input.observedAt >= 0), 'invalid_evidence');
  const excerpt = entityText(input.excerpt, 2000);
  return {evidenceId, sourceKind: input.sourceKind, observedAt: input.observedAt, excerpt};
}

function validateRemoteEvidenceList(list, minLength = 1) {
  check(Array.isArray(list) && list.length >= minLength && list.length <= MAX_ENTITY_EVIDENCE, 'invalid_evidence');
  const evidence = list.map(validateRemoteEvidence);
  check(new Set(evidence.map(item => item.evidenceId)).size === evidence.length, 'duplicate_evidence');
  return evidence;
}

function validateRemoteFeedback(input) {
  exact(input, ['feedbackId', 'verdict', 'comment', 'basis', 'evaluatedAt', 'evidenceIds']);
  const feedbackId = opaqueEntityId(input.feedbackId, 'invalid_id');
  check(ENTITY_VERDICTS.includes(input.verdict), 'invalid_shape');
  const comment = entityText(input.comment, 2000);
  const basis = input.basis === undefined ? 'analysis' : input.basis;
  check(ENTITY_BASES.includes(basis), 'invalid_shape');
  check(input.evaluatedAt === null || (Number.isSafeInteger(input.evaluatedAt) && input.evaluatedAt >= 0), 'invalid_shape');
  check(Array.isArray(input.evidenceIds) && input.evidenceIds.length >= 1 && input.evidenceIds.length <= MAX_ENTITY_EVIDENCE, 'invalid_evidence');
  const evidenceIds = input.evidenceIds.map(item => opaqueEntityId(item, 'invalid_evidence'));
  check(new Set(evidenceIds).size === evidenceIds.length, 'duplicate_evidence');
  return {feedbackId, verdict: input.verdict, comment, basis, evaluatedAt: input.evaluatedAt, evidenceIds};
}

function validateRemoteRelation(input) {
  exact(input, ['relationId', 'fromId', 'toId', 'description']);
  const relationId = opaqueEntityId(input.relationId, 'invalid_id');
  const fromId = opaqueEntityId(input.fromId, 'invalid_ref');
  const toId = opaqueEntityId(input.toId, 'invalid_ref');
  check(fromId !== toId, 'invalid_ref');
  const description = entityText(input.description, 2000);
  return {relationId, fromId, toId, description};
}

/** Validate a normalized remote v4 entity or execute payload (shareable-only, no local locators/refs or self-asserted identity). */
export function validateEntity(input) {
  check(object(input), 'invalid_shape');
  let serialized;
  try {
    serialized = JSON.stringify(input);
  } catch {
    throw new MemoryError('invalid_shape');
  }
  check(typeof serialized === 'string', 'invalid_shape');
  check(Buffer.byteLength(serialized, 'utf8') <= MAX_ENTITY_BYTES, 'too_large');

  if (Object.hasOwn(input, 'card')) {
    exact(input, ['card', 'evidence']);
    return {card: validateRemoteCard(input.card), evidence: validateRemoteEvidenceList(input.evidence, 1)};
  }
  if (Object.hasOwn(input, 'feedback')) {
    exact(input, ['feedback', 'evidence']);
    return {feedback: validateRemoteFeedback(input.feedback), evidence: validateRemoteEvidenceList(input.evidence, 0)};
  }
  if (Object.hasOwn(input, 'relation')) {
    exact(input, ['relation']);
    return {relation: validateRemoteRelation(input.relation)};
  }
  if (Object.hasOwn(input, 'evidence')) {
    exact(input, ['evidence']);
    return {evidence: validateRemoteEvidenceList(input.evidence, 1)};
  }
  if (['shareScope', 'title', 'content', 'applicability', 'sourceType', 'kind'].some(key => Object.hasOwn(input, key))) {
    return validateRemoteCard(input);
  }
  if (['evidenceId', 'sourceKind', 'observedAt', 'excerpt'].some(key => Object.hasOwn(input, key))) {
    return validateRemoteEvidence(input);
  }
  if (['feedbackId', 'verdict', 'comment'].some(key => Object.hasOwn(input, key))) {
    return validateRemoteFeedback(input);
  }
  if (['relationId', 'fromId', 'toId'].some(key => Object.hasOwn(input, key))) {
    return validateRemoteRelation(input);
  }
  throw new MemoryError('invalid_shape');
}
