import {registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';
import {anchor} from './installed-runtime.mjs';
import {syntheticLoad} from './synthetic-local-embedding.mjs';
registerHooks({resolve(specifier,context,next){
 if(/mnemon/i.test(specifier))throw Error('Mnemon resolution forbidden');
 if(specifier.startsWith('@deepseek-ai/'))return next(specifier,{...context,parentURL:pathToFileURL(anchor).href});
 return next(specifier,context);
},load:syntheticLoad});
