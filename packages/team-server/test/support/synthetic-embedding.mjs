// Shared deterministic synthetic embedding for both packages' fixtures and native
// probes. The fingerprint matches every synthetic team server so plugin queries can
// reach the synthetic v3 backend without a model_mismatch. No real inference runs.
export const SYNTHETIC_FINGERPRINT = 'synthetic-fixture-v1';
const WIDTH = 768;
// Order matters: a lower concept index wins. Add synonyms by extending a concept.
const concepts = ['node', 'windows', 'build', 'cache', 'automobile', 'preference', 'answer'];
const unit = i => Array.from({ length: WIDTH }, (_, n) => Number(i === n));
function bucket(text) {
  const s = String(text ?? '').toLowerCase();
  for (let i = 0; i < concepts.length; i++) if (s.includes(concepts[i])) return i;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return concepts.length + (h >>> 0) % 32;
}
export function syntheticEmbedding({ fingerprint = SYNTHETIC_FINGERPRINT } = {}) {
  return Object.freeze({
    fingerprint, dimensions: WIDTH, maxTokens: 8192,
    async count(text) { return Math.max(1, Math.ceil((String(text ?? '')).length / 4)); },
    async embed(text) { return [unit(bucket(text))]; },
  });
}
export const syntheticEmbeddingInstance = syntheticEmbedding();
