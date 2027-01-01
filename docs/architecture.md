# Architecture Overview

Memory Portal is a two-package Node.js ESM monorepo providing local-first personal memory and optional shared team memory for DeepSeek Harness (DSH 0.4).

## Monorepo Layout

- **`packages/dsh-plugin` (`memory-portal`)**: DSH plugin registering owner settings/workbench UI (`client/bundle.js`), recall/learning tools, foreground Active Learning, task-level Review Agent, personal v4 SQLite ledger, and HTTP `/v4` team client.
- **`packages/team-server` (`memory-portal-team-server`)**: Standalone HTTP `/v4` and SQLite team server with optional `/admin` human management UI and CLI (`bin/team-server.mjs`). Zero third-party npm runtime dependencies.
- **`scripts/`**: Local embedding asset preparation (`prepare-local-embedding.mjs`), installed-DSH service probe (`smoke-host.mjs`), and dual-track npm/offline archive verification (`verify-package.mjs`).

## Core Design Principles

1. **Strict v4 Store Isolation**
   - Personal libraries default to `DSH_HOME/.memory-portal-learning-04`; team previews default to `~/.memory-portal-team-preview-v4`.
   - Every valid v4 store contains `portal-format.json` (`{kind:'personal'|'team', version:4}`). Legacy or unrecognized non-empty directories are refused untouched; legacy `/v3*` requests return HTTP `410 unsupported_protocol`.
   - Workspaces are scoped strictly by DSH 0.4 native workspace IDs, never inferred from `cwd`.

2. **Immutable Card Bodies & Additive Ledger**
   - Memory cards store immutable `title`, `content`, `applicability`, and optional structured `pitfall` fields.
   - New evidence (`observe`), evaluations (`feedback`), and links (`link`) are appended via atomic SQLite transactions with idempotent receipts.
   - Human owners and team managers can disable/restore cards; Agents cannot alter card bodies or bypass visibility blocks.

3. **Two Independent Learning Lines**
   - **Foreground Active Learning** (`activeLearning.enabled`): Exposes `memory_portal_write` and `memory_portal_feedback` to eligible root Agents (excluded for subagents, incognito sessions, excluded workspaces, or confirmation-only mode).
   - **Task-Level Review Agent** (`review.enabled` for automatic triggers): Claims completed turns per workspace/session, investigates with bounded read-only tools, and commits only via `submit_review`.

4. **Explicit Share Scope & Two-Trigger Sync**
   - Every new memory requires `shareScope: 'personal' | 'shareable'`. Omission is rejected.
   - `personal` cards never query or upload to a team endpoint.
   - `shareable` cards sync only (a) after a qualifying local commit, or (b) asynchronously when a real read detects missing remote items. Configuration edits never scan or upload.

5. **Dual-Track Local Semantic Embeddings**
   - Both packages embed cards and queries into the same 768-dimensional normalized vector space (`gte-multilingual-base`, `projection-v2:cls-l2-v1`).
   - npm packages bundle only the 4 lightweight JS/WASM runtime files (~3.8 MB compressed) and download the 3 pure-data GTE model files on demand into `~/.cache/memory-portal/local-embedding/` with atomic writes and SHA-256 verification.
   - GitHub Release `-offline.tgz` archives bundle all 7 verified files and run with `MEMORY_PORTAL_OFFLINE=1`.
