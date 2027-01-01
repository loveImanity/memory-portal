# Deploy the Standalone Team Server

`memory-portal-team-server` requires only **Node.js ≥24** (native `node:sqlite` + FTS5). No DSH installation, Mnemon, external database, or LLM API key is required. Complete operator procedures are in [packages/team-server/docs/deploy.md](../packages/team-server/docs/deploy.md); exact wire contracts are in [packages/team-server/docs/protocol.md](../packages/team-server/docs/protocol.md).

## Installation

- **From npm (lightweight, ~4 MB):**
  ```sh
  npm install --ignore-scripts --omit=dev memory-portal-team-server
  ```
  Optional: pre-download and SHA-256 verify the local GTE embedding model before starting (set `HF_ENDPOINT=https://hf-mirror.com` if you need a mirror):
  ```sh
  npx memory-portal-team-server --prepare-embedding
  ```
- **From GitHub Releases (self-contained offline archive, ~218 MB):**
  Download `memory-portal-team-server-0.1.0-offline.tgz` and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/loveImanity/memory-portal/releases), verify the checksum, and install into an empty application directory:
  ```sh
  npm install --ignore-scripts --omit=dev ./memory-portal-team-server-0.1.0-offline.tgz
  ```

Keep configuration, credentials, backups, and persistent data outside the release directory.

## Configuration & Startup

Copy `examples/team-server.example.json` (placeholder `dataDir`: `/var/lib/memory-portal-team`, `allowRegistration: false`) to a protected config directory and set `dataDir` to a **fresh, dedicated absolute directory**. On first start, the server writes `portal-format.json` (`{kind:'team',version:4}`) and refuses legacy v2/v3 or unrecognized non-empty directories untouched.

```sh
node node_modules/memory-portal-team-server/bin/team-server.mjs /etc/memory-portal-team/server.json
```

Stop cleanly with `SIGINT` or `SIGTERM`.

- **Local preview only:** `memory-portal-team-server --preview [absolute-directory] [port]` binds `127.0.0.1` (default port `43127`, default directory `~/.memory-portal-team-preview-v4`) with `allowAnonymous: true`, `allowRegistration: false`, and no admin credentials. Any local process can read/write every project; never expose or proxy preview mode.
- **Production ingress:** Serve `POST /v4` (plus `/v4/access`, `/v4/register`, `/v4/projects`) behind an HTTPS reverse proxy while keeping Node bound to loopback. `behindTlsProxy: true` acknowledges an external TLS proxy without terminating TLS itself. Legacy `/v3*` routes return HTTP `410 unsupported_protocol`.
- **Credentials:** Agent tokens are read from environment variables named in `tokenEnvs` and never written in JSON. Keep `allowRegistration: false` outside trusted networks. Any valid Agent token can access all project partitions.
- **Optional `/admin` UI:** Configure `admin.origin` and separate `admin.credentials[].tokenEnv` with explicit per-project roles (`reader`, `contributor`, `reviewer`). Admin cookies and Agent Bearer tokens are strictly isolated.
- **Backup & rollback:** SQLite uses WAL. Always stop the service before copying the entire external data directory (including any `-wal`/`-shm` files). Restore only into a fresh isolated directory while stopped.
