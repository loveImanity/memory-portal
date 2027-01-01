import {createHash, randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {MemoryError, check, exact, id} from './domain.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const MAX_BODY = 65536;
const MAX_RESPONSE = 1024 * 1024;
const SESSION_SECONDS = 8 * 60 * 60;
const COOKIE = 'team_admin_session';
const scopeFields = ['teamId', 'projectId'];
const assets = new Map([
  ['GET /admin/', ['index.html', 'text/html']],
  ['GET /admin/app.mjs', ['app.mjs', 'text/javascript']],
  ['GET /admin/styles.css', ['styles.css', 'text/css']],
]);
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
const routes = new Map([
  ['POST /admin/api/session', ['token']],
  ['DELETE /admin/api/session', null],
  ['GET /admin/api/projects', null],
  ['POST /admin/api/list', [...scopeFields, 'query', 'status', 'page', 'pageSize']],
  ['POST /admin/api/detail', [...scopeFields, 'cardId']],
  ['POST /admin/api/visibility', [...scopeFields, 'cardId', 'blocked', 'expectedStateVersion']],
  ['POST /admin/api/feedback', [...scopeFields, 'cardId', 'feedbackId', 'verdict', 'comment', 'basis', 'evaluatedAt', 'evidence', 'evidenceIds']],
]);

function credentialIndex(entries) {
  check(Array.isArray(entries), 'invalid_tokens');
  const index = new Map();
  for (const entry of entries) {
    exact(entry, ['token', 'principalId', 'memberships']);
    id(entry.principalId);
    check(typeof entry.token === 'string' && entry.token.length >= 20, 'weak_token');
    check(Array.isArray(entry.memberships), 'invalid_memberships');
    const scopes = new Set();
    for (const m of entry.memberships) {
      exact(m, ['teamId', 'projectId', 'role']);
      id(m.teamId);
      id(m.projectId);
      check(['reader', 'contributor', 'reviewer'].includes(m.role), 'invalid_role');
      const key = m.teamId + '\0' + m.projectId;
      check(!scopes.has(key), 'duplicate_membership');
      scopes.add(key);
    }
    const digest = hash(entry.token);
    check(!index.has(digest), 'duplicate_token');
    index.set(digest, {id: entry.principalId, memberships: structuredClone(entry.memberships)});
  }
  return index;
}

function validateOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new MemoryError('invalid_admin_origin');
  }
  check(
    value === url.origin &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))),
    'invalid_admin_origin',
  );
  return url;
}

async function readBody(req) {
  check(req.headers['content-type']?.split(';')[0].trim().toLowerCase() === 'application/json', 'invalid_content_type');
  check(Number(req.headers['content-length'] ?? 0) <= MAX_BODY, 'too_large');
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    check(size <= MAX_BODY, 'too_large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new MemoryError('invalid_json');
  }
}

function errorStatus(error) {
  if (!(error instanceof MemoryError)) return 500;
  switch (error.code) {
    case 'not_found': return 404;
    case 'unauthorized': return 401;
    case 'forbidden': return 403;
    case 'too_large': return 413;
    case 'state_version_conflict':
    case 'entity_conflict':
    case 'evidence_conflict':
    case 'body_conflict':
    case 'idempotency_conflict':
      return 409;
    default: return 400;
  }
}

export function createAdminHandler({admin, getStore, projectCard}) {
  let origin;
  let secure;
  if (admin !== undefined) {
    exact(admin, ['origin', 'credentials']);
    const url = validateOrigin(admin.origin);
    origin = url.origin;
    secure = url.protocol === 'https:';
  }
  const credentials = admin === undefined ? new Map() : credentialIndex(admin.credentials);
  const sessions = new Map();
  const setCookie = (res, value, maxAge) => res.setHeader(
    'set-cookie',
    `${COOKIE}=${value}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`,
  );
  function sessionId(req) {
    const values = (req.headers.cookie ?? '').split(';').map(s => s.trim()).filter(s => s.startsWith(COOKIE + '='));
    return values.length === 1 ? values[0].slice(COOKIE.length + 1) : undefined;
  }
  function authenticate(sid) {
    const session = sessions.get(sid);
    if (session && session.expiresAt > Date.now()) return session.principal;
    sessions.delete(sid);
    throw new MemoryError('unauthorized');
  }
  async function dispatch(req, res) {
    // Own the whole admin namespace, but match only the allowlisted routes.
    if (!/^\/admin(?:\/|\?|$)/.test(req.url ?? '')) return false;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    const route = `${req.method} ${req.url}`;
    const sessionRoute = req.url === '/admin/api/session';
    const toggle = req.url === '/admin/api/visibility';
    const feedbackRoute = req.url === '/admin/api/feedback';
    const mutating = toggle || feedbackRoute;
    try {
      const asset = origin && assets.get(route);
      if (asset) {
        const [file, type] = asset;
        const content = await readFile(new URL(`./admin-ui/${file}`, import.meta.url));
        res.setHeader('content-type', `${type}; charset=utf-8`);
        res.setHeader('content-security-policy', csp);
        res.setHeader('referrer-policy', 'no-referrer');
        res.end(content);
        return true;
      }
      check(origin && routes.has(route), 'not_found');
      if (sessionRoute || mutating) check(req.headers.origin === origin, 'forbidden');
      const sid = sessionId(req);
      const login = sessionRoute && req.method === 'POST';
      let principal = login ? undefined : authenticate(sid);
      const fields = routes.get(route);
      let body;
      if (fields) {
        body = await readBody(req);
        exact(body, fields);
        // A logout or expiry while reading a request body must take effect.
        if (!login) principal = authenticate(sid);
      }
      let result = null;
      if (login) {
        check(typeof body.token === 'string', 'invalid_shape');
        principal = credentials.get(hash(body.token));
        check(principal, 'unauthorized');
        const now = Date.now();
        for (const [key, session] of sessions) if (session.expiresAt <= now) sessions.delete(key);
        sessions.delete(sid);
        const fresh = randomBytes(32).toString('base64url');
        sessions.set(fresh, {principal, expiresAt: now + SESSION_SECONDS * 1000});
        setCookie(res, fresh, SESSION_SECONDS);
      } else if (sessionRoute) {
        sessions.delete(sid);
        setCookie(res, '', 0);
      } else if (req.method === 'GET') {
        result = principal.memberships;
      } else {
        const {teamId, projectId, ...options} = body;
        id(teamId);
        id(projectId);
        const membership = principal.memberships.find(m => m.teamId === teamId && m.projectId === projectId);
        check(membership && (!mutating || membership.role !== 'reader'), 'forbidden');
        if (req.url === '/admin/api/list') {
          result = getStore(teamId, projectId).adminList(options);
        } else if (toggle) {
          const {cardId, blocked, expectedStateVersion} = options;
          check(typeof blocked === 'boolean', 'invalid_shape');
          check(Number.isSafeInteger(expectedStateVersion) && expectedStateVersion >= 0, 'invalid_state_version');
          result = getStore(teamId, projectId).setVisibility(
            cardId,
            {blocked, expectedStateVersion},
            {id: principal.id, role: membership.role},
          );
        } else if (feedbackRoute) {
          const {cardId, ...fbInput} = options;
          result = getStore(teamId, projectId).adminFeedback(
            cardId,
            fbInput,
            {id: principal.id, role: membership.role},
          );
        } else {
          const detail = getStore(teamId, projectId).adminDetail(options.cardId);
          result = detail ? {...detail, card: projectCard(detail.card)} : null;
        }
      }
      const payload = JSON.stringify({ok: true, result});
      check(Buffer.byteLength(payload) <= MAX_RESPONSE, 'too_large');
      res.end(payload);
    } catch (error) {
      res.statusCode = errorStatus(error);
      res.end(JSON.stringify({ok: false, error: {code: error instanceof MemoryError ? error.code : 'internal_error'}}));
    }
    return true;
  }
  return Object.assign(dispatch, {
    credentialDigests: [...credentials.keys()],
    clearSessions: () => sessions.clear(),
    checkBind: host => check(!origin || secure || ['127.0.0.1', '::1', 'localhost'].includes(host), 'admin_loopback_required'),
  });
}
