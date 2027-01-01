import {mkdir,readFile,rename,rm} from 'node:fs/promises';
import {createReadStream,createWriteStream} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {homedir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath} from 'node:url';

const resource=new URL('../assets/local-embedding/',import.meta.url);
const dimensions=768,maxTokens=8192,DEFAULT_DOWNLOAD_TIMEOUT_MS=300000;
export const HF_REVISION='2edbf5e672aab465f9ed4c154a8b61791c082c69';
export const MODEL_ASSETS=Object.freeze({
  'tokenizer.json':'3a56def25aa40facc030ea8b0b87f3688e4b3c39eb8b45d5702b3a1300fe2a20',
  'tokenizer_config.json':'24cebbf2ef20fc317256e03e52ac7b2ca326586f946a8427ecac036332bf0933',
  'model_quantized.onnx':'ab2bd164ebd8ca9003dc49a981b611e849b5d326f504c8873ba76e07fa6c0082'
});
export const RUNTIME_ASSETS=Object.freeze({
  'tokenizers.mjs':'1c4a848f86156201c033d6cd08c4cf81ae1088552acec3367f31ef086edf5af0',
  'ort.wasm.min.mjs':'6ef726f355b791129f7ddf3f62e7877a16b9b777abe87004b8ab306e6b9cf265',
  'ort-wasm-simd-threaded.mjs':'30dd851d9c00622940500f71ddd2ff8820c5cb65270816080175b958705385a8',
  'ort-wasm-simd-threaded.wasm':'71aef04959c5c1b6de461b6538e2058e306610034a85aad2742d0c7fd4533fe4'
});
const hashes={...MODEL_ASSETS,...RUNTIME_ASSETS};
const inFlight=new Map();

export function defaultCacheDir(env=process.env,home=homedir()){
  if(env.MEMORY_PORTAL_EMBEDDING_DIR)return env.MEMORY_PORTAL_EMBEDDING_DIR;
  if(env.XDG_CACHE_HOME)return join(env.XDG_CACHE_HOME,'memory-portal','local-embedding');
  return join(home,'.cache','memory-portal','local-embedding');
}
export async function verifyResource(file,expected){
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(file))hash.update(chunk);
  if(hash.digest('hex')!==expected)throw Error('local embedding resource integrity failure');
}
export async function loadOnnxSession(ort,file){return ort.InferenceSession.create(await readFile(file),{executionProviders:['wasm']});}
export function cardText(card){
  return JSON.stringify([card?.title,card?.content,card?.applicability,...(card?.pitfall?['symptom','cause','resolution','verification'].map(key=>card.pitfall[key]):[])].map(value=>value??''));
}
async function abortable(signal,work){
  signal?.throwIfAborted();
  if(!signal)return work();
  let onAbort;
  const cancelled=new Promise((_,reject)=>{onAbort=()=>reject(signal.reason);signal.addEventListener('abort',onAbort,{once:true});if(signal.aborted)onAbort();});
  try{return await Promise.race([Promise.resolve().then(work),cancelled]);}finally{signal.removeEventListener('abort',onAbort);}
}
function modelDownloadUrl(name,env=process.env){
  const base=(env.HF_ENDPOINT||'https://huggingface.co').replace(/\/+$/u,'');
  const remote=name==='model_quantized.onnx'?'onnx/'+name:name;
  return `${base}/onnx-community/gte-multilingual-base/resolve/${HF_REVISION}/${remote}`;
}
async function downloadVerified(name,url,target,expected,fetchImpl,timeoutMs=DEFAULT_DOWNLOAD_TIMEOUT_MS){
  const dir=dirname(target);
  await mkdir(dir,{recursive:true});
  const tmp=join(dir,`.${randomUUID()}.tmp`);
  let out;
  try{
    const response=await fetchImpl(url,{redirect:'follow',signal:AbortSignal.timeout(timeoutMs)});
    if(!response.ok||!response.body)throw Error(`local embedding download failed (${response.status}): ${name}`);
    const hash=createHash('sha256');
    out=createWriteStream(tmp,{mode:0o644});
    const hashed=async function*(){
      for await(const chunk of response.body){
        const buf=Buffer.from(chunk);
        hash.update(buf);
        yield buf;
      }
    };
    await pipeline(hashed(),out);
    if(!out.closed)await once(out,'close').catch(()=>{});
    if(hash.digest('hex')!==expected)throw Error('local embedding resource integrity failure');
    try{await rename(tmp,target);}catch(error){
      await verifyResource(target,expected).catch(()=>{throw error;});
      await rm(tmp,{force:true});
    }
    return target;
  }catch(error){
    if(out&&!out.closed){out.destroy();await once(out,'close').catch(()=>{});}
    await rm(tmp,{force:true}).catch(()=>{});
    throw error;
  }
}
export async function resolveEmbeddingAsset(name,{bundledDir=resource,cacheDir,env=process.env,hashes:table=hashes,fetchImpl=globalThis.fetch,timeoutMs=DEFAULT_DOWNLOAD_TIMEOUT_MS,signal}={}){
  if(typeof name!=='string'||!Object.hasOwn(table,name))throw Error(`unknown local embedding asset: ${name}`);
  const expected=table[name];
  return abortable(signal,async()=>{
    if(bundledDir!==null){
      const bundledPath=typeof bundledDir==='string'?join(bundledDir,name):fileURLToPath(new URL(name,bundledDir));
      try{await verifyResource(bundledPath,expected);return bundledPath;}catch(error){if(error.code!=='ENOENT')throw error;}
    }
    const resolvedCache=resolve(cacheDir??defaultCacheDir(env));
    const cachedPath=join(resolvedCache,name);
    try{await verifyResource(cachedPath,expected);return cachedPath;}catch(error){if(error.code!=='ENOENT')throw error;}
    if(env.MEMORY_PORTAL_OFFLINE==='1')throw Error(`local embedding model missing while MEMORY_PORTAL_OFFLINE=1: ${name}`);
    const url=modelDownloadUrl(name,env);
    const key=`${resolvedCache}\0${name}\0${expected}\0${url}`;
    let pending=inFlight.get(key);
    if(!pending){
      pending=downloadVerified(name,url,cachedPath,expected,fetchImpl,timeoutMs).finally(()=>{inFlight.delete(key);});
      inFlight.set(key,pending);
    }
    return pending;
  });
}
export async function prepareModelAssets({cacheDir,env=process.env,hashes:table=MODEL_ASSETS,fetchImpl=globalThis.fetch,timeoutMs=DEFAULT_DOWNLOAD_TIMEOUT_MS,signal}={}){
  const dir=resolve(cacheDir??defaultCacheDir(env));
  const files={};
  for(const name of Object.keys(table)){
    files[name]=await resolveEmbeddingAsset(name,{bundledDir:null,cacheDir:dir,env,hashes:table,fetchImpl,timeoutMs,signal});
  }
  return {dir,files};
}
export function createLocalEmbedding({loadTokenizer,loadModel,dimensions:width=dimensions,maxTokens:limit=maxTokens,fingerprint='synthetic'}={}){
  let tokenizerPromise,modelPromise,queue=Promise.resolve();
  const tokenizer=()=>tokenizerPromise??=(loadTokenizer??defaultTokenizer)().catch(error=>{tokenizerPromise=undefined;throw error;});
  const model=()=>modelPromise??=(loadModel??defaultModel)().catch(error=>{modelPromise=undefined;throw error;});
  const abort=signal=>signal?.throwIfAborted();
  return Object.freeze({fingerprint,dimensions:width,maxTokens:limit,
    async count(text,signal){return abortable(signal,async()=>{abort(signal);const t=await tokenizer();abort(signal);const ids=await t.encode(text);abort(signal);return t.special(ids).length;});},
    async embed(text,signal){return abortable(signal,async()=>{
      abort(signal);const t=await tokenizer();abort(signal);const ids=await t.encode(text);abort(signal);const overhead=t.special([]).length;const size=limit-overhead;if(size<1)throw Error('invalid tokenizer special tokens');
      const chunks=[];for(let i=0;i<Math.max(1,ids.length);i+=size)chunks.push(t.special(ids.slice(i,i+size)));
      const run=async()=>{abort(signal);const m=await model();const output=[];for(const chunk of chunks){abort(signal);const data=await m.run(chunk);abort(signal);if(data.length!==chunk.length*width)throw Error('invalid model output');const vector=Array.from(data.slice(0,width));const norm=Math.hypot(...vector);if(!Number.isFinite(norm)||norm===0)throw Error('invalid embedding vector');output.push(vector.map(value=>value/norm));}return output;};
      const result=queue.then(run);queue=result.catch(()=>{});return result;
    });}
  });
}
async function defaultTokenizer(){
  await verifyResource(new URL('tokenizers.mjs',resource),hashes['tokenizers.mjs']);
  const [tokFile,cfgFile]=await Promise.all([
    resolveEmbeddingAsset('tokenizer.json'),
    resolveEmbeddingAsset('tokenizer_config.json')
  ]);
  const [{Tokenizer},json,config]=await Promise.all([import(new URL('tokenizers.mjs',resource)),readFile(tokFile,'utf8'),readFile(cfgFile,'utf8')]);
  const t=new Tokenizer(JSON.parse(json),JSON.parse(config));
  return {encode:text=>t.encode(text,{add_special_tokens:false}).ids,special:ids=>[0,...ids,2]};
}
async function defaultModel(){
  await Promise.all(['ort.wasm.min.mjs','ort-wasm-simd-threaded.mjs','ort-wasm-simd-threaded.wasm'].map(name=>verifyResource(new URL(name,resource),hashes[name])));
  const modelFile=await resolveEmbeddingAsset('model_quantized.onnx');
  const ort=await import(new URL('ort.wasm.min.mjs',resource));ort.env.wasm.numThreads=1;
  const session=await loadOnnxSession(ort,modelFile);
  return {async run(ids){const values=BigInt64Array.from(ids,BigInt);const tensor=new ort.Tensor('int64',values,[1,ids.length]);const mask=new ort.Tensor('int64',BigInt64Array.from(ids,()=>1n),[1,ids.length]);const result=await session.run({input_ids:tensor,attention_mask:mask},['token_embeddings']);return result.token_embeddings.data;}};
}
export const localEmbedding=createLocalEmbedding({fingerprint:`gte-multilingual-base:${hashes['model_quantized.onnx']}:${hashes['tokenizer.json']}:${hashes['tokenizer_config.json']}:${hashes['tokenizers.mjs']}:projection-v2:cls-l2-v1`});
