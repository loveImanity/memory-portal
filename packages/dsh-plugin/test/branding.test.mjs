import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const read=path=>readFileSync(new URL(`../${path}`,import.meta.url),'utf8');
const pkg=JSON.parse(read('package.json'));

test('native Client and bundle branding declare their shipped assets without Mnemon dependencies',()=>{
 assert.equal(pkg.name,'memory-portal');
 assert.equal(pkg.version,'0.1.0');
 assert.equal(pkg.license,'MIT');
 assert.notEqual(pkg.private,true);
 assert.equal(pkg.publishConfig?.access,'public');
 assert.equal(pkg.dsh.client?.platform,'web');
 assert.equal(pkg.dsh.client.immediately,true);
 assert.deepEqual(pkg.dsh.client.external??[],[]);
 assert.equal(pkg.exports['./client'],'./client/bundle.js');
 for(const kind of ['dependencies','peerDependencies','devDependencies','optionalDependencies'])assert.ok(Object.keys(pkg[kind]??{}).every(name=>!name.includes('mnemon')));
 assert.match(read('cordis.patch.yml'),/id: memory-portal\s+name: memory-portal/);
 for(const language of ['en','zh-CN'])assert.match(JSON.parse(read(`locale/${language}.json`)).meta.title,/Memory Portal/);
 assert.ok(existsSync(new URL(`../${pkg.exports['./icon']}`,import.meta.url)));
});

test('offline npm pack contains only shippable Client/Host assets and no fixtures',()=>{
 const npm=process.env.npm_execpath;
 assert.ok(npm,'run with npm test or set npm_execpath to npm-cli.js');
 const result=JSON.parse(execFileSync(process.execPath,[npm,'pack','--dry-run','--json','--ignore-scripts','--offline'],{cwd:fileURLToPath(new URL('../',import.meta.url)),encoding:'utf8'}));
 const packed=Array.isArray(result)?result[0]:result['memory-portal'];
 assert.equal(packed?.name,'memory-portal');
 const paths=packed.files.map(x=>x.path);
 for(const name of ['client/bundle.js','src/plugin.mjs','assets/icon.svg','locale/en.json','locale/zh-CN.json','cordis.patch.yml','LICENSE','THIRD_PARTY_NOTICES.md'])assert.ok(paths.includes(name),`${name} missing`);
 assert.deepEqual(paths.filter(name=>name.startsWith('client/')),['client/bundle.js']);
 assert.ok(!paths.some(name=>/(?:^|\/)(?:test|scripts|node_modules|fixtures)(?:\/|$)|\.(?:sqlite|tgz)$/u.test(name)));
 assert.ok(!paths.some(name=>name.endsWith('model_quantized.onnx')||name.endsWith('tokenizer.json')||name.endsWith('tokenizer_config.json')),'npm pack must exclude large GTE model data files');
});
