# Local Embedding Assets & Dual-Track Packaging

Both `memory-portal` and `memory-portal-team-server` use the same quantized multilingual embedding model (`onnx-community/gte-multilingual-base`, revision `2edbf5e672aab465f9ed4c154a8b61791c082c69`, derived from `Alibaba-NLP/gte-multilingual-base`, Apache-2.0) running locally on CPU via ONNX Runtime Web (WASM) and `@huggingface/tokenizers`.

All 7 files are pinned by exact SHA-256 checksums and produce the identical 768-dimensional L2-normalized vector space (`projection-v2:cls-l2-v1`).

## Asset Split (npm vs. Offline Release)

| Group | Files | Size | Distribution |
|---|---|---|---|
| **Runtime assets (4)** | `tokenizers.mjs`, `ort.wasm.min.mjs`, `ort-wasm-simd-threaded.mjs`, `ort-wasm-simd-threaded.wasm` | ~10.8 MB (~3.5 MB gzip) | Copied from `node_modules` during `prepack` (`npm run prepare:runtime`) and bundled in **both** npm packages and offline archives. Never downloaded from the network at runtime. |
| **Model data assets (3)** | `tokenizer.json`, `tokenizer_config.json`, `model_quantized.onnx` | ~340.8 MB (~215 MB gzip) | **npm packages:** downloaded on first use into user cache with atomic write + SHA-256 verification. **GitHub Release `-offline.tgz`:** bundled inside `assets/local-embedding/`. |

## Runtime Resolution Order

For each of the 3 model data files, `src/local-embedding.mjs` resolves in strict order:

1. **Bundled package directory** (`assets/local-embedding/<file>`): used immediately after SHA-256 verification (zero network access in offline archives).
2. **Cache directory**: `MEMORY_PORTAL_EMBEDDING_DIR` if set, otherwise `$XDG_CACHE_HOME/memory-portal/local-embedding` or `~/.cache/memory-portal/local-embedding`. An existing file with a mismatched SHA-256 fails closed (`integrity failure`) without being overwritten.
3. **On-demand download** (skipped if `MEMORY_PORTAL_OFFLINE=1`): streams from `${HF_ENDPOINT || 'https://huggingface.co'}/onnx-community/gte-multilingual-base/resolve/<revision>/...` into a temporary file, verifies SHA-256, and atomically renames into the cache. Concurrent requests deduplicate in-flight downloads while honoring per-caller `AbortSignal`.

### Environment Variables

- `HF_ENDPOINT`: Custom HuggingFace endpoint / mirror (default: `https://huggingface.co`, e.g. `https://hf-mirror.com`).
- `MEMORY_PORTAL_EMBEDDING_DIR`: Explicit directory for cached model data files.
- `MEMORY_PORTAL_OFFLINE=1`: Disable all runtime model downloads (fail closed if a model file is missing).

### Pre-Warming Model Cache on a Server

```sh
# Optional: set HF_ENDPOINT=https://hf-mirror.com
memory-portal-team-server --prepare-embedding [/optional/cache/dir]
```

## Preparing Local Source Checkouts & Offline Archives

1. Install locked dev dependencies (`Node >=24`, plugin requires `^24.22.3 || >=26.13.1`):
   ```sh
   npm ci --ignore-scripts
   ```
2. Copy only the 4 runtime assets (sufficient for development, `test:unit`, and lightweight npm packaging):
   ```sh
   npm run prepare:runtime
   ```
3. Or prepare all 7 assets (required for building `-offline.tgz` release archives):
   ```sh
   npm run prepare:local-embedding -- [optional-source-dir]
   ```
   Missing model files are downloaded from `HF_ENDPOINT` (default `https://huggingface.co`) into `.runtime/gte-source` (or the specified directory) and verified before copying into both packages' ignored `assets/local-embedding/` directories.
4. Build and verify packages:
   - Lightweight npm tarballs (`artifacts/memory-portal-0.1.0.tgz`, `artifacts/memory-portal-team-server-0.1.0.tgz`): `npm run verify:package`
   - Self-contained offline release archives + `SHA256SUMS.txt`: `npm run verify:release`

## Operational Notes

- `cardText()` encodes ordered fields as a JSON array (`projection-v2`) so embedded newlines cannot merge fields.
- `count(text, signal?)` loads only the tokenizer (`tokenizer.json` + `tokenizer_config.json`); `embed(text, signal?)` lazily loads `model_quantized.onnx` and serializes chunks through a single queue.
- Both plugin and team server must share the same embedding fingerprint; mismatched capabilities report an error instead of silently downgrading team semantic search to plaintext.
