# memory-portal-team-server

Standalone Memory Portal team memory HTTP/SQLite service, version `0.1.0` (MIT License). Requires Node.js ≥24 with native `node:sqlite` and FTS5. No DSH, Mnemon, React, external model, API key or sibling checkout is needed. Native ESM runs directly; there is no bundler and no third-party npm runtime dependency.

- [简体中文](README.zh-CN.md)
- [Build, test, and package](docs/build.md)
- [Deploy, credentials, HTTPS, backup, and rollback](docs/deploy.md)
- [Source provenance](docs/source-provenance.md)
- [HTTP /v4 contract](docs/protocol.md)

## Local preview (loopback only)

From this package directory run `node bin/team-server.mjs --preview` (or `npm run start:preview`). The default endpoint is `http://127.0.0.1:43127/v4`, the preview directory defaults to `~/.memory-portal-team-preview-v4`, registration is off and anonymous loopback access is on. To choose another directory and port, use `node bin/team-server.mjs --preview /tmp/memory-portal-team-preview 43128`. Use a fresh directory for a new preview; an existing directory is accepted only when it is a valid v4 team store, and other non-empty directories are refused untouched. Port `0` selects a free port; read it from the JSON startup receipt. Do not point preview at production data.

Set the Memory Portal team endpoint to `http://127.0.0.1:43127/v4` (or the actual port). Anonymous `POST /v4` and `/v4/projects` requests carry a top-level `username`; the plugin uses its configured username and falls back to the operating-system username. The name is self-declared, not authenticated. The same name maps to the same actor and shared receipts; different names do not collide. Any local process that can reach this loopback port can read and write every Agent project, including impersonating a name. Never forward or proxy preview, and do not use real data with it. Management still requires separate credentials; `--preview` configures none.

## Quick start from a source checkout

```sh
npm ci --ignore-scripts
npm run prepare:runtime
npm run build
npm test
# Optional: pre-download & verify the local GTE embedding model (supports HF_ENDPOINT mirror)
node packages/team-server/bin/team-server.mjs --prepare-embedding
node packages/team-server/bin/team-server.mjs /etc/memory-portal-team/server.json
```

On PowerShell use `npm.cmd`. Before starting the CLI (the commands above run from the repository root), copy `packages/team-server/examples/team-server.example.json` to an external configuration directory and replace its `dataDir` with a **fresh absolute external data directory**; do not create or reuse a legacy path. The example disables open registration (`allowRegistration:false`) and reads a preissued token from `MEMORY_PORTAL_TEAM_TOKEN` via `tokenEnvs`. The example contains no secret. Default binding is loopback HTTP; expose it only through an HTTPS reverse proxy. See the [deployment guide](docs/deploy.md) for complete commands.

## Programmatic API

```js
import {createTeamServer} from 'memory-portal-team-server';
const app=createTeamServer({dataDir:'/var/lib/memory-portal-team',allowRegistration:false,tokens:[process.env.MEMORY_PORTAL_TEAM_TOKEN]});
const address=await app.listen({host:'127.0.0.1',port:43127});
// On shutdown: await app.close();
```

Only `createTeamServer` is exported, with `listen({host,port})` and `close()`. This library API creates a plain HTTP server: the embedding application must enforce safe binding, HTTPS ingress, and shutdown. The CLI additionally blocks non-loopback binding unless `behindTlsProxy:true` is explicitly set; that flag does not implement TLS.

Any valid Agent token can read and write every project. Projects remain physically partitioned. Revisions and idempotent receipts remain. Sharing makes a memory visible to authorized readers; it does not independently verify a claim. Use a fresh data directory for a new v4 deployment; an existing valid v4 store is accepted, and there is no migration from older formats.

Human management is disabled unless `admin.origin` and separate `admin.credentials` are configured. Management credentials cannot call the Agent `/v4` routes, and Agent tokens cannot sign in to `/admin/`. See [optional management access](docs/deploy.md#optional-management-access).

Licensed under the [MIT License](LICENSE). See [package architecture & licensing](docs/source-provenance.md) and the bundled [third-party notices](THIRD_PARTY_NOTICES.md).
