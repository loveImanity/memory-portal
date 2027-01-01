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
  if(scope.kind === 'personal') exact(scope,['kind']);
  else { exact(scope,['kind','teamId','projectId']); check(scope.kind === 'team','invalid_scope'); id(scope.teamId); id(scope.projectId); }
  return structuredClone(scope);
}
const SECRET_PATTERN = /(?:sk-[A-Za-z0-9_-]{16,}|-----BEGIN .*PRIVATE KEY|Bearer\s+[A-Za-z0-9._-]{16,}|\b(?:gh[pousr]_[a-z0-9_]{12,}|github_pat_[a-z0-9_]{12,}|xox[bapsr]-[a-z0-9-]{12,}|AKIA[A-Z0-9]{16}|eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+)\b|(?:https?|ssh|ftp):\/\/[^\s/?#]+@|\b(?:password|passphrase|passwd|api[-_ ]?key|(?:access|refresh|auth|session)[-_ ]?token|client[-_ ]?secret|secret[-_ ]?key)\s*[:=]\s*\S+|\b(?:token|authorization)\s*[:=]\s*(?:\\?['"])?(?:basic\s+[A-Za-z0-9+/=]{8,}|(?:(?:token|apikey|digest)\s+)?(?=[A-Za-z0-9._+/=-]*(?:\d|[+/=]))[A-Za-z0-9._+/=-]{16,})(?=$|[\s'",;)}\\\]])|(?:密码|口令|访问令牌|密钥|凭证|验证码)\s*[:：=]\s*\S+)/iu;
export function noSecrets(value) {
  const sample = (typeof value === 'string' ? value : canonical(value)).normalize('NFKC');
  check(!SECRET_PATTERN.test(sample), 'secret_evidence');
}
export function validateEvidence(input, scope) {
  exact(input,['id','kind','visibility','excerpt','locator','observedAt','outcome']);
  id(input.id); text(input.excerpt,2000); text(input.locator,512);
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
