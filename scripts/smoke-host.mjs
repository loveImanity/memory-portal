import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runInstalled} from '../packages/dsh-plugin/test/support/installed.mjs';

/** A service-level probe only; never boots a DSH profile or launches Web. */
export function verifyNativeHost(packageDir){
 const probeDir=mkdtempSync(join(tmpdir(),'portal-native-probe-'));
 const probeFile=join(probeDir,'probe.json');
 const environment=Object.fromEntries(Object.entries(process.env).filter(([name])=>/^(?:SystemRoot|windir|TMP|TEMP|TMPDIR|PATH)$/iu.test(name)));
 environment.PORTAL_NATIVE_PROBE_FILE=probeFile;
 if(packageDir!==undefined)environment.PORTAL_PACKED_PLUGIN_DIR=packageDir;
 const loader=new URL('../packages/dsh-plugin/test/support/synthetic-embedding-loader.mjs',import.meta.url).href;
 try{
  runInstalled(new URL('../packages/dsh-plugin/test/support/standalone-native.mjs',import.meta.url),{loader,environment});
  return JSON.parse(readFileSync(probeFile,'utf8'));
 }finally{
  rmSync(probeDir,{recursive:true,force:true});
 }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)verifyNativeHost();
