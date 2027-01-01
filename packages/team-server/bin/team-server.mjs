#!/usr/bin/env node
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {homedir} from 'node:os';
import {createTeamServer} from '../src/server.mjs';
import {check,exact} from '../src/domain.mjs';
import {prepareModelAssets} from '../src/local-embedding.mjs';

if(process.argv[2]==='--prepare-embedding'){
 const result=await prepareModelAssets({cacheDir:process.argv[3]?resolve(process.argv[3]):undefined});
 console.log(JSON.stringify({status:'ready',dir:result.dir,files:result.files}));
 process.exit(0);
}
const preview=process.argv[2]==='--preview';
const config=preview?{
 host:'127.0.0.1',port:Number(process.argv[4]??43127),allowRegistration:false,allowAnonymous:true,
 dataDir:process.argv[3]??resolve(homedir(),'.memory-portal-team-preview-v4')
}:JSON.parse(readFileSync(resolve(process.argv[2]??'team-server.json'),'utf8'));
if(config.allowAnonymous===true){
 check(config.behindTlsProxy!==true,'anonymous_loopback_required');
 console.error('Local preview: any local process can read/write all Agent projects. Do not expose this port.');
}
exact(config,['dataDir','host','port','behindTlsProxy','allowRegistration','allowAnonymous','tokenEnvs','admin']);
const host=config.host??'127.0.0.1';
check(['127.0.0.1','::1'].includes(host)||config.behindTlsProxy===true,'tls_proxy_required');
const names=config.tokenEnvs??[];
const validEnv=name=>typeof name==='string'&&/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(name);
check(Array.isArray(names)&&names.every(validEnv),'invalid_tokens');
let admin;
if(config.admin!==undefined){
 exact(config.admin,['origin','credentials']);
 check(Array.isArray(config.admin.credentials),'admin_credentials_required');
 const envKey=name=>process.platform==='win32'?name.toUpperCase():name;
 const agentEnvs=new Set(names.map(envKey));
 admin={origin:config.admin.origin,credentials:config.admin.credentials.map(entry=>{
  exact(entry,['tokenEnv','principalId','memberships']);
  const {tokenEnv,...identity}=entry;
  check(validEnv(tokenEnv),'invalid_token_env');
  check(!agentEnvs.has(envKey(tokenEnv)),'shared_token_env');
  return {...identity,token:process.env[tokenEnv]};
 })};
}
const app=createTeamServer({dataDir:resolve(config.dataDir),tokens:names.map(name=>process.env[name]),allowRegistration:config.allowRegistration,allowAnonymous:config.allowAnonymous,admin});
let address;
try{address=await app.listen({host,port:config.port??43127});}catch(error){await app.close();throw error;}
console.log(JSON.stringify({status:'listening',host:address.address,port:address.port,protocol:'http',path:'/v4'}));
process.once('SIGINT',()=>app.close());process.once('SIGTERM',()=>app.close());
