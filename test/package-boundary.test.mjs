import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const verifier=new URL('../scripts/verify-package.mjs',import.meta.url);
const pluginPkg=JSON.parse(readFileSync(new URL('../packages/dsh-plugin/package.json',import.meta.url),'utf8'));
const serverPkg=JSON.parse(readFileSync(new URL('../packages/team-server/package.json',import.meta.url),'utf8'));
const hasNativeDsh=Boolean(process.env.DSH_INSTALL_DIR&&process.env.DSH_NODE_EXECUTABLE);
const hasLocalModels=existsSync(new URL('../packages/dsh-plugin/assets/local-embedding/model_quantized.onnx',import.meta.url))
 &&existsSync(new URL('../packages/team-server/assets/local-embedding/model_quantized.onnx',import.meta.url));

const staleProvenance=[
 '# Server source provenance',
 '',
 'The new private package is `memory-portal-team-server@0.1.0-alpha.1`.',
 'Server business behavior, HTTP `/v3`, `membridge-team/v3` are retained.',
 'All 11 baseline server test suites and their helper are included in the source tree.',
 'This is private MemBridge-derived code. No blanket MIT or other new license grant is asserted; redistribution requires the owner\'s authorization.',
].join('\n');

function extract(archive,destination){
 mkdirSync(destination,{recursive:true});
 const result=spawnSync('tar',['-xzf',archive,'-C',destination],{encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
 return join(destination,'package');
}

test('npm packaging produces lightweight MIT tarballs without model weights and verifies CLI/bundle/docs',{timeout:300000},async t=>{
 const dest=mkdtempSync(join(tmpdir(),'portal-npm-boundary-'));
 const copies=mkdtempSync(join(tmpdir(),'portal-npm-copy-'));
 t.after(()=>rmSync(dest,{recursive:true,force:true}));
 t.after(()=>rmSync(copies,{recursive:true,force:true}));
 const {verifyPackages,verifyPackedBundle,verifyTeamCli,verifyTeamDocs}=await import(verifier);

 const result=await verifyPackages({destination:dest,mode:'npm',requireNative:hasNativeDsh});
 const expectedFiles=[`memory-portal-${pluginPkg.version}.tgz`,`memory-portal-team-server-${serverPkg.version}.tgz`];
 assert.deepEqual(result.map(({filename})=>filename),expectedFiles);
 assert.deepEqual(readdirSync(dest).filter(f=>f.endsWith('.tgz')).sort(),[...expectedFiles].sort());
 for(const artifact of result){
  assert(artifact.bytes>0);
  assert(artifact.bytes<15*1024*1024,`npm tarball ${artifact.filename} should be lightweight (<15 MB), got ${artifact.bytes} bytes`);
  assert.match(artifact.sha256,/^[a-f0-9]{64}$/);
  assert(artifact.entries.includes('package/package.json'));
  assert(artifact.entries.includes('package/LICENSE'));
  assert(artifact.entries.includes('package/assets/local-embedding/ort-wasm-simd-threaded.wasm'));
  assert(!artifact.entries.includes('package/assets/local-embedding/model_quantized.onnx'));
  assert(!artifact.entries.includes('package/assets/local-embedding/tokenizer.json'));
  assert(!artifact.entries.includes('package/assets/local-embedding/tokenizer_config.json'));
 }
 assert(result[0].entries.includes('package/client/bundle.js'));
 assert(result[1].entries.includes('package/src/admin-ui/index.html'));

 const probe=result.probe;
 assert.ok(probe,'npm verification must return observations from the unpacked artifacts');
 assert.equal(probe.path,'/v4');
 assert.equal(probe.acceptedV3,false);
 if(hasNativeDsh){
  assert.deepEqual([...probe.newTools].sort(),['memory_portal_feedback','memory_portal_write']);
  assert.equal(probe.submitted,1);
  assert.equal(probe.activeInPacked,true);
  assert.equal(probe.reviewInPacked,true);
 }

 const pluginArchive=result[0].filename;
 const serverArchive=result[1].filename;
 const pluginDir=extract(join(dest,pluginArchive),join(copies,'plugin'));
 const bundlePath=join(pluginDir,'client','bundle.js');
 const freshBundle=readFileSync(bundlePath,'utf8');
 const staleBundle=freshBundle.replaceAll('/v4','/v3');
 assert.notEqual(staleBundle,freshBundle,'the packed client must contain v4 route literals');
 writeFileSync(bundlePath,staleBundle);
 assert.throws(()=>verifyPackedBundle(pluginDir),/Stale Client bundle/);
 writeFileSync(bundlePath,freshBundle);
 assert.doesNotThrow(()=>verifyPackedBundle(pluginDir));

 const serverDir=extract(join(dest,serverArchive),join(copies,'server'));
 assert.doesNotThrow(()=>verifyTeamDocs(serverDir));
 const readmePath=join(serverDir,'README.md'),readme=readFileSync(readmePath,'utf8');
 writeFileSync(readmePath,readme.replaceAll('/v4','/v3'));
 assert.throws(()=>verifyTeamDocs(serverDir),/README\.md.*(?:stale \/v3|current \/v4)/);
 writeFileSync(readmePath,`${readme}\nThis is a private source snapshot, not an npm publication.\n`);
 assert.throws(()=>verifyTeamDocs(serverDir),/README\.md.*private/i);
 writeFileSync(readmePath,readme);

 const deployPath=join(serverDir,'docs','deploy.md'),deploy=readFileSync(deployPath,'utf8');
 rmSync(deployPath);
 assert.throws(()=>verifyTeamDocs(serverDir),/missing packaged instruction: docs\/deploy\.md/);
 writeFileSync(deployPath,deploy);

 const provenancePath=join(serverDir,'docs','source-provenance.md'),provenance=readFileSync(provenancePath,'utf8');
 writeFileSync(provenancePath,staleProvenance);
 assert.throws(()=>verifyTeamDocs(serverDir),/source-provenance\.md/);
 writeFileSync(provenancePath,provenance.replace('MIT','UNLICENSED'));
 assert.throws(()=>verifyTeamDocs(serverDir),/source-provenance\.md.*MIT/);
 writeFileSync(provenancePath,provenance);

 const examplePath=join(serverDir,'examples','team-server.example.json');
 const example=readFileSync(examplePath,'utf8');
 assert.equal(JSON.parse(example).dataDir,'/var/lib/memory-portal-team');
 assert.equal(JSON.parse(example).allowRegistration,false);
 writeFileSync(examplePath,example.replace('/var/lib/memory-portal-team','/var/lib/membridge-team'));
 assert.throws(()=>verifyTeamDocs(serverDir),/team-server\.example\.json/);
 writeFileSync(examplePath,example);
 assert.doesNotThrow(()=>verifyTeamDocs(serverDir));

 const serverPath=join(serverDir,'src','server.mjs');
 const freshServer=readFileSync(serverPath,'utf8');
 const legacyGuard="      if (/^\\/v3(?:\\/|\\?|$)/.test(req.url ?? '')) {\n        throw new MemoryError('unsupported_protocol');\n      }";
 assert.ok(freshServer.includes(legacyGuard),'could not locate the packed v3 rejection guard');
 const legacyRoute="      if (/^\\/v3(?:\\/|\\?|$)/.test(req.url ?? '')) {\n        req.url = req.url.replace(/^\\/v3/, '/v4');\n      }";
 writeFileSync(serverPath,freshServer.replace(legacyGuard,legacyRoute));
 const manifest=JSON.parse(readFileSync(join(serverDir,'package.json'),'utf8'));
 await assert.rejects(
  verifyTeamCli(serverDir,join(copies,'legacy-team'),manifest),
  /expected \/v3 rejected, got 200/,
  'an archive copy that accepts the old /v3 route must not pass the unpacked CLI probe',
 );
});

test('offline release packaging bundles all 7 verified assets and writes SHA256SUMS.txt',{timeout:600000,skip:!hasLocalModels},async t=>{
 const dest=mkdtempSync(join(tmpdir(),'portal-offline-boundary-'));
 t.after(()=>rmSync(dest,{recursive:true,force:true}));
 const {verifyPackages}=await import(verifier);
 const result=await verifyPackages({destination:dest,mode:'offline',requireNative:hasNativeDsh});
 const expectedFiles=[`memory-portal-${pluginPkg.version}-offline.tgz`,`memory-portal-team-server-${serverPkg.version}-offline.tgz`];
 assert.deepEqual(result.map(({filename})=>filename),expectedFiles);
 for(const artifact of result){
  assert(artifact.entries.includes('package/LICENSE'));
  assert(artifact.entries.includes('package/assets/local-embedding/model_quantized.onnx'));
  assert(artifact.entries.includes('package/assets/local-embedding/tokenizer.json'));
  assert(artifact.entries.includes('package/assets/local-embedding/tokenizer_config.json'));
  assert.equal(artifact.localTokenizer,true);
 }
 const sums=readFileSync(join(dest,'SHA256SUMS.txt'),'utf8');
 for(const artifact of result)assert.ok(sums.includes(`${artifact.sha256}  ${artifact.filename}`),'SHA256SUMS.txt missing entry');
});

test('archive boundary refuses tests, fixtures, credentials, databases and another runtime',async()=>{
 const {validateInventory}=await import(verifier);
 for(const path of ['package/src/test/probe.mjs','package/src/example.test.mjs','package/src/fixture-demo.mjs','package/src/server.mjs','package/src/fixtures/sample.json','package/src/synthetic.sqlite','package/src/access.key','package/src/.credentials.yaml','package/node_modules/dsh-mnemon/index.js','package/../outside.mjs','package/bin/old-cli.mjs']){
  assert.throws(()=>validateInventory('memory-portal',['package/package.json',path]),/unexpected package entry/,path);
 }
});

test('DSH 0.4 RC2 floor for host and tools',()=>{
 assert.equal(pluginPkg.engines.dsh,'>=0.4.0-rc.2 <0.5.0-0');
 assert.equal(pluginPkg.peerDependencies['@deepseek-ai/dsh-tools'],pluginPkg.engines.dsh);
 assert.equal(pluginPkg.peerDependencies['@deepseek-ai/schemastery'],'~3.21.0');
});
