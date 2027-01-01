# Build, Verification & Release Gate

## Prerequisites

- **Pure-Node development & CI (`test:unit`, `verify:package`):** Node.js `^24.22.3 || >=26.13.1` (team-server only: `>=24`), npm, native `node:sqlite`, `tar` on `PATH`, and `npm ci --ignore-scripts`. No DSH installation required.
- **Native DSH contract tests & offline release gate (`test:native`, `verify:release`):** Additionally requires:
  - Prepared local embedding model files (`npm run prepare:local-embedding`)
  - `DSH_INSTALL_DIR`: path to the installed `@deepseek-ai/dsh` package directory (`>=0.4.0-rc.2 <0.5.0-0`)
  - `DSH_NODE_EXECUTABLE`: launcher binary (e.g., DSH Desktop executable run with `ELECTRON_RUN_AS_NODE=1`)

All automated tests use temporary directories, synthetic models, and loopback HTTP servers. No automated test sends real LLM API requests or modifies a user's daily DSH profile.

## Quick Verification (No DSH Required)

```sh
npm ci --ignore-scripts
npm run prepare:runtime
npm run build
npm run check:client --workspace memory-portal
npm run test:unit
npm run verify:package
```

What this checks:
- **Client bundle parity:** Rebuilds `packages/dsh-plugin/client/bundle.js` from `client/*.mjs` + embedded CSS and verifies exact equality (`--check`).
- **Team server syntax & listen/close:** Runs `packages/team-server/scripts/check.mjs`.
- **Pure-Node suites (`npm run test:unit`):** Runs all 52 pure-Node plugin kernel/UI/storage/learning suites, all 16 team-server suites, and all 5 root boundary/embedding/vector suites.
- **Lightweight npm package verification (`npm run verify:package`):** Packs `memory-portal-0.1.0.tgz` and `memory-portal-team-server-0.1.0.tgz` (< 15 MB each, excluding large model weights), checks MIT manifests, file allowlists, runtime asset SHA-256 hashes, zero third-party runtime imports, packaged team docs, client bundle parity, and unpacked `/v4` CLI (`/v3` returns `410 unsupported_protocol`).

## Full Release Gate (With Installed DSH)

```sh
npm run prepare:local-embedding
npm run build
npm run test:all
```

`npm run test:native` runs:
1. All 18 native DSH contract suites (`packages/dsh-plugin/scripts/test-kernel.mjs --native`), verifying real Cordis plugin loading, native workspace membership, foreground Active Learning tools, Review Agent settlement, and source completion grants.
2. `node scripts/smoke-host.mjs`: service-level probe against the installed DSH runtime.
3. `node scripts/verify-package.mjs --offline --require-native`: builds self-contained `artifacts/memory-portal-0.1.0-offline.tgz`, `artifacts/memory-portal-team-server-0.1.0-offline.tgz`, and `artifacts/SHA256SUMS.txt`, extracts both archives, verifies all 7 embedded asset SHA-256 hashes, verifies tokenizer execution with `MEMORY_PORTAL_OFFLINE=1`, probes the unpacked `/v4` team CLI, and runs `verifyNativeHost` against the unpacked plugin archive.

## Scope & Known Verification Boundaries

- Automated gates verify synthetic models, temporary SQLite databases, and loopback HTTP rather than external WAN TLS deployments or live LLM quality/cost benchmarks.
- Crash recovery tests simulate reopen, expired-task reconstruction, and scripted stream failures rather than OS hard power-loss tests.
