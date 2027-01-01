import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTeamServer} from './support/synthetic-server.mjs';

const assets=[['/admin/','text/html'],['/admin/app.mjs','text/javascript'],['/admin/styles.css','text/css']];

async function serve(t,options={}) {
  const dataDir=mkdtempSync(join(tmpdir(),'team-admin-ui-'));
  const app=createTeamServer({dataDir,...options});
  t.after(async()=>{try{await app.close();}finally{rmSync(dataDir,{recursive:true,force:true});}});
  const {port}=await app.listen();
  return (path,method='GET')=>fetch(`http://127.0.0.1:${port}${path}`,{method});
}

test('opt-in management serves the shell and only allowlisted GET assets',async t=>{
  const request=await serve(t,{admin:{origin:'http://127.0.0.1:9876',credentials:[]}});
  for(const [path,type] of assets) {
    const response=await request(path);
    assert.equal(response.status,200,path);
    assert.equal(response.headers.get('content-type'),`${type}; charset=utf-8`);
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.equal(response.headers.get('x-content-type-options'),'nosniff');
    assert.equal(response.headers.get('referrer-policy'),'no-referrer');
    const directives=response.headers.get('content-security-policy').split(';').map(value=>value.trim());
    assert.deepEqual(new Set(directives),new Set([
      "default-src 'none'","script-src 'self'","style-src 'self'","connect-src 'self'",
      "base-uri 'none'","frame-ancestors 'none'","form-action 'none'",
    ]));
    const body=await response.text();
    assert.ok(body.length>0);
    if(type==='text/html') {
      assert.match(body,/<link rel="stylesheet" href="\/admin\/styles\.css">/);
      assert.match(body,/<script type="module" src="\/admin\/app\.mjs"><\/script>/);
      assert.match(body,/<main\b[^>]*>[\s\S]*<section aria-label="记忆列表">[\s\S]*<\/section>\s*<section[^>]*aria-label="记忆详情"/);
    }
    for(const method of ['HEAD','POST'])assert.equal((await request(path,method)).status,404,`${method} ${path}`);
  }
  for(const path of ['/admin','/admin/index.html','/admin/app.mjs?extra','/admin/%61pp.mjs','/admin/server.mjs']) {
    assert.equal((await request(path)).status,404,path);
  }
});

test('management assets are absent by default',async t=>{
  const request=await serve(t);
  for(const [path] of assets)assert.equal((await request(path)).status,404,path);
});
