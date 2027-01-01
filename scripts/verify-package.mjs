import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {assets,modelAssets,runtimeAssets,verifyFile} from './prepare-local-embedding.mjs';
import {verifyNativeHost} from './smoke-host.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const plugin='memory-portal',server='memory-portal-team-server';
export async function verifyArchiveResources(dir,expected=assets){for(const [name,sha256] of Object.entries(expected))await verifyFile(join(dir,name),sha256);}
const hostAssets=['cordis.patch.yml','assets/icon.svg','client/bundle.js','locale/en.json','locale/zh-CN.json','LICENSE','THIRD_PARTY_NOTICES.md','LICENSE-APACHE-2.0.txt','ONNXRUNTIME-THIRD-PARTY-NOTICES.txt','src/plugin.mjs'];
const teamDocs=['README.md','README.zh-CN.md','docs/source-provenance.md','docs/protocol.md','docs/build.md','docs/deploy.md'];
const serverAssets=['bin/team-server.mjs','src/server.mjs','src/admin-ui/index.html','src/admin-ui/app.mjs','src/admin-ui/styles.css','examples/team-server.example.json',...teamDocs,'LICENSE','THIRD_PARTY_NOTICES.md','LICENSE-APACHE-2.0.txt','ONNXRUNTIME-THIRD-PARTY-NOTICES.txt'];
const allows={
 [plugin]:/^(?:package\.json|README(?:\.zh-CN)?\.md|LICENSE|LICENSE-APACHE-2\.0\.txt|ONNXRUNTIME-THIRD-PARTY-NOTICES\.txt|cordis\.patch\.yml|assets\/icon\.svg|assets\/local-embedding\/(?:tokenizer\.json|tokenizer_config\.json|model_quantized\.onnx|tokenizers\.mjs|ort\.wasm\.min\.mjs|ort-wasm-simd-threaded\.(?:mjs|wasm))|client\/bundle\.js|locale\/(?:en|zh-CN)\.json|THIRD_PARTY_NOTICES\.md|src\/(?:[\w-]+\/)*[\w-]+\.mjs)$/u,
 [server]:/^(?:package\.json|README(?:\.zh-CN)?\.md|LICENSE|THIRD_PARTY_NOTICES\.md|LICENSE-APACHE-2\.0\.txt|ONNXRUNTIME-THIRD-PARTY-NOTICES\.txt|assets\/local-embedding\/(?:tokenizer\.json|tokenizer_config\.json|model_quantized\.onnx|tokenizers\.mjs|ort\.wasm\.min\.mjs|ort-wasm-simd-threaded\.(?:mjs|wasm))|bin\/team-server\.mjs|scripts\/check\.mjs|docs\/[\w-]+\.md|examples\/team-server\.example\.json|src\/(?:[\w-]+\/)*[\w-]+\.(?:mjs|html|css))$/u
};
const noMnemon=/(?:@deepseek-ai\/)?dsh-mnemon|(?:["'`])(?:@[^/]+\/)?mnemon(?:[/-][\w./-]+)?["'`]/iu;
export function validateInventory(name,entries,{mode='npm'}={}){
 const allow=allows[name];assert(allow,`unknown package ${name}`);
 const seen=new Set();
 for(const entry of entries){
  const development=/(?:^|[\/._-])(?:tests?|specs?|fixtures?|mocks?)(?:[\/._-]|$)|(?:^|\/)(?:secrets?|credentials?|keys?|node_modules|profiles?)(?:\/|\.)/iu;
  const serverOnly=name===plugin&&/^package\/src\/(?:server\.mjs|admin-api\.mjs|token-registry\.mjs|admin-ui\/)/u.test(entry);
  assert(entry.startsWith('package/')&&!seen.has(entry)&&allow.test(entry.slice(8))&&!development.test(entry)&&!serverOnly,`unexpected package entry: ${entry}`);
  if(mode==='npm')assert(!Object.hasOwn(modelAssets,entry.replace(/^package\/assets\/local-embedding\//u,'')),`npm archive must not bundle model data: ${entry}`);
  seen.add(entry);
 }
 const requiredAssets=mode==='offline'?Object.keys(assets):Object.keys(runtimeAssets);
 for(const path of ['package.json',...(name===plugin?hostAssets:serverAssets),...requiredAssets.map(x=>'assets/local-embedding/'+x)])assert(seen.has('package/'+path),`missing package entry: ${path}`);
}
const staleInstruction=/(?:outside I4(?:'s)? ownership|recorded (?:release|publication) blocker|Do not (?:use them|deploy) from (?:those|these) files|Packaging (?:documentation )?(?:notice|warning)|Bundled documentation warning|随包文档提示|不在 I4 文件所有权范围|不得据此部署|发布前必须[^。\n]{0,40}修订)/iu;
const privateNotice=/(?:private source snapshot|not an npm publication|redistribution requires the owner's authorization|private MemBridge-derived code|私有包|私有源码快照|再分发须经所有者授权)/iu;
const oldPreview=/\.memory-portal-team-preview(?!-v4)/u;
const oldTeamPath=/(?:\/var\/lib\/membridge-team|\/etc\/membridge-team)\b/u;
const oldProvenanceClaim=/All 11 baseline server test suites|Only the package-boundary suite's name\/bin\/import\/version expectations change/u;
/** Check the extracted archive's own instructions and non-secret example, not repository prose. */
export function verifyTeamDocs(dir){
 const docs={};
 for(const rel of teamDocs){
  let body;
  try{body=readFileSync(join(dir,rel),'utf8');}catch{assert.fail(`missing packaged instruction: ${rel}`);}
  assert(body.trim().length>0,`empty packaged instruction: ${rel}`);
  docs[rel]=body;
 }
 for(const rel of ['README.md','README.zh-CN.md']){
  const body=docs[rel];
  assert.match(body,/\/v4\b/u,`${rel} must document the current /v4 endpoint`);
  assert.match(body,/\.memory-portal-team-preview-v4\b/u,`${rel} must document the current v4 preview directory`);
  assert.doesNotMatch(body,/\/v3\b/u,`${rel} contains stale /v3 instructions`);
  assert.doesNotMatch(body,/membridge-team|MEMBRIDGE_/u,`${rel} contains legacy team-server naming`);
  assert.doesNotMatch(body,privateNotice,`${rel} contains stale private-package notice`);
 }
 assert.match(docs['docs/protocol.md'],/HTTP v4/u,'docs/protocol.md must document the current HTTP v4 contract');
 assert.match(docs['docs/protocol.md'],/portal-format\.json/u,'docs/protocol.md must document the v4 format marker');
 assert.match(docs['docs/protocol.md'],/unsupported_protocol/u,'docs/protocol.md must document the rejected legacy protocol');
 assert.match(docs['docs/build.md'],/\/v4\b/u,'docs/build.md must document the current /v4 runtime');
 assert.match(docs['docs/build.md'],/verify-package\.mjs/u,'docs/build.md must document the archive verifier');
 assert.match(docs['docs/deploy.md'],/--preview/u,'docs/deploy.md must document the preview CLI');
 assert.match(docs['docs/deploy.md'],/\.memory-portal-team-preview-v4\b/u,'docs/deploy.md must document the current preview directory');
 const provenance=docs['docs/source-provenance.md'];
 assert.match(provenance,/\bMIT\b/u,'docs/source-provenance.md must document the MIT License');
 assert.match(provenance,/HTTP `\/v4`/u,'docs/source-provenance.md must document the current HTTP /v4 service');
 assert.match(provenance,/`membridge-team\/v4`/u,'docs/source-provenance.md must document the current membridge-team/v4 storage namespace');
 assert.match(provenance,/`\/v3\*?`[^.\n]*\b410\b[^.\n]*unsupported_protocol/u,'docs/source-provenance.md must document that legacy /v3 requests are rejected with 410 unsupported_protocol');
 assert.match(provenance,/(?:legacy|old)[^.\n]*(?:stores?|directories)[^.\n]*(?:refused|rejected)/iu,'docs/source-provenance.md must document that legacy stores are refused');
 assert.match(provenance,/tests[^.\n]*excluded from (?:published|the(?: release)?) archives?/iu,'docs/source-provenance.md must document that source tests are excluded from published archives');
 assert.doesNotMatch(provenance,oldProvenanceClaim,'docs/source-provenance.md must not retain the superseded baseline-test claim');
 assert.doesNotMatch(provenance,privateNotice,'docs/source-provenance.md must not retain private non-redistribution notices');
 let example;
 try{example=JSON.parse(readFileSync(join(dir,'examples','team-server.example.json'),'utf8'));}catch{assert.fail('missing packaged example: examples/team-server.example.json');}
 assert.equal(example.dataDir,'/var/lib/memory-portal-team','examples/team-server.example.json must use the current non-secret dataDir placeholder');
 assert.equal(example.allowRegistration,false,'examples/team-server.example.json must default allowRegistration to false');
 for(const [rel,body] of Object.entries(docs)){
  assert.doesNotMatch(body,staleInstruction,`${rel} contains a superseded documentation warning`);
  assert.doesNotMatch(body,privateNotice,`${rel} contains a stale private-package notice`);
  assert.doesNotMatch(body,oldPreview,`${rel} contains the legacy preview directory`);
  assert.doesNotMatch(body,oldTeamPath,`${rel} contains the legacy team-server path`);
 }
}
function cmd(bin,args,options={}){
 const r=spawnSync(bin,args,{cwd:root,encoding:'utf8',timeout:300000,...options});
 assert.equal(r.status,0,`${bin} failed: ${r.error??r.stderr??''}\n${r.stdout??''}`);return r.stdout;
}
function npmPack(name,stage){
 const args=['pack','--workspace',name,'--json','--offline','--ignore-scripts'];
 const env={...process.env,npm_config_pack_destination:stage,npm_config_offline:'true',npm_config_audit:'false',npm_config_fund:'false'};
 const out=process.env.npm_execpath?cmd(process.execPath,[process.env.npm_execpath,...args],{env}):process.platform==='win32'
  ?cmd(process.env.ComSpec??'cmd.exe',['/d','/s','/c',['npm.cmd',...args].join(' ')],{env}):cmd('npm',args,{env});
 const payload=JSON.parse(out),receipt=Array.isArray(payload)?payload[0]:payload[name];assert.equal(receipt?.name,name);assert.equal(receipt.filename,`${name}-${receipt.version}.tgz`);assert.equal(basename(receipt.filename),receipt.filename);
 assert.equal(receipt.bundled.length,0);return receipt;
}
const parse=path=>JSON.parse(readFileSync(path,'utf8'));
function manifestAndImports(name,dir,entries,receipt){
 const manifest=parse(join(dir,'package.json')),source=parse(join(root,'packages',name===plugin?'dsh-plugin':'team-server','package.json'));
 assert.equal(manifest.name,name);assert.equal(manifest.version,source.version);assert.equal(manifest.version,receipt.version);
 assert.equal(manifest.license,'MIT');assert.notEqual(manifest.private,true);assert.equal(manifest.publishConfig?.access,'public');
 assert.doesNotMatch(JSON.stringify(manifest),noMnemon);
 const exists=rel=>assert(entries.includes('package/'+rel.replace(/^\.\//u,'')),`missing exported resource ${rel}`);
 for(const rel of Object.values(manifest.exports))if(rel.includes('*'))for(const lang of ['en','zh-CN'])exists(rel.replace('*',lang));else exists(rel);
 if(name===plugin){
  assert.deepEqual(Object.keys(manifest.peerDependencies).sort(),['@deepseek-ai/dsh-tools','@deepseek-ai/schemastery']);
  for(const key of Object.keys(manifest.peerDependencies))assert.equal(manifest.peerDependenciesMeta?.[key]?.optional,true);
  assert.deepEqual(manifest.dependencies??{},{});assert.deepEqual(manifest.bin??{},{});exists(manifest.dsh.bundle.patch);
 }else{
  for(const key of ['dependencies','devDependencies','optionalDependencies','peerDependencies','dsh'])assert.deepEqual(manifest[key]??{},{});
  assert.deepEqual(Object.keys(manifest.bin),[server]);exists(manifest.bin[server]);
 }
 for(const archived of entries.filter(p=>/\.(?:mjs|js|ya?ml)$/u.test(p)&&!p.startsWith('package/assets/local-embedding/'))){
  const text=readFileSync(join(dir,archived.slice(8)),'utf8');if(!archived.endsWith('.mjs'))assert(!noMnemon.test(text),`Mnemon runtime name in ${archived}`);
  const matches=text.matchAll(/(?:(?<!['"`])\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\(\s*)['"]([^'"\n]+)['"]/gu);
  for(const [,spec] of matches){
   if(spec.startsWith('.')){const path=new URL(spec,pathToFileURL(join(dir,archived.slice(8))));assert(path.href.startsWith(pathToFileURL(dir+'/').href),`escaping local import in ${archived}`);assert.doesNotThrow(()=>readFileSync(path),`missing local import in ${archived}: ${spec}`);}
   else assert(spec.startsWith('node:')||(name===plugin&&(Object.hasOwn(manifest.peerDependencies,spec)||archived==='package/client/bundle.js'&&spec==='react')),`unexpected import in ${archived}: ${spec}`);
  }
 }
 return manifest;
}
export async function verifyTeamCli(dir,stage,manifest){
 mkdirSync(stage,{recursive:true});
 const token='synthetic-archive-v4-probe-123456',config=join(stage,'synthetic-server.json');
 const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(?:SystemRoot|windir|TMP|TEMP|TMPDIR|PATH)$/iu.test(key)));
 env.PORTAL_ARCHIVE_TEST_TOKEN=token;
 const modulePath=pathToFileURL(join(dir,manifest.exports['.'])).href;
 cmd(process.execPath,['--input-type=module','-e',`import {createTeamServer} from ${JSON.stringify(modulePath)}; if(typeof createTeamServer!=='function')process.exitCode=1;`],{env,cwd:stage});
 writeFileSync(config,JSON.stringify({dataDir:join(stage,'synthetic-team-data'),host:'127.0.0.1',port:0,allowRegistration:false,tokenEnvs:['PORTAL_ARCHIVE_TEST_TOKEN']}));
 const child=spawn(process.execPath,[join(dir,manifest.bin[server]),config],{env,cwd:stage,stdio:['ignore','pipe','pipe']});
 const exited=once(child,'exit');let stdout='',stderr='';child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stderr.on('data',chunk=>{stderr+=chunk;});
 try{
  const address=await new Promise((accept,reject)=>{
   const timeout=setTimeout(()=>reject(Error('packed team CLI startup timeout')),10000);
   child.once('error',error=>{clearTimeout(timeout);reject(error);});
   exited.then(([code])=>{clearTimeout(timeout);reject(Error(`packed team CLI exited ${code}: ${stderr}`));},reject);
   child.stdout.on('data',chunk=>{stdout+=chunk;const newline=stdout.indexOf('\n');if(newline<0)return;clearTimeout(timeout);try{accept(JSON.parse(stdout.slice(0,newline)));}catch(error){reject(error);}});
  });
  assert.equal(address.status,'listening');assert.equal(address.host,'127.0.0.1');assert.equal(address.protocol,'http');assert.equal(address.path,'/v4');assert(Number.isInteger(address.port)&&address.port>0&&address.port<=65535);
  const send=(path,credential)=>fetch(`http://127.0.0.1:${address.port}${path}`,{method:'POST',headers:{authorization:`Bearer ${credential}`,'content-type':'application/json'},body:JSON.stringify({operation:'facts',teamId:'default',projectId:'synthetic-probe',input:{}}),signal:AbortSignal.timeout(5000),redirect:'error'});
  const ok=await send('/v4',token);assert.equal(ok.status,200);assert.deepEqual(await ok.json(),{ok:true,revision:'0',result:{revision:'0'}});
  const denied=await send('/v4','synthetic-invalid-probe');assert.equal(denied.status,401);assert.deepEqual(await denied.json(),{ok:false,error:{code:'unauthorized'}});
  const legacy=await send('/v3',token);const acceptedV3=legacy.status>=200&&legacy.status<300;
  assert.equal(legacy.status,410,`expected /v3 rejected, got ${legacy.status}`);
  assert.deepEqual(await legacy.json(),{ok:false,error:{code:'unsupported_protocol'}});
  assert(!stdout.includes(token)&&!stderr.includes(token));
  return {path:address.path,acceptedV3};
 }finally{if(child.exitCode===null&&child.signalCode===null&&child.pid)child.kill();await exited.catch(()=>{});}
}

/** Rebuild-check the sources, then require the extracted plugin to ship exactly that browser bundle. */
export function verifyPackedBundle(dir){
 const builder=join(root,'packages','dsh-plugin','scripts','build-client.mjs');
 cmd(process.execPath,[builder,'--check'],{cwd:root});
 const sha256=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
 const expected=sha256(join(root,'packages','dsh-plugin','client','bundle.js'));
 const actual=sha256(join(dir,'client','bundle.js'));
 assert.equal(actual,expected,`Stale Client bundle in unpacked plugin archive: ${dir}`);
}

/** Dual-track pack & verify: mode='npm' (lightweight ~4 MB tarballs) or mode='offline' (full self-contained tarballs + SHA256SUMS.txt). */
export async function verifyPackages({destination=join(root,'artifacts'),mode='npm',requireNative=false}={}){
 assert(mode==='npm'||mode==='offline',`unsupported verify mode: ${mode}`);
 const runNative=requireNative||Boolean(process.env.DSH_INSTALL_DIR&&process.env.DSH_NODE_EXECUTABLE);
 if(requireNative)assert(process.env.DSH_INSTALL_DIR&&process.env.DSH_NODE_EXECUTABLE,'DSH_INSTALL_DIR and DSH_NODE_EXECUTABLE are required when requireNative=true');
 const stage=mkdtempSync(join(tmpdir(),'memory-portal-pack-'));
 try{
  assert.doesNotMatch(readFileSync(join(root,'package-lock.json'),'utf8'),/dsh-mnemon|node_modules\/(?:@[^/]+\/)?mnemon/iu);
  cmd(process.execPath,[join(root,'packages/dsh-plugin/scripts/build-client.mjs'),'--check']);
  const artifacts=[];
  let teamProbe,nativeProbe;
  for(const name of [plugin,server]){
   const pkgDir=join(root,'packages',name===plugin?'dsh-plugin':'team-server');
   const receipt=npmPack(name,stage);
   let archive=join(stage,receipt.filename);
   let filename=receipt.filename;
   const npmEntries=cmd('tar',['-tzf',archive]).trim().split(/\r?\n/u);
   assert.deepEqual([...npmEntries].sort(),receipt.files.map(row=>'package/'+row.path).sort(),'npm receipt differs from archive');
   if(mode==='offline'){
    await verifyArchiveResources(join(pkgDir,'assets/local-embedding'),assets);
    const buildDir=join(stage,`offline-build-${name}`);
    mkdirSync(buildDir,{recursive:true});
    cmd('tar',['-xzf',archive,'-C',buildDir]);
    for(const modelFile of Object.keys(modelAssets)){
     copyFileSync(join(pkgDir,'assets/local-embedding',modelFile),join(buildDir,'package','assets','local-embedding',modelFile));
    }
    filename=`${name}-${receipt.version}-offline.tgz`;
    archive=join(stage,filename);
    cmd('tar',['-czf',archive,'-C',buildDir,'package']);
   }
   const entries=cmd('tar',['-tzf',archive]).trim().split(/\r?\n/u).filter(e=>!e.endsWith('/'));
   validateInventory(name,entries,{mode});
   const dest=join(stage,`verify-${name}`);mkdirSync(dest);cmd('tar',['-xzf',archive,'-C',dest]);
   const dir=join(dest,'package'),manifest=manifestAndImports(name,dir,entries,receipt);
   await verifyArchiveResources(join(dir,'assets/local-embedding'),mode==='offline'?assets:runtimeAssets);
   let localTokenizer=false;
   if(mode==='offline'){
    const embedding=pathToFileURL(join(dir,'src/local-embedding.mjs')).href;
    const cleanEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(?:SystemRoot|windir|TMP|TEMP|TMPDIR|PATH)$/iu.test(key)));
    cleanEnv.MEMORY_PORTAL_OFFLINE='1';
    cmd(process.execPath,['--input-type=module','-e',`import {localEmbedding} from ${JSON.stringify(embedding)};if(await localEmbedding.count('hello')!==4)process.exitCode=1;`],{cwd:stage,env:cleanEnv});
    localTokenizer=true;
   }
   if(name===server){verifyTeamDocs(dir);teamProbe=await verifyTeamCli(dir,stage,manifest);}
   else{
    verifyPackedBundle(dir);
    if(runNative)nativeProbe=verifyNativeHost(dir);
   }
   const bytes=readFileSync(archive);
   artifacts.push({filename,sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length,entries,localTokenizer});
  }
  const probe={
   path:teamProbe?.path,
   acceptedV3:teamProbe?.acceptedV3,
   ...(nativeProbe?{
    newTools:nativeProbe.newTools,
    submitted:nativeProbe.submitted,
    activeInPacked:nativeProbe.activeLoaded,
    reviewInPacked:nativeProbe.reviewLoaded,
   }:{}),
  };
  const pluginRow=artifacts.find(row=>row.filename.startsWith(`${plugin}-`));
  if(pluginRow)pluginRow.probe=probe;
  artifacts.probe=probe;
  mkdirSync(destination,{recursive:true});
  for(const {filename} of artifacts)copyFileSync(join(stage,filename),join(destination,filename));
  if(mode==='offline'){
   const sums=artifacts.map(({sha256,filename})=>`${sha256}  ${filename}`).join('\n')+'\n';
   writeFileSync(join(destination,'SHA256SUMS.txt'),sums);
  }
  return artifacts;
 }finally{rmSync(stage,{recursive:true,force:true});}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 const mode=process.argv.includes('--offline')?'offline':'npm';
 const requireNative=process.argv.includes('--require-native');
 const rows=await verifyPackages({mode,requireNative});
 for(const {filename,sha256,bytes,entries} of rows)console.log(`${sha256}  artifacts/${filename}  ${bytes} bytes  ${entries.length} files`);
}
