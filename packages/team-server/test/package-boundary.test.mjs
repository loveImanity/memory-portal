import {execSync} from 'node:child_process';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve, dirname} from 'node:path';
const root=fileURLToPath(new URL('..',import.meta.url));

test('standalone package exports only the server API with no external runtime dependency', async()=>{
  const filename=resolve(root,'package.json');
  assert.ok(existsSync(filename),'standalone server package.json must exist');
  const pkg=JSON.parse(readFileSync(filename,'utf8'));
  assert.equal(pkg.name,'memory-portal-team-server');
  assert.equal(pkg.version,'0.1.0');
  assert.equal(pkg.license,'MIT');
  assert.notEqual(pkg.private,true);
  assert.equal(pkg.publishConfig?.access,'public');
  assert.equal(pkg.type,'module');
  assert.equal(pkg.engines.node,'>=24');
  assert.deepEqual(pkg.exports,{'.':'./src/server.mjs'});
  assert.deepEqual(pkg.bin,{'memory-portal-team-server':'bin/team-server.mjs'});
  assert.deepEqual(pkg.dependencies??{},{});
  assert.deepEqual(pkg.devDependencies??{},{});
  assert.deepEqual(Object.keys(await import('memory-portal-team-server')),['createTeamServer']);
});

test('all runtime imports resolve inside this package or to Node builtins',()=>{
  const visit=dir=>readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?visit(resolve(dir,entry.name)):[resolve(dir,entry.name)]);
  for(const filename of ['src','bin'].flatMap(dir=>visit(resolve(root,dir))).filter(name=>name.endsWith('.mjs'))){
    const source=readFileSync(filename,'utf8');
    for(const match of source.matchAll(/(?:from\s*|import\s*\()(['"])([^'"]+)\1/g)){
      const spec=match[2];
      if(spec.startsWith('node:'))continue;
      assert.ok(spec.startsWith('.'),'external runtime dependency: '+spec);
      const target=resolve(dirname(filename),spec);
      assert.ok(target.startsWith(root),'sibling runtime import: '+spec);
      assert.ok(existsSync(target),'missing runtime module: '+target);
    }
  }
});

test('npm pack includes exactly the three browser assets',()=>{
  const npm=process.platform==='win32'?'npm.cmd':'npm';
  const manifest=JSON.parse(execSync(`${npm} pack --dry-run --json --ignore-scripts`,{cwd:root,encoding:'utf8'}));
  const entry=Array.isArray(manifest)?manifest[0]:manifest['memory-portal-team-server'];
  const paths=entry.files.map(file=>file.path);
  const assets=paths.filter(path=>path.startsWith('src/admin-ui/'));
  assert.deepEqual(assets.sort(),['src/admin-ui/app.mjs','src/admin-ui/index.html','src/admin-ui/styles.css']);
  for(const required of ['LICENSE','THIRD_PARTY_NOTICES.md','LICENSE-APACHE-2.0.txt','ONNXRUNTIME-THIRD-PARTY-NOTICES.txt'])assert.ok(paths.includes(required),`${required} missing`);
  assert.ok(!paths.some(path=>path.endsWith('model_quantized.onnx')||path.endsWith('tokenizer.json')||path.endsWith('tokenizer_config.json')),'npm pack must exclude large GTE model data files');
});
