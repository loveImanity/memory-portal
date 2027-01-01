import {createTeamServer as createServer} from '../../src/server.mjs';
import {syntheticEmbeddingInstance} from './synthetic-embedding.mjs';
export const syntheticEmbedding=syntheticEmbeddingInstance;
export function createTeamServer(options){return createServer({embedding:syntheticEmbeddingInstance,...options});}
