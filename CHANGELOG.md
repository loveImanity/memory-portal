# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2027-01-02

### Added
- **Initial open-source MIT release** of `memory-portal` (DSH 0.4 plugin) and `memory-portal-team-server` (standalone HTTP `/v4` + SQLite team memory server).
- **Personal v4 SQLite ledger** (`DSH_HOME/.memory-portal-learning-04`) with immutable card bodies, additive evidence/feedback/relations, atomic receipts, incognito read-only enforcement, and native DSH 0.4 workspace ID isolation.
- **Two independent learning lines**: foreground Active Learning (`memory_portal_write`, `memory_portal_feedback`) and task-level Review Agent (`submit_review`) with secret guards and human-only visibility blocking.
- **Explicit privacy & two-trigger sync**: required `shareScope: 'personal' | 'shareable'`, write-triggered sync and read-triggered async backfill with bounded in-memory retries; zero implicit sync on config edits.
- **Dual-track local semantic embeddings** (`gte-multilingual-base`, 768-d ONNX WASM): lightweight npm packages (~4 MB) with SHA-256-verified on-demand model download (`HF_ENDPOINT` mirror & `MEMORY_PORTAL_OFFLINE=1` support), `memory-portal-team-server --prepare-embedding`, and self-contained `-offline.tgz` GitHub Release archives.
- **Team Server `/v4` & optional `/admin` UI**: isolated project partitions, Bearer token auth via `tokenEnvs`, separate `/admin` cookie sessions with per-project roles, loopback-only `--preview` mode, and `410 unsupported_protocol` rejection of legacy `/v3*` routes.
- **Split test suites & CI**: `npm run test:unit` (pure Node, no DSH required), `npm run test:native` (installed DSH contract tests), and GitHub Actions CI/Release workflows.
