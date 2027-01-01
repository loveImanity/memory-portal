# Memory Portal

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >=24](https://img.shields.io/badge/Node.js-%3E%3D24.22.3-green.svg)](https://nodejs.org/)
[![DSH 0.4](https://img.shields.io/badge/DSH-0.4.x-informational.svg)](#requirements)

**Local-first personal memory and optional team memory for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai), powered by native Node.js SQLite, local ONNX multilingual embeddings, and a standalone HTTP `/v4` team server.**

[简体中文](README.zh-CN.md) · [Architecture](docs/architecture.md) · [Install Plugin](docs/deploy-dsh.md) · [Deploy Team Server](docs/deploy-team-server.md) · [Configuration](docs/configuration.md) · [Learning & Sync](docs/review-behavior.md)

---

## Highlights

- **Local-First & Zero Runtime Dependencies:** Built on native ESM and Node.js `node:sqlite` (FTS5 + WAL). No external database, vector service, or third-party npm runtime dependencies required.
- **Two Independent Learning Lines:**
  - **Active Learning (Foreground):** Eligible root Agents receive `memory_portal_write` (add, append evidence, link) and `memory_portal_feedback`.
  - **Review Agent (Task-Level):** Investigates completed turns using bounded read-only tools and commits structured insights via `submit_review`.
- **Explicit Privacy & Two-Trigger Sync:** Every new memory must explicitly declare `shareScope: 'personal' | 'shareable'`. Personal memories never leave your device. Shareable memories sync only on commit or real read backfill—never implicitly on config changes.
- **Human-Only Blocking:** Humans can disable/restore cards locally or per team project; Agents cannot edit card bodies or bypass blocks.
- **Local Multilingual Semantic Search:** Runs quantized `gte-multilingual-base` locally via ONNX Runtime Web (WASM) with SHA-256 verification. Lightweight npm packages download model weights on first use (supporting `HF_ENDPOINT` mirrors); GitHub Releases also ship self-contained offline archives.

## Architecture

```mermaid
flowchart LR
  subgraph DSH["DeepSeek Harness (DSH 0.4)"]
    UI["Memory Portal UI\n(Workbench & Settings)"]
    AL["Foreground Active Learning\n(memory_portal_write / feedback)"]
    RA["Task-Level Review Agent\n(read-only investigation -> submit_review)"]
    EMB1["Local GTE ONNX\n(768-d embeddings)"]
    DB1[("Personal SQLite v4\nDSH_HOME/.memory-portal-learning-04")]
    UI --> DB1
    AL --> DB1
    RA --> DB1
    DB1 --- EMB1
  end

  subgraph Team["Optional Team Server (Plain Node >=24)"]
    API["HTTP /v4 API & /admin UI"]
    EMB2["Local GTE ONNX\n(same 768-d space)"]
    DB2[("Team SQLite v4\nper teamId / projectId")]
    API --> DB2
    DB2 --- EMB2
  end

  DB1 -- "shareable only\n(write / read-backfill triggers)" --> API
```

## Requirements

| Package | Node.js | DSH | Notes |
|---|---|---|---|
| `memory-portal` (DSH Plugin) | `^24.22.3 \|\| >=26.13.1` | `>=0.4.0-rc.2 <0.5.0-0` | Native workspace ID scoped (`v4` format) |
| `memory-portal-team-server` | `>=24` | Not required | Standalone HTTP `/v4` + SQLite CLI & library |

## Quick Start

### 1. Install the DSH Plugin (`memory-portal`)

- **From npm (lightweight, ~4 MB; downloads verified GTE model on first semantic use):**
  Install `memory-portal` via DSH's plugin manager, or pack/install from npm registry.
- **Offline install (zero runtime network):**
  Download `memory-portal-0.1.0-offline.tgz` and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/loveImanity/memory-portal/releases), verify the checksum, and install the local archive in DSH's plugin manager.

The plugin row starts active with its business master switch (`enabled`) **off** so you can inspect settings, workspace exclusions, and optional team bindings before enabling. See [docs/deploy-dsh.md](docs/deploy-dsh.md) for details.

### 2. Run the Optional Team Server (`memory-portal-team-server`)

```bash
# Install from npm
npm install -g memory-portal-team-server

# Start a loopback-only local preview (http://127.0.0.1:43127/v4)
memory-portal-team-server --preview
```

For production deployments (HTTPS reverse proxy, pre-issued Bearer tokens, optional `/admin` UI):

```bash
# Optional: pre-download & SHA-256 verify the local GTE embedding model
# (Set HF_ENDPOINT=https://hf-mirror.com if needed)
memory-portal-team-server --prepare-embedding

# Start with your config file (copy examples/team-server.example.json first)
memory-portal-team-server /etc/memory-portal-team/server.json
```

See [docs/deploy-team-server.md](docs/deploy-team-server.md) and [packages/team-server/docs/deploy.md](packages/team-server/docs/deploy.md).

### 3. Local Embedding Model & Mirrors

When installed from npm, the 3 pure-data GTE model files (`tokenizer.json`, `tokenizer_config.json`, `model_quantized.onnx`) are downloaded on first use into `~/.cache/memory-portal/local-embedding/` (overridable via `MEMORY_PORTAL_EMBEDDING_DIR` or `XDG_CACHE_HOME`) and strictly verified against pinned SHA-256 hashes.

- **Use a mirror (e.g. China mainland):** `HF_ENDPOINT=https://hf-mirror.com`
- **Enforce strict offline mode:** `MEMORY_PORTAL_OFFLINE=1` (works with pre-warmed cache or `-offline.tgz` Release archives)

## Development & Testing

```bash
npm ci --ignore-scripts
npm run prepare:runtime   # Copy & verify WASM/tokenizer runtime from node_modules
npm run build             # Build plugin client bundle & verify team-server ESM
npm run test:unit         # Pure-Node unit & boundary tests (no DSH install required)
```

To run the full installed-DSH native contract suite and offline archive gate, see [docs/verification.md](docs/verification.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

- [Architecture Overview](docs/architecture.md)
- [Install the DSH Plugin](docs/deploy-dsh.md)
- [Configuration Reference](docs/configuration.md)
- [Learning, Review, Sync & Recovery](docs/review-behavior.md)
- [Deploy the Team Server](docs/deploy-team-server.md) · [HTTP `/v4` Protocol](packages/team-server/docs/protocol.md)
- [Local Embedding & Offline Packaging](docs/local-embedding-packaging.md)
- [Verification & Release Gate](docs/verification.md)
- [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md) · [Changelog](CHANGELOG.md)

## License

MIT © [loveImanity](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party model and runtime attributions.
