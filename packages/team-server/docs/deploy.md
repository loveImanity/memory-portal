# Deploy and operate independently

## Configuration and credentials

Use Node.js ≥24. Install `memory-portal-team-server` from npm (or a verified `-offline.tgz` release archive) into a versioned application directory; keep configuration, credentials, logs, backups and persistent data **outside the application release**. No DSH installation or model key is needed. For npm installations on servers with restricted outbound access, pre-download and verify the local GTE embedding model with `memory-portal-team-server --prepare-embedding` (set `HF_ENDPOINT=https://hf-mirror.com` if you need a mirror). Copy `examples/team-server.example.json` and replace its `dataDir` with a **fresh, absolute** path dedicated to this service (for example `/var/lib/memory-portal-team`); do not create or reuse a path from an older deployment. On first start the service writes `portal-format.json` with `{kind:'team',version:4}`. A v2/v3 store, a foreign format marker or an unrecognized non-empty directory is refused untouched; there is no migration or compatibility writer.

If you preissue an Agent token, generate a unique random secret (at least 32 random bytes) and expose it only through the environment variable named in `tokenEnvs`; never write token values in JSON or on the command line:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

In the server library API, `allowRegistration` defaults to `true` if omitted; the shipped `examples/team-server.example.json` explicitly sets `"allowRegistration": false` as a safe production default. Anyone who can reach an enabled registration endpoint can obtain a token with read/write access to every project, so keep it `false` before exposing the service outside a trusted network. Disabling registration leaves the route active with `registration_disabled`; already registered tokens remain valid. Any valid Agent token can read all `teamId`/`projectId` partitions and call `/v4 execute`; a partition name is segregation of storage, not per-token authorization. Protect the data directory, config and service environment with restrictive permissions. Restart after changing configuration, token environment values or management grants. SIGINT/SIGTERM closes the listener and stores.

## Optional management access

The default example is Agent-only. To enable `/admin`, add an `admin` object with the exact public `origin` and distinct management credentials. Example (replace hostname, paths and variable names):

```json
{
  "dataDir": "/var/lib/memory-portal-team",
  "host": "127.0.0.1",
  "port": 43127,
  "allowRegistration": false,
  "tokenEnvs": ["MEMORY_PORTAL_TEAM_TOKEN"],
  "admin": {
    "origin": "https://memory.example.com",
    "credentials": [
      {
        "tokenEnv": "MEMORY_PORTAL_ADMIN_READER",
        "principalId": "project-reader",
        "memberships": [{"teamId": "acme", "projectId": "api", "role": "reader"}]
      },
      {
        "tokenEnv": "MEMORY_PORTAL_ADMIN_WRITER",
        "principalId": "project-reviewer",
        "memberships": [{"teamId": "acme", "projectId": "api", "role": "reviewer"}]
      }
    ]
  }
}
```

Use a different random secret for each credential and set each only in the service environment. JSON contains variable names, never secrets. Startup rejects reuse of one secret across roles or with an Agent token. Agent tokens cannot establish an `/admin` session, and management credentials cannot call the Agent `/v4` routes. Memberships are per exact `teamId`/`projectId` pair: `reader` can browse; `contributor` and `reviewer` can also apply/restore visibility blocks and append human feedback. None can edit card bodies. `Origin` must exactly equal `admin.origin` (HTTPS except loopback); login/logout/mutations enforce it. Sessions use an HttpOnly, SameSite=Strict cookie scoped to `/admin`, with `Secure` on HTTPS, and expire after eight hours or on restart. Restart after changing management credentials/memberships to invalidate sessions.

Blocking hides the current and historical card from every authorized Agent read path without changing its content; it does not recall data already delivered to a model or earlier shown to a human. A block is per team project and managed only by an authorized human. `status` distinguishes `visible`, `blocked` and `missing`; an unavailable status check must not be treated as missing.

## Linux systemd example

Assume a dedicated `memoryportal` account, an installed release under `/opt/memory-portal-team/releases/0.1.0`, config `/etc/memory-portal-team/server.json`, and external data `/var/lib/memory-portal-team`. Resolve the Node binary with `command -v node`. Put token assignments in a root-owned file with mode 600 and reference it only through systemd's `EnvironmentFile`.

`/etc/systemd/system/memory-portal-team.service`:

```ini
[Unit]
Description=Memory Portal team memory
After=network.target

[Service]
Type=simple
User=memoryportal
Group=memoryportal
WorkingDirectory=/opt/memory-portal-team/releases/0.1.0
EnvironmentFile=/etc/memory-portal-team/tokens.env
ExecStart=/usr/bin/node /opt/memory-portal-team/releases/0.1.0/node_modules/memory-portal-team-server/bin/team-server.mjs /etc/memory-portal-team/server.json
Restart=on-failure
TimeoutStopSec=30
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/memory-portal-team

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now memory-portal-team
sudo systemctl status memory-portal-team
sudo journalctl -u memory-portal-team -n 50
# maintenance: sudo systemctl stop memory-portal-team; sudo systemctl start memory-portal-team
```

## Windows service example (WinSW wrapper)

Do not use `sc.exe create ... node.exe`; install an operator-approved WinSW executable separately (not a package dependency) and use it to wrap the Node command. Example `MemoryPortalTeam.xml`:

```xml
<service>
  <id>MemoryPortalTeam</id>
  <name>Memory Portal Team Memory</name>
  <description>Standalone team memory over loopback HTTP</description>
  <executable>C:\Program Files\nodejs\node.exe</executable>
  <arguments>"C:\MemoryPortalTeam\releases\0.1.0\node_modules\memory-portal-team-server\bin\team-server.mjs" "C:\ProgramData\MemoryPortalTeam\server.json"</arguments>
  <workingdirectory>C:\MemoryPortalTeam\releases\0.1.0</workingdirectory>
  <logpath>C:\ProgramData\MemoryPortalTeam\logs</logpath>
  <log mode="roll" />
  <onfailure action="restart" delay="10 sec" />
  <stoptimeout>30 sec</stoptimeout>
</service>
```

Set token environment variables for the service process only (protected WinSW `<env>` entries), grant the dedicated account access to config/data/logs, and never put secrets on the command line. Avoid the wrapper's default LocalSystem account for production. In an elevated PowerShell, after checking every path and ACL, install/start that exact service with WinSW; nothing in this repository installs a permanent service automatically.

## HTTPS reverse proxy

Keep Node bound to a numeric loopback address and expose only HTTPS. Example Caddy config:

```caddyfile
memory.example.com {
  @team {
    path /v4 /v4/register /v4/access /v4/projects
    method POST
  }
  handle @team {
    reverse_proxy 127.0.0.1:43127
  }
  handle {
    respond 404
  }
}
```

The client endpoint is `https://memory.example.com/v4`. Preserve Authorization, Content-Type and JSON bodies; never log tokens or bodies. Do not add CORS: Agent routes without an `Origin` header are intentional. Set perimeter TLS, timeout and rate limits. The server caps `/v4` request bodies at 65,536 bytes and responses at 1 MiB; `/v4/access`, `/v4/register` and `/v4/projects` accept at most 1 KiB. No unauthenticated GET health endpoint exists: use a private `POST /v4` `facts` call for health (with credentials outside the loopback preview). A non-loopback Node bind requires explicit `behindTlsProxy:true`; that flag neither encrypts nor verifies a proxy, so loopback is preferred.

Only if management is enabled, add this match before the fallback handler and preserve Origin/Cookie/Set-Cookie:

```caddyfile
@management path /admin /admin/*
handle @management {
  reverse_proxy 127.0.0.1:43127
}
```

### Anonymous preview is loopback-only

`allowAnonymous:true` is accepted only with a numeric loopback bind and refuses `behindTlsProxy:true`. For `POST /v4` and `/v4/projects` without an Authorization header, the JSON body must carry a top-level `username` (non-empty, at most 128 UTF-16 units, no surrounding whitespace/control/format characters). Bearer requests must omit it. The username is declared, not authenticated: anyone able to reach the loopback preview can read/write all Agent projects, including impersonating a local label. Never proxy it. Management still requires its own login. The `--preview` CLI sets this mode with `allowRegistration:false`, binds `127.0.0.1`, uses port `43127` (or the given numeric port) and a directory defaulting to `~/.memory-portal-team-preview-v4`. Use a fresh directory for a new preview; an existing directory is accepted only as a valid v4 team store, and other non-empty directories are refused untouched.

## Backup, restore and rollback

SQLite uses WAL. **Never copy only an actively written `.sqlite` file.** Stop the service, confirm it exited, copy the **entire external data directory** (all `.sqlite` plus any `-wal`/`-shm`, format marker and evidence files) together into a new timestamped protected backup, then restart. Never merge old WAL files into a newer database. For an online backup use SQLite's consistent backup API, not separate live file copies. Protect backups and credential files as secrets. Test restores only in a disposable isolated directory.

Restore while stopped into a fresh empty directory and point config at it. Keep restored service isolated from external Agents until you verify expected visibility directly against trusted operator records: a backup taken earlier cannot contain later blocks, and unavailable status is not `missing`. If current blocking state cannot be established, keep Agent access disabled. Also verify the format marker, receipts and token validity before reopening.

Rollback means stopping the new process and starting compatible old software against its own untouched old data directory. New v4 data has no down-conversion or implicit migration; preserve it for evidence/inspection rather than pointing old builds at it or deleting it as a repair. There is no `/v3` compatibility route or migration command in this package.
