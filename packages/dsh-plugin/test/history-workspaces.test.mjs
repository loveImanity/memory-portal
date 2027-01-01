import assert from 'node:assert/strict';
import {resolve, sep} from 'node:path';
import test from 'node:test';
import {createHistoryReader} from '../src/history.mjs';

const a = resolve('synthetic-a');
const b = resolve('synthetic-b');
const c = resolve('synthetic-c');
const keyA='native-a',keyB='native-b',keyC='native-c';
const createdAt = 1_790_000_000_000;
const events = [
  {type:'turn/start', data:{turn:1}},
  {type:'user/message', surfaceOp:'append', data:{id:'message', role:'user', source:{kind:'user'}, content:[{type:'text', text:'Synthetic user evidence'}]}},
  {type:'turn/end', data:{turn:1, reason:{kind:'completed'}}},
].map((event, seq) => ({...event, seq, time:createdAt + seq}));
const snapshot = (id, cwd, header = {}) => ({formatStatus:'current', revision:'opaque',
  header:{id, cwd, version:4, createdAt, isSeeded:false, ...header}});
const rejects = (promise, code) => assert.rejects(promise, {name:'MemoryError', code});

function fixture({records = [snapshot('a', a), snapshot('b', b)], configured = true} = {}) {
  const registry = [{id:keyA, path:a, sessionIds:['a']},{id:keyB,path:a,sessionIds:['b','b-2','gone','moved','retained']}];
  const config = configured ? {[keyA]:{nativeWorkspaceId:'native-a'}} : undefined;
  const state = {owner:true, archived:[]};
  const calls = [];
  const entries = new Map(records.map(item => [item.header.id, item]));
  const sessionPersistence = {
    async list(options) {
      calls.push(['list']);
      await state.onList?.(options);
      return structuredClone(state.list ?? records);
    },
    async stat(id, options) {
      calls.push(['stat', id]);
      await state.onStat?.(id, options);
      if (entries.has(id)) return structuredClone(entries.get(id));
    },
    async open(id, access, options) {
      calls.push(['open', id, access]);
      assert.equal(access, 'read');
      await state.onOpen?.(id, options);
      return {id, access, header:structuredClone(state.openHeader ?? entries.get(id).header), inheritedEventCount:state.inheritedEventCount ?? 0,
        async read(offset, length) {
          calls.push(['read', id]);
          await state.onRead?.(id, offset);
          const log = state.events ?? events;
          return {eventState:'detached', events:structuredClone(log.slice(offset, offset + length))};
        },
        async close() { calls.push(['close', id]); await state.onClose?.(id); },
      };
    },
  };
  const dependencies = {workspaceRegistry:{list:() => registry, get archivedSessionIds() { return [...state.archived]; }}, sessionPersistence,
    workspaces:config};
  const reader = createHistoryReader(dependencies);
  return {reader, owner:() => reader.forLocalOwner(() => state.owner), state, entries, registry, config, calls, dependencies};
}

test('Portal mode uses DSH registration order, keeps empty workspaces and rejects an old cwd even by key',async()=>{
 const f=fixture({configured:false});f.registry.pop();f.registry[0].title='Active';f.registry.unshift({id:'native-c',title:'Empty',sessionIds:[]});
 const reader=createHistoryReader({...f.dependencies,registeredOnly:true}).forLocalOwner(()=>true);
 assert.deepEqual((await reader.listWorkspaces()).workspaces,[{key:keyC,title:'Empty',empty:true},{key:keyA,title:'Active',empty:false}]);
 await rejects(reader.resolveWorkspace(keyB),'history_workspace_unavailable');await rejects(reader.preview(keyB,'b'),'history_workspace_unavailable');
 assert.deepEqual(await reader.sessionIds(keyA),['a']);f.registry.pop();await rejects(reader.resolveWorkspace(keyA),'history_workspace_unavailable');
 assert.equal(f.calls.some(([op])=>op==='open'),false);
});
test('local owner discovers two registered workspaces without opening logs', async () => {
  const alias = b + sep + '.';
  const {owner, reader, calls} = fixture({records:[snapshot('a', a), snapshot('b', alias), snapshot('b-2', b)]});
  const history = owner();
  const {workspaces} = await history.listWorkspaces();
  assert.deepEqual(new Map(workspaces.map(item => [item.key, item])), new Map([
    [keyA, {key:keyA}], [keyB, {key:keyB}],
  ]));
  assert.equal(workspaces.length, 2);
  assert.deepEqual(await history.resolveWorkspace(keyB), {key:keyB});
  assert.deepEqual(await history.sessionIds(keyB), ['b', 'b-2']);
  assert.deepEqual(await history.list(keyB), {sessions:[{sessionId:'b', createdAt}, {sessionId:'b-2', createdAt}], nextCursor:null});
  assert.equal(calls.some(([method]) => method === 'open'), false);
  await history.assertMembership(keyB, 'b');
  const review = await history.readTurn(keyB, 'b', {turn:1, throughSeq:2});
  assert.deepEqual(review.entries, [{seq:1, time:createdAt + 1, text:'Synthetic user evidence'}]);
  assert.deepEqual((await history.preview(keyB, 'b')).turns, [review]);
  assert.deepEqual((await history.inspect(keyB, 'b')).eligible, [{turn:1, startSeq:0, throughSeq:2}]);
  await rejects(reader.preview(keyB, 'b'), 'history_workspace_unavailable');
});

test('coverage reuses unchanged summaries across owner readers and rescans only the changed log', async () => {
   const {owner, entries, calls, state} = fixture({records:[snapshot('b', b), snapshot('b-2', b)]});
   const cold = await owner().coverageScan(keyB);
   assert.deepEqual(cold.sessionIds, ['b', 'b-2']);
   assert.deepEqual((await cold.inspect('b')).eligible, [{turn:1, startSeq:0, throughSeq:2}]);
   await cold.inspect('b-2');
   assert.equal(calls.filter(([op]) => op === 'list').length, 1);
   calls.length = 0;
   entries.get('b-2').revision = 'changed';
   state.events = [...events, {type:'session/title', data:{title:'Updated title'}, seq:3, time:createdAt+3}];
   const warm = await owner().coverageScan(keyB);
   assert.equal((await warm.inspect('b')).title, null);
   assert.equal((await warm.inspect('b-2')).title, 'Updated title');
   assert.deepEqual(calls.filter(([op]) => op === 'open'), [['open','b-2','read']]);
   assert.equal(calls.filter(([op]) => op === 'list').length, 1);
 });

test('warm history coverage cannot serve an archived session or a revoked owner', async () => {
   const {owner, calls, state} = fixture({records:[snapshot('b', b), snapshot('b-2', b)]});
   const scan = await owner().coverageScan(keyB);
   await scan.inspect('b');
   state.archived.push('b');
   calls.length = 0;
   await rejects(scan.inspect('b'), 'history_session_unavailable');
   state.archived.length = 0;
   state.owner = false;
   await rejects(scan.inspect('b'), 'history_owner_required');
   assert.deepEqual(calls, []);
 });

test('a browser-supplied path, unknown key or cross-cwd id cannot acquire a grant', async () => {
  const {owner, calls} = fixture();
  const history = owner();
  await rejects(history.resolveWorkspace(b), 'history_workspace_unavailable');
  await rejects(history.resolveWorkspace(keyC), 'history_workspace_unavailable');
  await rejects(history.assertMembership(keyB, 'a'), 'history_session_unavailable');
  await rejects(history.preview(keyA, 'b'), 'history_session_unavailable');
  assert.equal(calls.some(([method]) => method === 'stat' || method === 'open'), false);
});

test('owner discovery cannot recover unregistered sessions by cwd',async()=>{
  const {owner, registry} = fixture({configured:false});
  registry.length = 0;
  for(const id of [keyA,keyB])await rejects(owner().resolveWorkspace(id),'history_workspace_unavailable');
});

test('registered cwd refuses unlisted sessions and same directory cannot bypass a conflicting registry claim', async () => {
  const {owner, registry, calls} = fixture({records:[snapshot('a', a), snapshot('unlisted-a', a), snapshot('b', b), snapshot('c', c)]});
  const history = owner();
  await rejects(history.preview(keyA, 'unlisted-a'), 'history_session_unavailable');
  registry[0].sessionIds.push('b');
  await rejects(history.resolveWorkspace(keyB), 'history_workspace_unavailable');
  registry.push({id:keyA,sessionIds:[]});
  await rejects(history.resolveWorkspace(keyA), 'history_workspace_unavailable');
  registry.pop();
  registry.push({id:'native-c', path:c, sessionIds:['a','c']});
  await rejects(history.preview(keyA, 'a'), 'history_workspace_unavailable');
  assert.equal(calls.some(([method]) => method === 'open'), false);
});

test('configured identity changes cannot fall back to unregistered history access', async () => {
  const {owner, registry, config} = fixture();
  const history = owner();
  config.alias = {nativeWorkspaceId:'native-a'};
  await rejects(history.resolveWorkspace(keyA), 'history_workspace_unavailable');
  delete config.alias;
  registry.length = 0;
  await rejects(history.resolveWorkspace(keyA), 'history_workspace_unavailable');
});

test('discovery excludes duplicate IDs and metadata that is not local, current, root history', async () => {
  const records = [snapshot('b', b), snapshot('duplicate', b), snapshot('duplicate', c),
    snapshot('imported', c, {imported:true}), snapshot('fork', c, {isSeeded:true}),
    snapshot('child', c, {parentSession:'b', origin:'subagent', delegationDepth:1}),
    snapshot('background', c, {origin:'subagent'}), snapshot('relative', 'relative'),
    snapshot('missing-cwd', undefined), snapshot('old', c, {version:3})];
  const {owner, calls} = fixture({records});
  const history = owner();
  assert.deepEqual(await history.listWorkspaces(), {workspaces:[{key:keyB}]});
  assert.deepEqual(await history.sessionIds(keyB), ['b']);
  await rejects(history.preview(keyB, 'duplicate'), 'history_session_unavailable');
  assert.equal(calls.some(([method]) => method === 'open' || method === 'stat'), false);
});

test('discovery refuses an unresolvable registry rather than treating its paths as unregistered', async () => {
  const {dependencies, registry} = fixture();
  registry[0].sessionIds = null;
  const history = createHistoryReader(dependencies).forLocalOwner(() => true);
  await rejects(history.listWorkspaces(), 'history_workspace_unavailable');
});

test('discovery rechecks native membership after awaiting the metadata catalog', async () => {
  const {dependencies, registry} = fixture();
  let armed = false;
  const list=dependencies.workspaceRegistry.list;
  dependencies.workspaceRegistry.list=()=>{
    if(armed){armed=false;queueMicrotask(()=>{registry[0].sessionIds=[];});}
    return list();
  };
  const history=createHistoryReader(dependencies).forLocalOwner(()=>true);
  armed = true;
  assert.deepEqual(await history.listWorkspaces(), {workspaces:[{key:keyB}]});
  registry[0].sessionIds = ['a'];
  armed = true;
  await rejects(history.resolveWorkspace(keyA), 'history_workspace_unavailable');
});

test('an oversized directory catalog refuses the whole response without opening any log', async () => {
  const records = Array.from({length:65537}, (_, i) => snapshot(`entry-${i}`, b));
  const {owner, calls} = fixture({records});
  await rejects(owner().listWorkspaces(), 'history_catalog_too_large');
  assert.equal(calls.some(([method]) => method === 'open'), false);
});

test('stat rechecks deleted or misrouted list entries and never opens them', async () => {
  const {owner, entries, calls} = fixture({records:[snapshot('a', a), snapshot('gone', b), snapshot('moved', b), snapshot('b', b)]});
  entries.delete('gone');
  entries.set('moved', snapshot('moved', c,{createdAt:createdAt+1}));
  const history = owner();
  await rejects(history.assertMembership(keyB, 'gone'), 'history_session_unavailable');
  await rejects(history.preview(keyB, 'moved'), 'history_session_ineligible');
  const first = await history.list(keyB);
  assert.deepEqual(first.sessions, [{sessionId:'b', createdAt}]);
  assert.equal(calls.some(([method]) => method === 'open'), false);
});

test('open rechecks trusted metadata and the registry even if the selected cwd did not change', async () => {
  const {owner, state, registry, calls} = fixture();
  const history = owner();
  state.openHeader = snapshot('b', c).header;
  await rejects(history.preview(keyB,'b'),'history_session_changed');
  delete state.openHeader;
  state.onOpen = () => { registry.push({id:'newly-registered-b', path:b, sessionIds:['b']}); };
  await rejects(history.preview(keyB, 'b'), 'history_session_unavailable');
  assert.deepEqual(calls.filter(([method]) => method === 'open' || method === 'close' || method === 'read'), [
    ['open','b','read'], ['close','b'], ['open','b','read'], ['close','b'],
  ]);
});

test('membership ignores changed cwd and refuses same-cwd non-members', async () => {
  const {dependencies} = fixture({records:[snapshot('a', c), snapshot('b', b)]});
  const history=createHistoryReader(dependencies).forLocalOwner(()=>true);
  await rejects(history.preview(keyA,'b'),'history_session_unavailable');
  assert.deepEqual(await history.resolveWorkspace(keyA), {key:keyA});
  await history.assertMembership(keyA, 'a');
  await rejects(history.resolveWorkspace(keyC), 'history_workspace_unavailable');
});

test('replaced metadata and disappearance during the scan cannot authorize older evidence', async () => {
  const {owner, entries, calls, state} = fixture();
  const history = owner();
  entries.set('b', snapshot('b', b, {createdAt:createdAt + 1}));
  await rejects(history.preview(keyB, 'b'), 'history_session_ineligible');
  assert.equal(calls.some(([method]) => method === 'open'), false);
  entries.set('b', snapshot('b', b));
  state.onClose = id => entries.delete(id);
  await rejects(history.preview(keyB, 'b'), 'history_session_unavailable');
});

test('owner access cannot disclose log imports, inherited history or an incomplete turn', async () => {
  const {owner, state} = fixture();
  const history = owner();
  state.events = [...events, {type:'session/import', seq:3, time:createdAt+3, data:{}}];
  await rejects(history.readTurn(keyB, 'b', {turn:1, throughSeq:2}), 'history_session_ineligible');
  state.events = events.slice(0, 2);
  assert.deepEqual(await history.preview(keyB, 'b'), {turns:[], nextCursor:null});
  await rejects(history.readTurn(keyB, 'b', {turn:1, throughSeq:2}), 'history_turn_not_found');
  state.inheritedEventCount = 1;
  await rejects(history.preview(keyB, 'b'), 'history_session_ineligible');
});

test('native export markers make the entire log ineligible even with a native-looking root header', async () => {
  const {owner, reader, state} = fixture();
  const importedReply = {seq:5,time:createdAt+5,type:'assistant/message',surfaceOp:'append',data:{turn:2,step:1,stream:[],
    message:{id:'export-reply',role:'assistant',source:{kind:'model',provider:'deepseek-chat-export',model:'deepseek-chat-export'},content:[]}}};
  const later = events.map(({time, ...event}) => ({...event,seq:event.seq+3,time:time+3,
    data:event.type.startsWith('turn/') ? {...event.data,turn:2} : event.data}));
  state.events = [...events, later[0], later[1], importedReply, {...later[2],seq:6,time:createdAt+6}];
  await rejects(owner().readTurn(keyB, 'b', {turn:1,throughSeq:2}), 'history_session_ineligible');
  await rejects(reader.inspect(keyA, 'a'), 'history_session_ineligible');
  state.events = [...events, ...later.slice(0,2), {...later[2],data:{turn:2,
    reason:{kind:'error',error:{code:'DEEPSEEK_EXPORT_NO_REPLY',message:'No saved reply'}}}}];
  await rejects(owner().preview(keyB, 'b'), 'history_session_ineligible');
});

test('global archive state hides registered sessions from owner history', async () => {
  const {owner, state, calls} = fixture({records:[snapshot('a',a), snapshot('b',b), snapshot('retained',b)]});
  const history = owner();
  state.archived = ['a','b'];
  assert.deepEqual(await history.listWorkspaces(), {workspaces:[{key:keyB}]});
  await rejects(history.resolveWorkspace(keyA), 'history_workspace_unavailable');
  assert.deepEqual(await history.sessionIds(keyB), ['retained']);
  assert.deepEqual((await history.list(keyB)).sessions.map(item => item.sessionId), ['retained']);
  await rejects(history.assertMembership(keyB, 'b'), 'history_session_unavailable');
  await rejects(history.preview(keyB, 'b'), 'history_session_unavailable');
  assert.equal(calls.some(([method]) => method === 'open'), false);
});

test('archival during an owner open stops before events and closes the read handle', async () => {
  const {owner, state, calls} = fixture();
  state.onOpen = id => state.archived.push(id);
  await rejects(owner().preview(keyB, 'b'), 'history_session_unavailable');
  assert.deepEqual(calls.filter(([method]) => method === 'read' || method === 'close'), [['close','b']]);
});

test('owner read refuses a changed artifact revision before consuming any events', async () => {
  const {owner, state, calls, entries} = fixture();
  state.onOpen = id => { entries.get(id).revision = 'different-artifact'; };
  await rejects(owner().preview(keyB, 'b'), 'history_session_changed');
  assert.deepEqual(calls.filter(([method]) => method === 'read' || method === 'close'), [['close','b']]);
});

test('owner read never publishes evidence when revision, full header, count or size changes across a probe', async () => {
  for (const mutate of [
    entry => { entry.revision = 'other'; },
    entry => { entry.header.agentPreset = 'different-preset'; },
    entry => { entry.eventCount = 9; },
    entry => { entry.sizeBytes++; },
  ]) {
    const {owner,state,calls,entries} = fixture();
    Object.assign(entries.get('b'),{eventCount:3,sizeBytes:100});
    state.onRead = id => mutate(entries.get(id));
    await rejects(owner().readTurn(keyB,'b',{turn:1,throughSeq:2}),'history_session_changed');
    assert.deepEqual(calls.filter(([method]) => method === 'read' || method === 'close'), [['read','b'],['close','b']]);
  }
});

test('owner validates the entire handle header and probes again after close', async () => {
  const {owner,state,calls,entries} = fixture();
  state.openHeader = {...entries.get('b').header,agentPreset:'changed-handle-preset'};
  await rejects(owner().preview(keyB,'b'),'history_session_changed');
  assert.deepEqual(calls.filter(([method]) => method === 'read' || method === 'close'), [['close','b']]);
  delete state.openHeader;
  state.onClose = id => { entries.get(id).revision = 'changed-after-close'; };
  await rejects(owner().preview(keyB,'b'),'history_session_changed');
});

test('a missing owner snapshot revision cannot authorize an event read', async () => {
  const {owner,entries,calls} = fixture();
  delete entries.get('b').revision;
  await rejects(owner().preview(keyB,'b'),'history_storage_unavailable');
  assert.equal(calls.some(([method]) => method === 'open'), false);
});

test('local owner capability fails closed and is rechecked after discovery and after close', async () => {
  const {owner, reader, state, calls} = fixture();
  const history = owner();
  state.owner = false;
  await rejects(history.listWorkspaces(), 'history_owner_required');
  await rejects(history.preview(keyB, 'b'), 'history_owner_required');
  await rejects(reader.forLocalOwner(() => ({allows:true})).resolveWorkspace(keyB), 'history_owner_required');
  await rejects(reader.forLocalOwner(() => Promise.resolve(true)).listWorkspaces(), 'history_owner_required');
  await rejects(reader.forLocalOwner(async () => { throw Error('invalid asynchronous authorization'); }).listWorkspaces(), 'history_owner_required');
  await rejects(reader.listWorkspaces(), 'history_owner_required');
  assert.deepEqual(calls, []);
  state.owner = true;
  state.onList = () => { state.owner = false; };
  await rejects(history.listWorkspaces(), 'history_owner_required');
  delete state.onList;
  state.owner = true;
  state.onClose = () => { state.owner = false; };
  await rejects(history.preview(keyB, 'b'), 'history_owner_required');
  assert.deepEqual(calls.at(-1), ['close','b']);
});

test('missing persistence is explicitly unavailable and cancellation never publishes catalog metadata', async () => {
  const {owner, dependencies, state} = fixture();
  const noStorage = createHistoryReader({...dependencies, sessionPersistence:undefined}).forLocalOwner(() => true);
  await rejects(noStorage.listWorkspaces(), 'history_storage_unavailable');
  const controller = new AbortController();
  const reason = Error('cancel synthetic discovery');
  state.onList = options => { assert.equal(options.signal, controller.signal); controller.abort(reason); };
  await assert.rejects(owner().listWorkspaces({signal:controller.signal}), error => error === reason);
});

test('owner cursors remain bound to their directory and cannot cross to the normal Mnemon reader', async () => {
  const {owner, reader} = fixture({records:[snapshot('a', a), snapshot('b', b), snapshot('b-2', b)]});
  const history = owner();
  const first = await history.list(keyB, {limit:1});
  assert.deepEqual(first.sessions, [{sessionId:'b', createdAt}]);
  assert.equal(typeof first.nextCursor, 'string');
  await rejects(history.list(keyA, {cursor:first.nextCursor}), 'history_invalid_cursor');
  assert.deepEqual((await history.list(keyB, {cursor:first.nextCursor})).sessions, [{sessionId:'b-2', createdAt}]);
  const firstTurns = fixture({records:[snapshot('multiple', a)]});
  firstTurns.registry[0].sessionIds = ['multiple'];
  firstTurns.state.events = [...events, ...events.map((event, offset) => ({...event, seq:offset + 3,
    data:event.type.startsWith('turn/') ? {...event.data, turn:2} : event.data}))];
  const {nextCursor} = await firstTurns.owner().preview(keyA, 'multiple', {limit:1});
  assert.equal(typeof nextCursor, 'string');
  await rejects(firstTurns.reader.preview(keyA, 'multiple', {cursor:nextCursor}), 'history_invalid_cursor');
});
