import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {createConfigurationHandler} from '../src/configuration.mjs';

const workspace={id:'storage',path:resolve('synthetic-workspace'),title:'Example'};
const owner={principal:{kind:'owner'}};
function fixture(){
 let rows=[workspace];
 const entry={options:{config:{}}};
 const run=createConfigurationHandler({entry,workspaceRegistry:{list:()=>rows},environment:{DSH_HOME:resolve('synthetic-home')},
   configEditor:{async edit(_entry,change){entry.options.config=change(entry.options.config);}}});
 const call=(endpoint,payload={})=>run(endpoint,payload,undefined,owner);
 return {call,entry,setRows:value=>{rows=value;}};
}

test('owner saves a Chinese project name by DSH storage identity and reads it back',async()=>{
 const {call}=fixture();
 const boot=await call('bootstrap');
  assert.equal(boot.value.workspaces[0].storageId,'storage');
 const saved=await call('save',{revision:boot.value.revision,config:{workspaces:{storage:{projectId:' 研发平台 ',autoDistill:false}}}});
 assert.equal(saved.ok,true,JSON.stringify(saved));
 assert.deepEqual((await call('bootstrap')).value.config.workspaces,{storage:{projectId:'研发平台',autoDistill:false}});
});

test('project IDs yield stable namespaces without accepting path-like or reserved names',async()=>{
 const {wireProjectId,workspaceSettings}=await import('../src/workspace-config.mjs');
 assert.equal(wireProjectId('widget'),'widget');
 assert.match(wireProjectId('研发平台'),/^\.mbu1-[a-f0-9]{64}$/u);
 assert.equal(wireProjectId(' 研发平台 '),wireProjectId('研发平台'));
 assert.equal(wireProjectId('研发e\u0301'),wireProjectId('研发é'));
 assert.notEqual(wireProjectId('研发平台'),wireProjectId('研发工具'));
 for(const invalid of ['../api','a\t','a\u200b','研发'.repeat(65),'.mbu1-reserved'])assert.throws(()=>wireProjectId(invalid));
 assert.deepEqual(workspaceSettings({},'storage'),{autoDistill:true,contributeRemote:true});
});

test('a conflicting DSH storage identity is not published to the settings client',async()=>{
 const {call,setRows}=fixture();
  setRows([workspace,{...workspace,title:'duplicate'}]);
 assert.deepEqual((await call('bootstrap')).value.workspaces,[]);
});

test('missing workspaces cannot be newly configured or changed but their saved settings survive',async()=>{
 const {call,setRows}=fixture();
 let boot=(await call('bootstrap')).value;
 const workspaces={storage:{projectId:'研发平台'}};
 assert.equal((await call('save',{revision:boot.revision,config:{workspaces}})).ok,true);
 setRows([]);
 boot=(await call('bootstrap')).value;
 assert.deepEqual(boot.workspaces,[]);
 assert.equal((await call('save',{revision:boot.revision,config:{historyEnabled:false}})).ok,true);
 boot=(await call('bootstrap')).value;
 assert.deepEqual(boot.config.workspaces,workspaces);
 assert.equal((await call('save',{revision:boot.revision,config:{workspaces:{storage:{projectId:'different'}}}})).error.code,'invalid_configuration');
});

test('same name and directory allow independent native settings',async()=>{
 const {call,setRows}=fixture();setRows([workspace,{...workspace,id:'other'}]);
 const {value}=await call('bootstrap');assert.deepEqual(value.workspaces.map(x=>x.storageId),['storage','other']);
 const workspaces={storage:{autoDistill:false},other:{autoDistill:true}};
 assert.equal((await call('save',{revision:value.revision,config:{workspaces}})).ok,true);
 assert.deepEqual((await call('bootstrap')).value.config.workspaces,workspaces);
});
