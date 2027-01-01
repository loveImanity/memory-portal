# Configuration

The Memory Portal workbench and native plugin settings share the same owner-only page. The sticky header shows the master switch, actual runtime state and separate save status. Switches and selections save immediately; ordinary text and numeric fields save after 600 ms idle or on blur. There is no final Save button. A saved value is not an activation observation. Check both statuses before leaving; invalid fields remain editable without blocking independent valid changes.

- **General** contains the master switch, foreground learning, automatic review, loop budgets, model route and history controls.
- **Workspaces** lists native registered workspaces. Confirm a project destination before relying on a binding; `projectId` also accepts an exact opaque ID. Omitted rows are retained and cannot be changed from the form.
- **Team connection** saves a token only after an explicit submission, never by autosave. Connectivity testing is a separate action. Losing or changing a token never grants a write or triggers a scan.
- **Storage & privacy** shows the resolved library path and controls excluded workspaces, original-source access and local semantic retrieval.

Writes use compare-and-swap over the full raw revision and are serialized. A conflict keeps the local draft; use Refresh status and explicitly discard it to load the other version. After an ambiguous reply the client rereads once and compares the submitted snapshot; it does not retry configuration mutation. A save does not upload or reconcile memory. Non-owner peers cannot read or edit configuration.

| Setting | Default | Behavior |
|---|---|---|
| `enabled` | `false` | Keeps setup/RPC available while no runtime exists. Enabling starts the v4 ledger, sync and both feature installers. |
| `dataDir` | `DSH_HOME/.memory-portal-learning-04` | New personal library only. An explicit absolute path is treated as a parent directory whose `.memory-portal-learning-04` child stores the library. Switching selects another library without migration, merge or deletion. Pre-v4 stores and unknown non-empty directories are refused. |
| `writeEnabled` | `true` | `false` removes autonomous foreground/review writes and pauses automatic review; ordinary recall, management and explicit owner-confirmed operations remain governed separately. |
| `confirmWrites` | `false` | `true` removes autonomous write tools and pauses automatic review. Owner-confirmed manual review/management still require explicit confirmation and revision checks. |
| `excludedWorkspaces` | `[]` | Canonical absolute workspace paths denied to foreground/review writes and Agent recall. The owner can still manage policy. |
| `activeLearning.enabled` | `true` | When the master switch is on, mounting this line offers eligible root Agents the guidance plus `memory_portal_write` and `memory_portal_feedback`. `false` removes both tools and guidance; it does not disable manual review or normal recall. |
| `review.enabled` | `true` | Only controls automatic Review Agent scheduling. Manual history review, bulk review and status remain available when it is false. |
| `workspaces[storageId].projectId` | unset | Bound team project for that canonical workspace; no cross-project relation or recall. |
| `workspaces[storageId].autoDistill` | `true` | Gates automatic review for that workspace. It does not gate foreground writes or explicit manual review. |
| `workspaces[storageId].contributeRemote` | `true` | Gates remote sharing/backfill for that workspace. Turning it off preserves local recall and team reads; an Agent cannot remote-append to a card when sharing is off. |
| `teamEndpoint` | unset | One canonical HTTPS `/v4` endpoint (loopback HTTP allowed for development). `/v3`, credentials in URLs, queries and fragments are rejected. |
| `username` | OS user | Local owner label used for legacy-compatible assignment and anonymous-loopback team requests. It is a declared label, not authentication. |
| `historyEnabled` | `true` | Allows owner history investigation and manual/bulk task selection. It is distinct from write permission. |
| `originalTool` | `false` | Opts into original-source retrieval through the separate capability. Authorization rechecks the live root Agent and its source coordinates through delivery. |
| `extractionModel` | unset | Atomic `{provider,model}` route for Review Agent tasks. Otherwise a matching live session route is preferred, then the DSH default; a configured unavailable route does not silently fall back. |
| `semanticRetrieval` | `{personal:true,team:true,threshold:0.74}` | Local GTE model threshold in `[-1,1]`. Personal search merges lexical matches with semantic hits; team semantic search never falls back to plaintext. Missing/incomplete local indexes may reduce recall. |
| `extractionContext` | `{previousTurns:5,maxTokens:4096}` | Owner manual-review defaults for previous same-session turns. Explicit legacy values can also constrain automatic lookback/context; omitted manual defaults do not add an automatic cap. |

## Active learning and review controls

`activeLearning.enabled` and `review.enabled` are independent and are not the master switch. With the master switch active, all four combinations are valid. Foreground tools and guidance follow only `activeLearning.enabled` (and the write/permission gates). Automatic review follows `autoDistill`, `review.enabled` and the write/permission gates. Manual review remains possible with automatic review off or both feature switches off, subject to explicit owner confirmation, the selected scope and write policy.

Every new memory from either line needs an explicit `shareScope` of `personal` or `shareable`. A single report may contain both. The Host does not infer a domain from the kind, the current sharing toggle or whether a team is configured; a missing or invalid value is an error, not a default upload. `personal` cards, their feedback/evidence and relations to them never leave the local library. A `shareable` card is copied only under an eligible workspace/target/permission; its immutable local body is authoritative for local display.

## Review limits

The loop defaults and inclusive bounds are:

| `review` field | Default | Valid |
|---|---:|---|
| `maxIterations` | 10 | 1–50 model iterations |
| `maxToolCalls` | 30 | 1–150 tool calls |
| `timeoutSeconds` | 600 | 1–3600 seconds for the whole task |
| `idleMs` | 30000 | 5000–86400000 ms after activity becomes idle |
| `minIntervalMs` | 60000 | 5000–86400000 ms between automatic starts |
| `fallbackMs` | 180000 | 5000–86400000 ms low-activity fallback |
| `batchTurns` | 20 | 1–20 completed turns per automatic/bulk batch |
| `lookbackTurns` | 10 | 0–10 earlier turns for explanation only |
| `dialogTokens` | 32768 | 1–32768 estimated dialogue tokens |
| `maxContextChars` | 24000 | 1000–1000000 context characters |
| `maxTokens` | 16384 | 128–32768 output tokens per model call |
| `reasoningEffort` | `inherit` | `inherit`, `low`, `medium`, `high` |
| `agentTeams` | `pause` | `pause` or `scoped`; this never grants inherited/subagent authority |

`persistWatermark` and `maxPerSession` are retained only as legacy input compatibility; a zero `maxPerSession` maps to `review.enabled=false`. Neither adds an attempt quota or restores old coverage. Legacy policy containers (`teamMappings`, `workspacePolicies`, `nativeReview`) and unknown `review` keys are not written into or accepted by the new form.

## No implicit synchronization or migration

Settings operations are inert with respect to memory content. First binding, toggling sharing, switching endpoint or project, saving, or reload never enumerates local cards, uploads, backfills, reconciles or enqueues retry work. Old in-flight work is invalidated and cannot be redirected to a new target. Only a later real write or read may act under the then-current configuration.

The default directory contains a v4 format marker. Neither personal nor team stores read, migrate or delete v2/v3 data. To roll back software, stop it and restore compatible old software and its old, untouched directory; new v4 data is not reverse-migrated. See [learning, review and recovery](review-behavior.md) for the two sync triggers, blocking, retry limits and backup/restore limits.
