import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
const root=new URL('../',import.meta.url);
test('Host package exports its native entry and ships disabled bundle metadata without Mnemon dependencies',()=>{
 const pkg=JSON.parse(readFileSync(new URL('package.json',root),'utf8'));
 assert.equal(pkg.exports['.'],'./src/plugin.mjs');assert.equal(pkg.dsh.bundle.patch,'./cordis.patch.yml');
 for(const key of ['dependencies','peerDependencies','devDependencies'])assert(!Object.keys(pkg[key]??{}).some(name=>/mnemon/i.test(name)));
 assert.equal(pkg.exports['./icon'],'./assets/icon.svg');assert.equal(pkg.exports['./locale/*.json'],'./locale/*.json');
 assert(existsSync(new URL(pkg.dsh.bundle.patch,root)));for(const lang of ['en','zh-CN']){const locale=JSON.parse(readFileSync(new URL(`locale/${lang}.json`,root),'utf8'));assert.equal(locale.meta.title,'Memory Portal');assert(locale.meta.description);assert(!/Mnemon/.test(locale.meta.description));}
 const patch=readFileSync(new URL('cordis.patch.yml',root),'utf8');assert.match(patch,/enabled: false/);
 // The standard preset includes a disabled marketplace tool; only top-level entries must load.
 assert.doesNotMatch(patch,/^      disabled: true/m);
 const icon=readFileSync(new URL('assets/icon.svg',root),'utf8');assert.match(icon,/viewBox="0 0 36 36"/);assert(!/<(?:script|image|foreignObject|text)\b/.test(icon));
});
