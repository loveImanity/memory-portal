import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cardText, createLocalEmbedding, localEmbedding, verifyResource, loadOnnxSession} from '../packages/dsh-plugin/src/local-embedding.mjs';
import {mkdtemp,writeFile,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

test('card projection excludes metadata and fixes pitfall order', () => {
  assert.equal(cardText({title:'T',content:'C',applicability:'A',pitfall:{verification:'V',resolution:'R',cause:'B',symptom:'S'},evidence:[{excerpt:'secret'}]}), '["T","C","A","S","B","R","V"]');
  assert.notEqual(cardText({title:'T',content:'C'}),cardText({title:'T',applicability:'C'}));
  assert.notEqual(cardText({title:'a\nb',content:'c',applicability:'d'}),cardText({title:'a',content:'b\nc',applicability:'d'}));
});

test('prepared tokenizer counts synthetic text with both special tokens', async () => {
  assert.equal(await localEmbedding.count('hello'),4);
  assert.equal(await localEmbedding.count(''),2);
});

test('team runtime has the same projection and vector space', async () => {
  const team=await import('../packages/team-server/src/local-embedding.mjs');
  assert.equal(team.cardText({title:'T',content:'C',applicability:'A'}),'["T","C","A"]');
  assert.equal(team.localEmbedding.fingerprint,localEmbedding.fingerprint);
  assert.match(team.localEmbedding.fingerprint,/:projection-v2:/);
  assert.equal(await team.localEmbedding.count('hello'),4);
});

test('count and embed abort promptly during tokenizer initialization and tokenization', async () => {
  for (const modulePath of ['../packages/dsh-plugin/src/local-embedding.mjs','../packages/team-server/src/local-embedding.mjs']) {
    const {createLocalEmbedding:create}=await import(modulePath);
    for (const phase of ['load','encode']) for(const method of ['count','embed']) {
      let release,started,modelLoads=0;
      const wait=new Promise(resolve=>{release=resolve;}),begun=new Promise(resolve=>{started=resolve;});
      const tokenizer={encode:async()=>{if(phase==='encode'){started();await wait;}return [1];},special:ids=>[0,...ids,2]};
      const runtime=create({loadTokenizer:async()=>{if(phase==='load'){started();await wait;}return tokenizer;},loadModel:async()=>{modelLoads++;return {run:async()=>[]};}});
      const controller=new AbortController(),reason=new Error('cancelled synthetic');
      const pending=runtime[method]('x',controller.signal);await begun;controller.abort(reason);
      const result=await Promise.race([pending.then(()=>null,error=>error),new Promise(resolve=>setTimeout(()=>resolve(null),100))]);
      release();await pending.catch(()=>{});await new Promise(resolve=>setImmediate(resolve));
      assert.equal(result,reason,`${modulePath} ${method} ${phase}`);assert.equal(modelLoads,0);
    }
  }
});

test('download chooses the native curl executable on each platform', async () => {
  const {downloadAsset}=await import('../scripts/prepare-local-embedding.mjs');
  for(const [platform,expected] of [['win32','curl.exe'],['linux','curl'],['darwin','curl']]) {
    let call;downloadAsset('https://example.invalid/model','target',{platform,spawn:(...args)=>{call=args;return {status:0};}});
    assert.equal(call[0],expected);assert(call[1].includes('https://example.invalid/model'));assert(call[1].includes('target'));
  }
});

test('counts special tokens without truncation and pools each chunk CLS', async () => {
  const inputs=[];
  const runtime=createLocalEmbedding({maxTokens:4,dimensions:2,loadTokenizer:async()=>({encode:async text=>Array.from(text, ch=>ch.charCodeAt(0)),special:ids=>[101,...ids,102]}),loadModel:async()=>({run:async ids=>{inputs.push(ids);return [3,4,...ids.slice(1).flatMap(()=>[99,99])];}})});
  assert.equal(await runtime.count('abcde'),7);
  assert.deepEqual(await runtime.embed('abcde'),[[0.6,0.8],[0.6,0.8],[0.6,0.8]]);
  assert.deepEqual(inputs,[[101,97,98,102],[101,99,100,102],[101,101,102]]);
});

test('8192-token boundary includes specials and longer text produces another chunk', async () => {
  const lengths=[];
  const runtime=createLocalEmbedding({dimensions:2,loadTokenizer:async()=>({encode:async text=>Array(text.length).fill(5),special:ids=>[0,...ids,2]}),loadModel:async()=>({run:async ids=>{lengths.push(ids.length);const out=new Float32Array(ids.length*2);out[0]=3;out[1]=4;return out;}})});
  assert.equal(await runtime.count('x'.repeat(8190)),8192);
  assert.equal(await runtime.count('x'.repeat(8191)),8193);
  assert.deepEqual(await runtime.embed('x'.repeat(8191)),[[0.6,0.8],[0.6,0.8]]);
  assert.deepEqual(lengths,[8192,3]);
});

test('missing tokenizer fails offline without invoking model', async () => {
  let loaded=false;
  const runtime=createLocalEmbedding({loadTokenizer:async()=>{throw Error('offline');},loadModel:async()=>{loaded=true;}});
  await assert.rejects(runtime.count('hello'),/offline/);
  assert.equal(loaded,false);
});

test('rejects model outputs not matching sequence shape', async () => {
  const runtime=createLocalEmbedding({maxTokens:4,dimensions:2,loadTokenizer:async()=>({encode:async()=>[1],special:ids=>[101,...ids,102]}),loadModel:async()=>({run:async()=>[3,4]})});
  await assert.rejects(runtime.embed('x'),/model output/);
});

test('queued embedding rejects promptly when cancelled', async () => {
  let release,started;
  const begun=new Promise(resolve=>{started=resolve;});
  const wait=new Promise(resolve=>{release=resolve;});
  const runtime=createLocalEmbedding({maxTokens:4,dimensions:2,loadTokenizer:async()=>({encode:async()=>[1],special:ids=>[101,...ids,102]}),loadModel:async()=>({run:async()=>{started();await wait;return [3,4,0,0,0,0];}})});
  const first=runtime.embed('first');await begun;
  const controller=new AbortController(),second=runtime.embed('second',controller.signal);await new Promise(resolve=>setImmediate(resolve));controller.abort();
  const outcome=await Promise.race([second.then(()=>false,()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),100))]);
  release();await first;await second.catch(()=>{});
  assert.equal(outcome,true);
});

test('WASM model session receives file bytes rather than a fetch URL', async () => {
  const dir=await mkdtemp(join(tmpdir(),'embedding-model-'));
  try {
    const path=join(dir,'model');await writeFile(path,'synthetic model');
    let input;const ort={InferenceSession:{create:async value=>{input=value;return {};}}};
    await loadOnnxSession(ort,path);
    assert.equal(Buffer.from(input).toString(),'synthetic model');
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('resource integrity rejects a modified asset', async () => {
  const dir=await mkdtemp(join(tmpdir(),'embedding-integrity-'));
  try {
    const file=join(dir,'asset');
    await writeFile(file,'abc');
    await verifyResource(file,'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    await writeFile(file,'abd');
    await assert.rejects(verifyResource(file,'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'),/integrity/);
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('preparation copies only integrity-verified resources into each destination', async () => {
  const {prepareResources}=await import('../scripts/prepare-local-embedding.mjs');
  const dir=await mkdtemp(join(tmpdir(),'embedding-prepare-'));
  try {
    const source=join(dir,'source');await writeFile(source,'abc');
    const outputs=[join(dir,'a','asset'),join(dir,'b','asset')];
    await prepareResources([{source,outputs,sha256:'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'}]);
    assert.equal(await readFile(outputs[0],'utf8'),'abc');assert.equal(await readFile(outputs[1],'utf8'),'abc');
    await writeFile(source,'tampered');
    await assert.rejects(prepareResources([{source,outputs,sha256:'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'}]),/integrity/);
    assert.equal(await readFile(outputs[0],'utf8'),'abc');
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('archive integrity verification rejects modified packaged bytes', async () => {
  const {verifyArchiveResources}=await import('../scripts/verify-package.mjs');
  const dir=await mkdtemp(join(tmpdir(),'embedding-archive-'));
  try {
    await writeFile(join(dir,'asset'),'abc');
    await verifyArchiveResources(dir,{'asset':'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'});
    await writeFile(join(dir,'asset'),'abd');
    await assert.rejects(verifyArchiveResources(dir,{'asset':'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'}),/integrity/);
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('prepare-local-embedding defaults to huggingface.co and honors HF_ENDPOINT', async () => {
  const mod=await import('../scripts/prepare-local-embedding.mjs');
  assert.equal(typeof mod.resolveDownloadUrl,'function');
  assert.equal(typeof mod.prepareRuntimeOnly,'function');
  assert.match(mod.resolveDownloadUrl('tokenizer.json',{}),/^https:\/\/huggingface\.co\/onnx-community\/gte-multilingual-base\/resolve\/[a-f0-9]+\/tokenizer\.json$/);
  assert.match(mod.resolveDownloadUrl('model_quantized.onnx',{}),/^https:\/\/huggingface\.co\/onnx-community\/gte-multilingual-base\/resolve\/[a-f0-9]+\/onnx\/model_quantized\.onnx$/);
  assert.match(mod.resolveDownloadUrl('tokenizer.json',{HF_ENDPOINT:'https://hf-mirror.com/'}),/^https:\/\/hf-mirror\.com\/onnx-community\/gte-multilingual-base\/resolve\/[a-f0-9]+\/tokenizer\.json$/);
});

test('resolveEmbeddingAsset prefers bundled file, then cache, and fails closed on tampered cache', async () => {
  const {resolveEmbeddingAsset}=await import('../packages/dsh-plugin/src/local-embedding.mjs');
  assert.equal(typeof resolveEmbeddingAsset,'function');
  const dir=await mkdtemp(join(tmpdir(),'embedding-resolve-'));
  const bundledDir=join(dir,'bundled'),cacheDir=join(dir,'cache');
  const payload='synthetic-tokenizer-bytes';
  const expected=createHash('sha256').update(payload).digest('hex');
  try {
    await (await import('node:fs/promises')).mkdir(bundledDir,{recursive:true});
    await (await import('node:fs/promises')).mkdir(cacheDir,{recursive:true});
    await writeFile(join(bundledDir,'tokenizer.json'),payload);
    let fetchCalls=0;
    const fakeFetch=async()=>{fetchCalls++;throw Error('should not fetch');};
    const resolvedBundled=await resolveEmbeddingAsset('tokenizer.json',{
      bundledDir:pathToFileURL(bundledDir+'/'),cacheDir,hashes:{'tokenizer.json':expected},fetchImpl:fakeFetch
    });
    assert.equal(resolvedBundled,join(bundledDir,'tokenizer.json'));
    assert.equal(fetchCalls,0);

    await rm(join(bundledDir,'tokenizer.json'));
    await writeFile(join(cacheDir,'tokenizer.json'),payload);
    const resolvedCache=await resolveEmbeddingAsset('tokenizer.json',{
      bundledDir:pathToFileURL(bundledDir+'/'),cacheDir,hashes:{'tokenizer.json':expected},fetchImpl:fakeFetch
    });
    assert.equal(resolvedCache,join(cacheDir,'tokenizer.json'));
    assert.equal(fetchCalls,0);

    await writeFile(join(cacheDir,'tokenizer.json'),'tampered-bytes');
    await assert.rejects(resolveEmbeddingAsset('tokenizer.json',{
      bundledDir:pathToFileURL(bundledDir+'/'),cacheDir,hashes:{'tokenizer.json':expected},fetchImpl:fakeFetch
    }),/integrity/);
    assert.equal(await readFile(join(cacheDir,'tokenizer.json'),'utf8'),'tampered-bytes');
    assert.equal(fetchCalls,0);
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('resolveEmbeddingAsset downloads atomically with SHA-256 verification and cleans up failed temps', async () => {
  const {resolveEmbeddingAsset}=await import('../packages/dsh-plugin/src/local-embedding.mjs');
  const dir=await mkdtemp(join(tmpdir(),'embedding-download-'));
  const bundledDir=join(dir,'bundled'),cacheDir=join(dir,'cache');
  const payload='fresh-model-bytes';
  const expected=createHash('sha256').update(payload).digest('hex');
  try {
    let seenUrl;
    const goodFetch=async url=>{seenUrl=url;return new Response(payload,{status:200});};
    const file=await resolveEmbeddingAsset('tokenizer.json',{
      bundledDir:pathToFileURL(bundledDir+'/'),cacheDir,hashes:{'tokenizer.json':expected},
      env:{HF_ENDPOINT:'https://mirror.example/'},fetchImpl:goodFetch
    });
    assert.equal(file,join(cacheDir,'tokenizer.json'));
    assert.equal(await readFile(file,'utf8'),payload);
    assert.match(seenUrl,/^https:\/\/mirror\.example\/onnx-community\/gte-multilingual-base\/resolve\/[a-f0-9]+\/tokenizer\.json$/);
    assert.deepEqual(await readdir(cacheDir),['tokenizer.json']);

    const badCache=join(dir,'bad-cache');
    await assert.rejects(resolveEmbeddingAsset('tokenizer.json',{
      bundledDir:pathToFileURL(bundledDir+'/'),cacheDir:badCache,hashes:{'tokenizer.json':expected},
      fetchImpl:async()=>new Response('corrupted',{status:200})
    }),/integrity/);
    assert.deepEqual(await readdir(badCache),[]);
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('resolveEmbeddingAsset respects MEMORY_PORTAL_OFFLINE=1 and deduplicates concurrent downloads', async () => {
  const {resolveEmbeddingAsset}=await import('../packages/dsh-plugin/src/local-embedding.mjs');
  const dir=await mkdtemp(join(tmpdir(),'embedding-concurrent-'));
  const bundledDir=join(dir,'bundled'),cacheDir=join(dir,'cache');
  const payload='concurrent-model-bytes';
  const expected=createHash('sha256').update(payload).digest('hex');
  try {
    let offlineFetches=0;
    await assert.rejects(resolveEmbeddingAsset('tokenizer.json',{
      bundledDir:pathToFileURL(bundledDir+'/'),cacheDir,hashes:{'tokenizer.json':expected},
      env:{MEMORY_PORTAL_OFFLINE:'1'},fetchImpl:async()=>{offlineFetches++;return new Response(payload,{status:200});}
    }),/offline/i);
    assert.equal(offlineFetches,0);

    let fetchCount=0,release;
    const gate=new Promise(resolve=>{release=resolve;});
    const slowFetch=async()=>{fetchCount++;await gate;return new Response(payload,{status:200});};
    const controller=new AbortController();
    const p1=resolveEmbeddingAsset('tokenizer.json',{
      bundledDir:pathToFileURL(bundledDir+'/'),cacheDir,hashes:{'tokenizer.json':expected},
      fetchImpl:slowFetch,signal:controller.signal
    });
    const p2=resolveEmbeddingAsset('tokenizer.json',{
      bundledDir:pathToFileURL(bundledDir+'/'),cacheDir,hashes:{'tokenizer.json':expected},
      fetchImpl:slowFetch
    });
    await new Promise(resolve=>setImmediate(resolve));
    controller.abort(new Error('caller1 aborted'));
    await assert.rejects(p1,/caller1 aborted/);
    release();
    const path2=await p2;
    assert.equal(path2,join(cacheDir,'tokenizer.json'));
    assert.equal(fetchCount,1);
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('plugin and team-server local-embedding modules stay byte-for-byte identical', async () => {
  const a=await readFile(new URL('../packages/dsh-plugin/src/local-embedding.mjs',import.meta.url),'utf8');
  const b=await readFile(new URL('../packages/team-server/src/local-embedding.mjs',import.meta.url),'utf8');
  assert.equal(a,b);
});

test('concurrent createLocalEmbedding calls isolate caller abort without poisoning shared init', async () => {
  let release,loadCalls=0;
  const gate=new Promise(resolve=>{release=resolve;});
  const runtime=createLocalEmbedding({
    loadTokenizer:async signal=>{
      loadCalls++;
      signal?.throwIfAborted();
      await gate;
      signal?.throwIfAborted();
      return {encode:async()=>[1,2],special:ids=>[0,...ids,2]};
    },
    loadModel:async()=>({run:async()=>[]})
  });
  const c1=new AbortController(),c2=new AbortController();
  const p1=runtime.count('a',c1.signal);
  const p2=runtime.count('b',c2.signal);
  await new Promise(resolve=>setImmediate(resolve));
  c1.abort(new Error('caller1 cancelled'));
  await assert.rejects(p1,/caller1 cancelled/);
  release();
  assert.equal(await p2,4);
  assert.equal(loadCalls,1);
});

test('resolveEmbeddingAsset cleans up temp file on mid-stream error, rejects prototype keys, and normalizes cache key', async () => {
  const {resolveEmbeddingAsset}=await import('../packages/dsh-plugin/src/local-embedding.mjs');
  const dir=await mkdtemp(join(tmpdir(),'embedding-stream-err-'));
  const bundledDir=join(dir,'bundled'),cacheDir=join(dir,'cache');
  const payload='stream-ok-bytes';
  const expected=createHash('sha256').update(payload).digest('hex');
  try {
    await assert.rejects(resolveEmbeddingAsset('toString',{bundledDir:pathToFileURL(bundledDir+'/'),cacheDir}),/unknown local embedding asset/);

    const failingStream=new ReadableStream({
      start(controller){
        controller.enqueue(new TextEncoder().encode('partial'));
        controller.error(new Error('mid-stream reset'));
      }
    });
    await assert.rejects(resolveEmbeddingAsset('tokenizer.json',{
      bundledDir:pathToFileURL(bundledDir+'/'),cacheDir,hashes:{'tokenizer.json':expected},
      fetchImpl:async()=>new Response(failingStream,{status:200})
    }),/mid-stream reset/);
    assert.deepEqual(await readdir(cacheDir),[]);

    let fetches=0,release;
    const gate=new Promise(resolve=>{release=resolve;});
    const slowFetch=async()=>{fetches++;await gate;return new Response(payload,{status:200});};
    const p1=resolveEmbeddingAsset('tokenizer.json',{
      bundledDir:pathToFileURL(bundledDir+'/'),cacheDir:cacheDir+join('/','.'),hashes:{'tokenizer.json':expected},fetchImpl:slowFetch
    });
    const p2=resolveEmbeddingAsset('tokenizer.json',{
      bundledDir:pathToFileURL(bundledDir+'/'),cacheDir,hashes:{'tokenizer.json':expected},fetchImpl:slowFetch
    });
    release();
    await Promise.all([p1,p2]);
    assert.equal(fetches,1);
  } finally {await rm(dir,{recursive:true,force:true});}
});
