import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
export function runInstalled(file,{loader=true,environment=process.env}={}){
 const executable=process.env.DSH_NODE_EXECUTABLE,anchor=process.env.DSH_INSTALL_DIR;
 assert(executable&&anchor,'Installed DSH_NODE_EXECUTABLE and DSH_INSTALL_DIR are required for native contract acceptance');
 const env={...environment,DSH_INSTALL_DIR:anchor,ELECTRON_RUN_AS_NODE:'1',NODE_OPTIONS:''};delete env.NODE_TEST_CONTEXT;
 const loaderArg=loader===true?['--import',new URL('./installed-loader.mjs',import.meta.url).href]:typeof loader==='string'?['--import',loader]:[];
 const result=spawnSync(executable,[...loaderArg,'--test','--test-isolation=none','--test-reporter=tap',fileURLToPath(file)],{encoding:'utf8',env,timeout:90000});
 assert.equal(result.status,0,result.stdout+'\n'+result.stderr);assert.match(result.stdout,/# tests [1-9]/);console.log(result.stdout.trim());
}
