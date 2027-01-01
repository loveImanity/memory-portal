import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {copyFile,mkdir,rm} from 'node:fs/promises';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
export const revision='2edbf5e672aab465f9ed4c154a8b61791c082c69';
export const DEFAULT_HF_ENDPOINT='https://huggingface.co';
export const modelAssets={
  'tokenizer.json':'3a56def25aa40facc030ea8b0b87f3688e4b3c39eb8b45d5702b3a1300fe2a20',
  'tokenizer_config.json':'24cebbf2ef20fc317256e03e52ac7b2ca326586f946a8427ecac036332bf0933',
  'model_quantized.onnx':'ab2bd164ebd8ca9003dc49a981b611e849b5d326f504c8873ba76e07fa6c0082'
};
export const runtimeAssets={
  'tokenizers.mjs':'1c4a848f86156201c033d6cd08c4cf81ae1088552acec3367f31ef086edf5af0',
  'ort.wasm.min.mjs':'6ef726f355b791129f7ddf3f62e7877a16b9b777abe87004b8ab306e6b9cf265',
  'ort-wasm-simd-threaded.mjs':'30dd851d9c00622940500f71ddd2ff8820c5cb65270816080175b958705385a8',
  'ort-wasm-simd-threaded.wasm':'71aef04959c5c1b6de461b6538e2058e306610034a85aad2742d0c7fd4533fe4'
};
export const assets={...modelAssets,...runtimeAssets};
export function resolveDownloadUrl(name,env=process.env){
  const base=(env.HF_ENDPOINT||DEFAULT_HF_ENDPOINT).replace(/\/+$/u,'');
  const modelPath=name==='model_quantized.onnx'?'onnx/'+name:name;
  return `${base}/onnx-community/gte-multilingual-base/resolve/${revision}/${modelPath}`;
}
export async function verifyFile(path,expected){const hash=createHash('sha256');for await(const chunk of createReadStream(path))hash.update(chunk);if(hash.digest('hex')!==expected)throw Error(`integrity failure: ${path}`);}
export async function prepareResources(rows){
  for(const {source,sha256} of rows)await verifyFile(source,sha256);
  for(const {source,outputs,sha256} of rows)for(const out of outputs){await mkdir(dirname(out),{recursive:true});await copyFile(source,out);await verifyFile(out,sha256);}
}
export function downloadAsset(url,path,{platform=process.platform,spawn=spawnSync}={}){
  return spawn(platform==='win32'?'curl.exe':'curl',['--fail','--location','--retry','3','--output',path,url],{stdio:'inherit'});
}
const runtimeSources={
  'tokenizers.mjs':'node_modules/@huggingface/tokenizers/dist/tokenizers.mjs',
  'ort.wasm.min.mjs':'node_modules/onnxruntime-web/dist/ort.wasm.min.mjs',
  'ort-wasm-simd-threaded.mjs':'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm':'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm'
};
export async function prepareRuntimeOnly(){
  const rows=Object.entries(runtimeAssets).map(([name,sha256])=>({
    source:join(root,runtimeSources[name]),
    sha256,
    outputs:['dsh-plugin','team-server'].map(pkg=>join(root,'packages',pkg,'assets','local-embedding',name))
  }));
  await prepareResources(rows);
}
export async function prepare(source,env=process.env){
  source=resolve(source);await mkdir(source,{recursive:true});const rows=[];
  for(const [name,sha256] of Object.entries(assets)){
    const path=runtimeSources[name]?join(root,runtimeSources[name]):join(source,name);
    if(!runtimeSources[name]){
      try{await verifyFile(path,sha256);}catch(error){
        if(error.code!=='ENOENT')throw error;
        const download=downloadAsset(resolveDownloadUrl(name,env),path);
        if(download.status!==0){await rm(path,{force:true});throw Error(`download failed: ${name}`);}
      }
    }
    rows.push({source:path,sha256,outputs:['dsh-plugin','team-server'].map(pkg=>join(root,'packages',pkg,'assets','local-embedding',name))});
  }
  await prepareResources(rows);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(process.argv[2]==='--runtime-only')await prepareRuntimeOnly();
  else await prepare(process.argv[2]??join(root,'.runtime','gte-source'));
}
