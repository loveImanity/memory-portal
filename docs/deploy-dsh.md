# Install the Memory Portal DSH Plugin

Target runtime: Node.js `^24.22.3 || >=26.13.1` and DeepSeek Harness (DSH) `>=0.4.0-rc.2 <0.5.0-0`. Upgrade DSH before installing this plugin on an older host.

## Choose an Installation Method

1. **Install from npm (`memory-portal`, ~4 MB):**
   Install `memory-portal` through DSH's native plugin manager. The npm package ships the plugin code, Web UI bundle, and ONNX WASM/tokenizer runtime, and downloads the 3 SHA-256-verified GTE model data files on first semantic use into `~/.cache/memory-portal/local-embedding/` (set `HF_ENDPOINT=https://hf-mirror.com` if you need a HuggingFace mirror, or `MEMORY_PORTAL_EMBEDDING_DIR` for a custom cache path).
2. **Offline install (`memory-portal-0.1.0-offline.tgz`, ~218 MB):**
   Download `memory-portal-0.1.0-offline.tgz` and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/loveImanity/memory-portal/releases), verify the SHA-256 checksum, and install the local archive in DSH's native plugin/bundle manager. The offline archive embeds all verified GTE model files and runs with zero network access (`MEMORY_PORTAL_OFFLINE=1` supported).

Do not install a separate copy of DSH peer packages (`@deepseek-ai/schemastery` and `@deepseek-ai/dsh-tools` are optional peers resolved by DSH's own loader) and do not install Mnemon.

## Initial Setup (DSH 0.4)

- The installed plugin row is `memory-portal#memory-portal`; its bundle and sidebar are named **Memory Portal**.
- Keep the plugin row active so settings and owner RPC remain available; the business master switch `enabled` starts `false`.
- Configure exclusions and optional team project bindings by **DSH 0.4 native workspace ID**. Workspaces sharing a filesystem directory remain distinct; sessions without workspace membership cannot infer recall or learning scope from `cwd`.
- Once `enabled` is turned on, `activeLearning.enabled` and `review.enabled` default to `true` and independently control foreground learning tools and automatic review.

## Personal Library & Team Connection

- **Fresh v4 directory:** The default personal library is `DSH_HOME/.memory-portal-learning-04`. If you configure a custom absolute `dataDir`, Memory Portal stores its library inside the `.memory-portal-learning-04` child directory. Initialization writes `portal-format.json` (`{kind:'personal',version:4}`). Pre-v4 stores and unrecognized non-empty directories are refused untouched; switching directories does not move, merge, or delete data.
- **Team endpoint (optional):** Team endpoints must end in `/v4` and use HTTPS outside numeric loopback (`127.0.0.1` / `::1`). `/v3` is rejected. Team credentials belong to `memory-portal/team-access`.
- **No implicit uploads:** Binding a project, toggling sharing, switching endpoints, saving, or reloading never scans or uploads local memories. Only subsequent writes or real reads of `shareable` cards can sync or backfill. `personal` cards never query a team endpoint.

Keep your personal library under restrictive OS permissions and back up the entire directory while writers are stopped. See [learning, review, sync and recovery](review-behavior.md) for backup, offline visibility, and rollback behavior.
