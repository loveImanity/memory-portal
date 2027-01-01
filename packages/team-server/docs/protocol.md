# Team memory HTTP v4

Use HTTPS externally and numeric loopback for development HTTP. All four Agent routes accept only `POST` with `Content-Type: application/json` and without `Origin`. Replies are `no-store` with `x-content-type-options: nosniff`. No browser CORS, raw session, model extraction, member management, or role endpoints are exposed on `/v4`.

Legacy `/v3`, `/v3/access`, `/v3/register`, and `/v3/projects` routes return HTTP `410` with `{ "ok": false, "error": { "code": "unsupported_protocol" } }` without opening or mutating the v4 data directory. They are not aliases: sending a valid bearer token or a valid v4-shaped body to `/v3` cannot write the new store.

Use an empty dedicated data directory initialized with `portal-format.json` (`{ "kind": "team", "version": 4 }`). No migration or v2/v3 compatibility is provided; the server accepts this exact team v4 marker and refuses other non-empty or legacy directories untouched.

## Envelopes

- **Success:** `{ "ok": true, "revision": "<decimal-string>", "result": ... }`
- **Failure:** `{ "ok": false, "error": { "code": "<machine-code>", "message"?: "<localized-text>" } }`

HTTP status mapping: `401` (`unauthorized`), `403` (`forbidden`, `registration_disabled`, `blocked`), `404` (`not_found`), `409` (`*conflict*`), `410` (`unsupported_protocol`), `413` (`too_large`), `429` (`registration_rate_limit`), `400` (other `MemoryError`), `500` (`internal_error`).

Limits: 64 KiB request body on `/v4` (1 KiB on `/v4/access`, `/v4/register`, `/v4/projects`), 1 MiB response body, 15s request timeout, 10s headers timeout.

## Register

`POST /v4/register` accepts `{}` without an existing credential. When enabled (default), it returns HTTP `201` `{ "ok": true, "token": "…" }`. When disabled, it returns HTTP `403` `{ "ok": false, "error": { "code": "registration_disabled", "message": "当前已关闭自动注册，请联系team-server管理员获取访问凭证" } }`. Disabling registration does not invalidate existing tokens. Rate limit: process-wide token bucket of 60 tokens refilled at 1/s (`429 registration_rate_limit`).

## Access & Projects

- `POST /v4/access` with `{}` returns `{ "ok": true, "anonymous": boolean }` without credentials or project scope.
- `POST /v4/projects` accepts `{ teamId, after?, limit? }` (plus top-level `username` only when `allowAnonymous: true` and no `Authorization` header is sent). Limit `1..100` (default `100`). Returns `{ "ok": true, "projects": string[], "next": string | null }`.

## Data (`POST /v4`)

Normally requires `Authorization: Bearer <token>`. When `allowAnonymous: true` is configured on loopback (`127.0.0.1` or `::1`), requests without an `Authorization` header must include a top-level `username` (case-sensitive, non-empty, <= 128 UTF-16 units, no surrounding whitespace, controls, or format characters). Bearer requests must omit `username`.

Request body:

```json
{"teamId":"default","projectId":"example-project","operation":"facts","input":{}}
```

Operations:

- **`facts`**: `{}` → `{ revision }`
- **`status`**: `{ cardIds: string[] }` (1–100 IDs) → `{ items: [{ cardId, state: "visible"|"blocked"|"missing", stateVersion, isMine? }] }`
- **`search`**: `{ query, limit?, cursor? }` → `{ items, nextCursor, incomplete }` (page budget <= 12,000 serialized chars; excludes blocked cards)
- **`semanticSearch`**: `{ fingerprint, dimensions: 768, vectors: string[], threshold?, limit?, cursor? }` → `{ items, nextCursor, incomplete }` (base64 Float32LE unit vectors, 1–15 vectors, `threshold` in `[-1, 1]` default `0.74`, `limit` `1..10` default `5`; no plaintext query)
- **`detail`**: `{ cardId, revision?, cursor? }` → `{ items, nextCursor, incomplete }` (optional pinned `revision`; excludes blocked cards and blocked relation endpoints; `hasRefutation` is `null` when feedback list is truncated across pages)
- **`execute`**: `{ operationId, action, cardId, entityId?, payload }`
  - `action` is strictly one of: `add`, `observe`, `feedback`, `link`. Legacy ops (`learn`, `propose`, `correct`, `withdraw`, `block`, `unblock`, `verify`, `flag`) are rejected.
  - Idempotency (`actor_id`, `operation_id`) is checked before mutable state/visibility checks. Identical replay returns the original receipt; modified payload returns `409 idempotency_conflict`.
  - Card bodies are immutable (`contentRevision: 1`). Same `cardId` with a different body returns `409 body_conflict`. Different actor trying to claim an existing `cardId` returns `403 forbidden`.
  - `feedback` validates all referenced `evidenceIds` belong to the target visible card (rejecting cross-card or blocked-card evidence).
  - `link` creates bidirectional visible relations between non-blocked distinct cards.

Card share scope on the team is strictly `shareable`; `personal` content and links touching it never reach this API. Card bodies are immutable. Team evidence carries `evidenceId`, `sourceKind`, `observedAt`, `excerpt` (no local paths or transcript refs). `facts.revision` does not serve as a visibility ban clock; use `status` and visibility `stateVersion`. A `blocked` result is a human management decision, distinct from `missing`; an unavailable/timed-out status call is not `missing`.

## Optional Admin UI & API (`/admin`)

Disabled by default. When configured with `admin: { origin, credentials }`:

- `POST /admin/api/session` (`{ token }`), `DELETE /admin/api/session` — HttpOnly SameSite=Strict session cookie (8h TTL, `Secure` on HTTPS origin).
- `GET /admin/api/projects` — role-scoped project memberships.
- `POST /admin/api/list` (`{ teamId, projectId, query?, status?, page?, pageSize? }`)
- `POST /admin/api/detail` (`{ teamId, projectId, cardId }`) — includes separate visibility audit and feedback audit.
- `POST /admin/api/visibility` (`{ teamId, projectId, cardId, blocked, expectedStateVersion }`) — write role required, exact `Origin`, CAS on `expectedStateVersion`.
- `POST /admin/api/feedback` (`{ teamId, projectId, cardId, feedbackId?, verdict, comment, basis?, evaluatedAt?, evidence?, evidenceIds? }`) — write role required, exact `Origin`; cannot mutate card body or reference cross-card/blocked evidence.
