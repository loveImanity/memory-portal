# Repository Guide for Contributors & Coding Agents

This monorepo contains two MIT-licensed Node.js ESM packages:

- `packages/dsh-plugin` (`memory-portal`): DSH 0.4 plugin with personal v4 SQLite ledger, Active Learning, task-level Review Agent, local ONNX embeddings, and Web UI (`client/bundle.js`).
- `packages/team-server` (`memory-portal-team-server`): Standalone HTTP `/v4` + SQLite team memory server with zero third-party npm runtime dependencies.

## Key Commands

```sh
npm ci --ignore-scripts
npm run prepare:runtime   # Copy & verify 4 JS/WASM runtime files into packages/*/assets/local-embedding/
npm run build             # Rebuild client/bundle.js and verify team-server ESM
npm run test:unit         # Pure-Node unit & package boundary suites (no DSH install required)
npm run verify:package    # Pack & verify lightweight npm tarballs
```

When an installed DSH 0.4 host is available (`DSH_INSTALL_DIR` and `DSH_NODE_EXECUTABLE` set):

```sh
npm run test:native       # 18 native DSH contract suites + smoke-host + offline archive verification
```

## Engineering Invariants

- **Never edit `packages/dsh-plugin/client/bundle.js` directly.** Edit `packages/dsh-plugin/client/*.mjs` / `*.css` and rebuild with `npm run build` (`check:client` enforces byte-exact parity).
- **Keep both `src/local-embedding.mjs` files identical** (`packages/dsh-plugin/src/local-embedding.mjs` and `packages/team-server/src/local-embedding.mjs`) and preserve the pinned SHA-256 hashes and embedding fingerprint.
- **Zero third-party npm runtime dependencies** in both published packages; never commit model weights, `.wasm` binaries, SQLite databases, or real credentials.
- **Never run real LLM requests or modify a user's daily DSH profile** in automated tests; use temporary directories, synthetic models, and loopback servers only.
- **Preserve v4 isolation and security boundaries:** `/v3*` stays `410 unsupported_protocol`, `personal` cards never contact team endpoints, and configuration saves never trigger scans or uploads.
