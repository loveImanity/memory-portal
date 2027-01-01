# Independent build and package

## Requirements

Node.js ≥24, npm, and native `node:sqlite` with FTS5. No compiler, bundler, model key, DSH, plugin package dependency or external service is needed by the server itself. The monorepo root owns the workspace `package-lock.json`.

## From source

The server is native ESM with no runtime dependencies; there is no transpiled server bundle. In this monorepo, provision the locked dependencies once and use the root gate from [the verification guide](../../../docs/verification.md). The server-only checks are:

```sh
cd packages/team-server
node scripts/check.mjs          # syntax + real ephemeral listen/close
node --test test/*.test.mjs     # storage, HTTP v4, admin, CLI and boundary tests
```

On Windows use the repository Node launcher directly (or `node <npm-cli>` for npm scripts), so npm does not silently switch to an older Node. All test data is synthetic, the transport is loopback-only and CLI tests require no API key.

For releases in this repository, run `node scripts/verify-package.mjs` (lightweight npm tarballs) or `node scripts/verify-package.mjs --offline` (self-contained offline release archives with bundled GTE model weights and `SHA256SUMS.txt`). It packs both workspaces, validates the allowlist, extracts and exercises the archives, validates SHA-256 hashes and the `/v4` protocol, and copies verified archives to `artifacts/`. The resulting archives are `memory-portal-team-server-0.1.0.tgz` (npm) and `memory-portal-team-server-0.1.0-offline.tgz` (offline release).

The allowlist includes `src`, `bin`, `examples`, `docs`, the two package READMEs, `LICENSE`, third-party notices, runtime embedding files, and `scripts` plus required metadata. Tests, secrets, databases, artifacts, `.git`, `node_modules` and sibling packages are excluded. Normal verification checks that extracted docs describe `/v4`, `~/.memory-portal-team-preview-v4`, MIT licensing, `membridge-team/v4` storage compatibility, `410 unsupported_protocol` for `/v3`, and safe defaults in `examples/team-server.example.json`.

## Clean runtime installation

Copy a verified archive to a separate empty deployment directory and install it there:

```sh
npm install --ignore-scripts --omit=dev memory-portal-team-server
# Or from a verified offline release archive:
npm install --ignore-scripts --omit=dev ./memory-portal-team-server-0.1.0-offline.tgz
node --input-type=module -e "import('memory-portal-team-server').then(m=>console.log(Object.keys(m)))"
node node_modules/memory-portal-team-server/bin/team-server.mjs /etc/memory-portal-team/server.json
```

PowerShell uses `npm.cmd`; pass an external Windows config path. The export list is exactly `createTeamServer`. The installed bin is `memory-portal-team-server` (or its `.cmd` launcher on Windows). Its configuration path is the first positional argument; without one it looks for `team-server.json` in the current working directory. The module requires an explicit `dataDir`: a new or empty directory is initialized with the v4 `portal-format.json`, an existing valid v4 store is accepted, and legacy or unknown non-empty stores are refused untouched. There is no migration. The CLI listens on `/v4` and rejects `/v3` with `410 unsupported_protocol`.

The packed runtime deliberately excludes source tests. To run tests use the source checkout, not `npm test` from an installed archive. This monorepo's client tests resolve the sibling server through a workspace development dependency; do not install or ship a vendored old server package. Runtime communication is HTTP `/v4` only.
