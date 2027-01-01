// Re-export the shared deterministic synthetic embedding so plugin fixtures and
// wrappers use the exact same fingerprint/vectors as the synthetic team server.
export {SYNTHETIC_FINGERPRINT,syntheticEmbedding} from '../../../team-server/test/support/synthetic-embedding.mjs';
