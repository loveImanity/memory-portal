# Contributing to Memory Portal

Thank you for your interest in contributing to Memory Portal!

## Prerequisites

- **Node.js**: `^24.22.3 || >=26.13.1` (team-server only: `>=24`) with native `node:sqlite`
- **npm**: bundled with Node.js 24+
- **Optional (for native DSH contract tests)**: DeepSeek Harness `>=0.4.0-rc.2 <0.5.0-0`

## Local Setup

```sh
git clone https://github.com/loveImanity/memory-portal.git
cd memory-portal
npm ci --ignore-scripts
npm run prepare:runtime
npm run build
```

> On Windows PowerShell, use `npm.cmd` if needed.

## Running Tests

### Pure-Node Unit & Package Tests (No DSH Required)

```sh
npm run test:unit
npm run verify:package
```

`npm run test:unit` runs all pure-Node plugin suites, all team-server suites, and root embedding/vector/boundary tests. If your network requires a HuggingFace mirror for tokenizer verification, set `HF_ENDPOINT=https://hf-mirror.com`.

### Native DSH Contract & Offline Release Gate

Set `DSH_INSTALL_DIR` (installed `@deepseek-ai/dsh` package directory) and `DSH_NODE_EXECUTABLE` (DSH launcher executable):

```sh
npm run prepare:local-embedding
npm run test:native
```

## Coding & Packaging Rules

1. **Client bundle**: Never edit `packages/dsh-plugin/client/bundle.js` manually. Edit `packages/dsh-plugin/client/*.mjs` / `*.css` and run `npm run build` (`npm run check:client --workspace memory-portal` enforces parity).
2. **Local embedding parity**: Keep `packages/dsh-plugin/src/local-embedding.mjs` and `packages/team-server/src/local-embedding.mjs` identical.
3. **Zero third-party runtime dependencies**: Published packages (`memory-portal` and `memory-portal-team-server`) must remain pure ESM with Node builtins only.
4. **Synthetic tests only**: Never add tests that require real LLM API keys, touch a user's daily DSH profile, or depend on external production endpoints.
5. **Never commit large binaries or databases**: Keep `assets/local-embedding/`, `.sqlite*`, and `artifacts/` gitignored.

## Pull Request Checklist

- [ ] `npm run build` and `npm run check:client --workspace memory-portal` pass
- [ ] `npm run test:unit` passes with zero failures and zero skips
- [ ] `npm run verify:package` passes
- [ ] Documentation updated when behavior, configuration, or wire contracts change
