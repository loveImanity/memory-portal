import {registerHooks} from 'node:module';
import {syntheticLoad} from './synthetic-local-embedding.mjs';
registerHooks({load: syntheticLoad});
