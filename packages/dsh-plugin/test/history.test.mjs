import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import test from 'node:test';
import {createHistoryReader} from '../src/history.mjs';

const root = resolve('native-workspace');
const otherRoot = resolve('other-workspace');
const key = 'native-a';
const baseTime = 1_790_000_000_000;
const event = (type, data, options = {}) => ({type, data, ...options});
const text = (value, options = {}) => ({type:'text', text:value, ...options});
const user = (content, source = {kind:'user'}, options = {}) =>
  event('user/message', {id:'user-message', role:'user', source, content}, {surfaceOp:'append', ...options});
const assistant = (turn, content, options = {}) => event('assistant/message', {
  turn, step:0, stream:[], message:{id:'assistant-message', role:'assistant', source:{kind:'model', provider:'test', model:'test'}, content},
}, {surfaceOp:'append', ...options});
const start = turn => event('turn/start', {turn});
const end = (turn, kind = 'completed') => event('turn/end', {turn, reason:{kind}});
const turnEvents = (turn, input = `User ${turn}`, output = `Assistant ${turn}`) =>
  [start(turn), user([text(input)]), assistant(turn, [text(output)]), end(turn)];
const numbered = events => events.map((item, seq) => ({seq, time:baseTime + seq * 17, ...item}));
const stored = (id, events, header = {}, snapshot = {}) => ({
  header:{version:4, id, cwd:root, createdAt:baseTime, isSeeded:false, ...header}, events:numbered(events), ...snapshot,
});

// Mirrors v4 SessionPersistence.stat/open and SessionHandle.read/close. No alternate storage is exposed.
function fixture(records = [stored('session-a', turnEvents(1))], cachedTitle) {
  const recordById = new Map(records.map(record => [record.header.id, record]));
  const calls = [];
  const config = {[key]:{nativeWorkspaceId:'native-a'}, 'native-b':{nativeWorkspaceId:'native-b'}};
  const a = {id:'native-a', path:root, sessionIds:[...recordById.keys()]};
  const b = {id:'native-b', path:otherRoot, sessionIds:['other-session']};
  const workspaces = [a, b];
  const controls = {};
  const workspaceRegistry = {list:() => workspaces};
  const sessionPersistence = {
    async stat(id, options) {
      calls.push(['stat', id]);
      const record = recordById.get(id);
      if (controls.onStat) await controls.onStat(id, options);
      if (record) return {header:structuredClone(record.header), formatStatus:record.formatStatus ?? 'current',
        revision:'opaque', sizeBytes:record.sizeBytes, eventCount:record.eventCount};
    },
    async open(id, access, options) {
      calls.push(['open', id, access]);
      assert.equal(access, 'read');
      if (controls.onOpen) await controls.onOpen(id, options);
      const record = recordById.get(id);
      if (!record) throw Object.assign(Error('private backend detail'), {name:'SessionPersistenceNotFoundError'});
      return {id, access, header:structuredClone(record.openHeader ?? record.header), inheritedEventCount:record.inheritedEventCount ?? 0,
        async read(offset, length, options) {
          calls.push(['read', offset, length]);
          assert.ok(Number.isSafeInteger(offset) && Number.isSafeInteger(length) && length > 0);
          if (controls.onRead) await controls.onRead(options);
          return {eventState:'detached', events:structuredClone(record.events.slice(offset, offset + length))};
        },
        async close() {
          calls.push(['close', id]);
          if (controls.onClose) await controls.onClose(id);
        },
      };
    },
    async list() { assert.fail('Must not enumerate global persistence.'); },
    async flush() { assert.fail('Must not flush for history.'); },
  };
  return {reader:createHistoryReader({workspaceRegistry, sessionPersistence, workspaces:config,cachedTitle}), calls,
    config, a, b, controls, recordById};
}

const rejects = (promise, code) => assert.rejects(promise, {name:'MemoryError', code, message:code});

test('review selection tolerates oversized drafts without relaxing raw history or privacy limits', async () => {
  const multi = (turn, draft) => {
    const final = assistant(turn, [text(`answer ${turn}`)]);
    final.data.step = 1;
    return [start(turn), user([text('question')]), assistant(turn, [draft]),
      event('step/start', {turn, step:1}), final, end(turn)];
  };
  const long = 'draft '.repeat(12000);
  const {reader} = fixture([stored('large', [
    ...multi(1, text(long)), ...multi(2, text(long, {secret:true})),
    ...turnEvents(3, 'question', long), ...multi(4, text(long + '[redacted]')),
    ...multi(5, text('\u001b'.repeat(50000))),
  ])]);
  const summary = await reader.inspect(key, 'large');
  assert.deepEqual(summary.eligible, [{turn:1, startSeq:0, throughSeq:5}, {turn:5, startSeq:22, throughSeq:27}]);
  assert.deepEqual(summary.blockedReasons, {secret:1, omitted:1, tooLarge:1});
  const page = await reader.preview(key, 'large');
  assert.deepEqual(page.turns.map(t => t.original.messages.map(m => m.blocks)), [
    [['question'], ['answer 1']], [['question'], ['answer 5']],
  ]);
  assert.equal(page.turns[0].original.messages[1].seq, 4);
  await rejects(reader.readTurn(key, 'large', {turn:1, throughSeq:5}), 'history_turn_too_large');
});

test('incognito exposes only cached title and metadata; never opens the session log',async()=>{
  const {reader,calls}=fixture([stored('private',turnEvents(1),{agentPreset:'memory-portal-incognito'})],()=> 'Private title');
  assert.equal((await reader.list(key)).sessions[0].incognito,true);
  const info=await reader.inspect(key,'private');
  assert.equal(info.incognito,true);
  assert.equal(info.title,'Private title');
  assert.deepEqual(info.eligible,[]);
  await rejects(reader.preview(key,'private'),'forbidden');
  await rejects(reader.readRawEvents(key,'private',{startSeq:0,throughSeq:3}),'forbidden');
  assert.ok(calls.every(([kind])=>kind==='stat'));
});

test('reads native numeric bounds and exact blocks, with assistant text never authorizing a review proposal', async () => {
  const input = ['  我记得\r\n[专用]  ', '', ' untouched '];
  const output = ['[memory:fact] assistant cannot authorize this', '  last  '];
  const record = stored('session-a', [
    event('session/end-seed', {}), start(7),
    user([text(input[0]), {type:'file', ref:{id:'private-attachment'}}, text(input[1]), text(input[2])]),
    user([text('injected')], {kind:'skill'}),
    user([text('source derived')], {kind:'user'}, {sourceEventSeqs:[2]}),
    event('system/message', {message:{content:[text('private prompt')]}}, {surfaceOp:'append'}),
    event('assistant/attempt', {turn:7, step:0, stream:[{text:'discarded attempt'}]}),
    assistant(7, [{type:'reasoning', text:'private reasoning'}, text(output[0]), {type:'tool-call', arguments:'private tool call'}, text(output[1])]),
    event('tool/result', {message:{content:[text('private tool output')]}}, {surfaceOp:'append'}), end(7),
    user([text('replacement copy')], {kind:'user'}, {surfaceOp:{op:'replace', startSeq:2, endSeq:2}}),
    start(8), user([text('active turn')]),
  ]);
  const {reader, calls} = fixture([record]);
  const expected = {kind:'idle-review', sessionId:'session-a', turn:7, fromSeq:1, throughSeq:9,
    startTime:baseTime + 17, endTime:baseTime + 9 * 17,
    entries:[{seq:2, time:baseTime + 2 * 17, text:input.join('\n')}],
    original:{messages:[{seq:2, time:baseTime + 2 * 17, role:'user', blocks:input},
      {seq:7, time:baseTime + 7 * 17, role:'assistant', blocks:output}]}};
  assert.deepEqual(await reader.readTurn(key, 'session-a', {turn:7, throughSeq:9}), expected);
  assert.deepEqual(await reader.preview(key, 'session-a'), {turns:[expected], nextCursor:null});
  assert.deepEqual(calls.filter(([type]) => type === 'open'), [['open','session-a','read'], ['open','session-a','read']]);
  assert.equal(calls.filter(([type]) => type === 'close').length, 2);
  await rejects(reader.readTurn(key, 'session-a', {turn:7, throughSeq:8}), 'history_turn_not_found');
  await rejects(reader.readTurn(key, 'session-a', {turn:8, throughSeq:12}), 'history_turn_not_found');
});

test('readTurn can attach earlier conversation messages while current evidence stays limited to the selected turn', async () => {
  const record = stored('session-a', [
    ...turnEvents(1, 'first user', 'first assistant'),
    ...turnEvents(2, 'second user', 'second assistant'),
    ...turnEvents(3, 'third user', 'third assistant'),
  ]);
  const {reader} = fixture([record]);
  const review = await reader.readTurn(key, 'session-a', {turn:3, throughSeq:11, contextTurns:2, contextMaxTokens:32768});
  assert.deepEqual(review.entries, [{seq:9, time:baseTime + 9 * 17, text:'third user'}]);
  assert.deepEqual(review.context, [
    {turn:1, messages:[{role:'user', text:'first user'}, {role:'assistant', text:'first assistant'}]},
    {turn:2, messages:[{role:'user', text:'second user'}, {role:'assistant', text:'second assistant'}]},
  ]);
  assert.equal(review.original.messages.length, 2);
  await rejects(reader.readTurn(key, 'session-a', {turn:3, throughSeq:11, contextTurns:21, contextMaxTokens:32768}), 'history_invalid_options');
});

test('binds before persistence and rechecks real registry membership after asynchronous reads', async () => {
  const {reader, calls, a, b, config, controls} = fixture();
  await rejects(reader.preview('storage-a', 'session-a'), 'history_workspace_unavailable');
  await rejects(reader.preview(key, 'other-session'), 'history_session_unavailable');
  await rejects(reader.preview(key, '../unsafe'), 'history_invalid_options');
  config.alias = {nativeWorkspaceId:'native-a'};
  await rejects(reader.list(key), 'history_workspace_unavailable');
  delete config.alias;
  b.sessionIds.push('session-a');
  await rejects(reader.preview(key, 'session-a'), 'history_session_unavailable');
  b.sessionIds.pop();
  assert.deepEqual(calls, []);
  controls.onStat = () => {a.sessionIds = [];};
  await rejects(reader.preview(key, 'session-a'), 'history_session_unavailable');
  assert.deepEqual(calls, [['stat','session-a']]);
  a.sessionIds = ['session-a'];
  delete controls.onStat;
  controls.onRead = () => {a.sessionIds = [];};
  await rejects(reader.readTurn(key, 'session-a', {turn:1, throughSeq:3}), 'history_session_unavailable');
  assert.deepEqual(calls.at(-1), ['close','session-a']);
});

test('stops before reading if native membership changes during open, and after close if the storage binding changes', async () => {
  const {reader, calls, a, b, config, controls} = fixture();
  controls.onOpen = async () => {
    await Promise.resolve();
    a.sessionIds = [];
    b.sessionIds.push('session-a');
  };
  await rejects(reader.preview(key, 'session-a'), 'history_session_unavailable');
  assert.deepEqual(calls, [['stat','session-a'], ['open','session-a','read'], ['close','session-a']]);
  delete controls.onOpen;
  a.sessionIds = ['session-a'];
  b.sessionIds.pop();
  controls.onClose = async () => {
    await Promise.resolve();
    config[key].nativeWorkspaceId = 'native-b';
  };
  await rejects(reader.preview(key, 'session-a'), 'history_workspace_unavailable');
  assert.deepEqual(calls.at(-1), ['close','session-a']);
});

test('inspect uses the latest safe native title and the same eligibility as preview', async () => {
  const logTitle = title => event('session/title', {title, messageSeqs:[], source:{kind:'user'}}, {surfaceOp:'log-only'});
  const {reader, a} = fixture([
    stored('readable', [logTitle('旧标题'), ...turnEvents(1), ...turnEvents(2, 'password: test-secret-41'), logTitle('当前标题'), start(3)]),
    stored('unsafe-title', [logTitle('旧标题'), logTitle('password: test-secret-42')]),
    stored('no-title', []),
  ]);
  assert.deepEqual(await reader.inspect(key, 'readable'), {
    sessionId:'readable', createdAt:baseTime, title:'当前标题', eligible:[{turn:1,startSeq:1,throughSeq:4}],
    unneeded:0, excluded:1, blockedReasons:{omitted:0, secret:1, tooLarge:0},
  });
  assert.deepEqual((await reader.preview(key, 'readable')).turns.map(({turn, throughSeq}) => ({turn, throughSeq})), [{turn:1, throughSeq:4}]);
  assert.equal((await reader.inspect(key, 'unsafe-title')).title, null);
  assert.equal((await reader.inspect(key, 'no-title')).title, null);
  a.sessionIds = a.sessionIds.filter(id => id !== 'readable');
  await rejects(reader.inspect(key, 'readable'), 'history_session_unavailable');
});

test('history separates non-completed and attachment-only turns from blocked content, without counting the open turn', async () => {
  const {reader} = fixture([stored('session-a', [
    start(1), user([text('aborted')]), end(1, 'aborted'),
    start(2), user([{type:'file'}]), end(2),
    start(3), user([text('not retained',{truncated:true})]), end(3),
    ...turnEvents(4, 'user text', '字'.repeat(24_000)),
    start(5), user([text('still running')]),
  ])]);
  const summary = await reader.inspect(key, 'session-a');
  assert.deepEqual(summary, {sessionId:'session-a', createdAt:baseTime, title:null, eligible:[],
    unneeded:2, excluded:2, blockedReasons:{omitted:1, secret:0, tooLarge:1}});
  await rejects(reader.readTurn(key, 'session-a', {turn:2, throughSeq:5}), 'history_turn_omitted');
});

test('passes native abort signals, does not expose completed data after abort, and always closes an opened handle', async () => {
  const {reader, calls, controls} = fixture();
  const abort = new AbortController();
  const reason = Error('cancel history confirmation');
  controls.onStat = async (_id, options) => assert.equal(options.signal, abort.signal);
  controls.onOpen = async (_id, options) => assert.equal(options.signal, abort.signal);
  controls.onRead = async options => {
    assert.equal(options.signal, abort.signal);
    abort.abort(reason);
    options.signal.throwIfAborted();
  };
  await assert.rejects(reader.readTurn(key, 'session-a', {turn:1, throughSeq:3, signal:abort.signal}), error => error === reason);
  assert.deepEqual(calls.at(-1), ['close','session-a']);
  const afterClose = calls.length;
  await assert.rejects(reader.list(key, {signal:abort.signal}), error => error === reason);
  assert.equal(calls.length, afterClose);
  await rejects(reader.preview(key, 'session-a', {signal:{}}), 'history_invalid_options');
});

test('matches Host prelude ownership without changing the native turn start/end', async () => {
  const record = stored('session-a', [
    user([text('one prelude')]), ...turnEvents(1),
    user([text('discard at restore boundary')]), event('session/end-seed', {}),
    user([text('two prelude')]), ...turnEvents(2),
  ]);
  const {reader} = fixture([record]);
  const {turns} = await reader.preview(key, 'session-a');
  assert.deepEqual(turns.map(t => [t.turn, t.fromSeq, t.throughSeq, t.entries.map(e => [e.seq, e.text])]), [
    [1,1,4,[[0,'one prelude'],[2,'User 1']]], [2,8,11,[[7,'two prelude'],[9,'User 2']]],
  ]);
});

test('lists safe metadata in registry order and scopes cursors; never opens a log for listing', async () => {
  const {reader, calls, a} = fixture([
    stored('session-child', [], {origin:'subagent', parentSession:'session-a', delegationDepth:1}),
    stored('session-a', []), stored('session-fork', [], {isSeeded:true}),
    stored('session-other-dir', [], {cwd:otherRoot}), stored('session-c', [], {createdAt:baseTime + 12}),
  ]);
  a.sessionIds.push('deleted-session');a.sessionIds=a.sessionIds.filter(id=>id!=='session-other-dir');
  const first = await reader.list(key, {limit:1});
  assert.deepEqual(first.sessions, [{sessionId:'session-a', createdAt:baseTime}]);
  assert.equal(typeof first.nextCursor, 'string');
  await rejects(reader.list('native-b', {cursor:first.nextCursor}), 'history_invalid_cursor');
  assert.deepEqual(await reader.list(key, {limit:1, cursor:first.nextCursor}), {
    sessions:[{sessionId:'session-c', createdAt:baseTime + 12}], nextCursor:null,
  });
  assert.equal(calls.some(([type]) => type === 'open'), false);
  await rejects(reader.preview(key, 'session-child'), 'history_session_ineligible');
  await rejects(reader.preview(key, 'session-fork'), 'history_session_ineligible');
  await rejects(reader.preview(key, 'session-other-dir'), 'history_session_unavailable');
  await rejects(reader.preview(key, 'deleted-session'), 'history_session_unavailable');
});

test('paginates exact turn/end tuples without mixing pages after append; rejects other or stale cursors', async () => {
  const record = stored('session-a', [
    ...turnEvents(0), start(1), user([text('aborted')]), end(1, 'aborted'), ...turnEvents(2), ...turnEvents(4),
  ]);
  const {reader} = fixture([record, stored('session-b', turnEvents(0))]);
  const page1 = await reader.preview(key, 'session-a', {limit:1});
  assert.deepEqual(page1.turns.map(t => [t.turn,t.throughSeq]), [[0,3]]);
  assert.equal(typeof page1.nextCursor, 'string');
  await rejects(reader.preview(key, 'session-b', {cursor:page1.nextCursor}), 'history_invalid_cursor');
  await rejects(reader.preview(key, 'session-a', {cursor:'not/a/cursor'}), 'history_invalid_cursor');
  await rejects(reader.preview(key, 'session-a', {limit:1000}), 'history_invalid_options');
  const page2 = await reader.preview(key, 'session-a', {limit:1, cursor:page1.nextCursor});
  assert.deepEqual(page2.turns.map(t => [t.turn,t.throughSeq]), [[2,10]]);
  record.events.push(...numbered(turnEvents(5)).map(e => ({...e, seq:e.seq + 15})));
  const tail = await reader.preview(key, 'session-a', {limit:5, cursor:page2.nextCursor});
  assert.deepEqual(tail.turns.map(t => [t.turn,t.throughSeq]), [[4,14],[5,18]]);
  assert.equal(tail.nextCursor, null);
  await rejects(reader.readTurn(key, 'session-a', {turn:1, throughSeq:6}), 'history_turn_not_completed');
  record.events = numbered(turnEvents(11));
  await rejects(reader.preview(key, 'session-a', {cursor:page1.nextCursor}), 'history_invalid_cursor');
});

test('never leaks even safe fragments of secret, omitted or oversized turns', async () => {
  const record = stored('session-a', [
    ...turnEvents(1,'visible prefix 1','Bearer aaaaabbbbbcccccdddddd'),
    start(2), user([text('visible prefix 2'), text('sk-'), text('aaaaabbbbbcccccdddddd')]), assistant(2,[text('visible reply')]), end(2),
    start(3), user([text('visible prefix 3')]), assistant(3,[text('not available', {redacted:true})]), end(3),
    ...turnEvents(4, 'visible prefix 4', '字'.repeat(24_000)),
    ...turnEvents(5),
    start(6), assistant(6,[text('only assistant')]), end(6),
    start(7), user([text('visible prefix 7'), {type:'omitted', text:'unavailable'}]), assistant(7,[text('visible reply')]), end(7),
    start(8), user([text('visible prefix 8 ['), text('redacted]')]), assistant(8,[text('visible reply')]), end(8),
    ...turnEvents(9, '\u0000'.repeat(40_000), 'inflated JSON'), ...turnEvents(10),
  ]);
  const {reader} = fixture([record]);
  const page = await reader.preview(key, 'session-a');
  assert.deepEqual(page.turns.map(t => t.turn), [5, 10]);
  assert.deepEqual(page.turns[0].entries.map(e => e.text), ['User 5']);
  for (const [turn, throughSeq, code] of [[1,3,'history_turn_secret'],[2,7,'history_turn_secret'],[3,11,'history_turn_omitted'],
    [4,15,'history_turn_too_large'],[6,22,'history_turn_omitted'],[7,26,'history_turn_omitted'],[8,30,'history_turn_omitted'],
    [9,34,'history_turn_too_large']]) {
    await rejects(reader.readTurn(key, 'session-a', {turn, throughSeq}), code);
  }
});

test('validates the full contiguous log and closes handles on every failure', async () => {
  const record = stored('session-a', [...turnEvents(1), ...turnEvents(2)], {}, {eventCount:8});
  const {reader, calls, controls} = fixture([record]);
  record.events[7].seq = 8;
  await rejects(reader.readTurn(key,'session-a',{turn:1,throughSeq:3}), 'history_log_invalid');
  assert.deepEqual(calls.at(-1), ['close','session-a']);
  record.events[7].seq = 7;
  record.events[7].data.turn = 3;
  await rejects(reader.preview(key,'session-a'), 'history_log_invalid');
  record.events[7].data.turn = 2;
  record.events[2].time = NaN;
  await rejects(reader.preview(key,'session-a'), 'history_log_invalid');
  record.events[2].time = baseTime;
  record.events.pop();
  await rejects(reader.preview(key,'session-a'), 'history_log_invalid');
  controls.onRead = () => {throw Error('private backend file path');};
  await rejects(reader.preview(key,'session-a'), 'history_storage_unavailable');
  assert.equal(calls.filter(([type]) => type === 'close').length, 5);
});

test('refuses historical formats, tagged imports/forks, and mismatched handle metadata', async () => {
  const older = stored('old-format', turnEvents(0), {version:3}, {formatStatus:'migration-required'});
  const marked = stored('import-marked', [...turnEvents(0), event('session/import', {})]);
  const seeded = stored('tagged-fork', [...turnEvents(0), event('session/end-seed', {inherited:true})]);
  const changed = stored('metadata-changed', turnEvents(0));
  changed.openHeader = {...changed.header, cwd:otherRoot};
  const {reader, calls} = fixture([older, marked, seeded, changed]);
  await rejects(reader.preview(key, 'old-format'), 'history_session_ineligible');
  await rejects(reader.preview(key, 'import-marked'), 'history_session_ineligible');
  await rejects(reader.preview(key, 'tagged-fork'), 'history_session_ineligible');
  await rejects(reader.preview(key,'metadata-changed'),'history_session_changed');
  assert.equal(calls.filter(([type]) => type === 'open').length, 3);
  assert.equal(calls.filter(([type]) => type === 'close').length, 3);
});

test('preflights stored log size, bounds missing size metadata and caps page bytes without truncation', async () => {
  const oversized = stored('physical-large', [], {}, {sizeBytes:1_000_000_000});
  const tooManyEvents = stored('events-large', Array.from({length:65_537}, () => event('unknown/ignorable', {})));
  const multiple = stored('page-large', Array.from({length:6}, (_, i) => turnEvents(i, '字'.repeat(18_000), 'safe')).flat());
  const {reader, calls} = fixture([oversized, tooManyEvents, multiple]);
  await rejects(reader.preview(key, 'physical-large'), 'history_log_too_large');
  assert.equal(calls.some(([type]) => type === 'open'), false);
  await rejects(reader.preview(key, 'events-large'), 'history_log_too_large');
  assert.deepEqual(calls.at(-1), ['close','events-large']);
  const page = await reader.preview(key, 'page-large', {limit:6});
  assert.ok(page.turns.length > 0 && page.turns.length < 6);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 256 * 1024);
  const next = await reader.preview(key, 'page-large', {limit:6, cursor:page.nextCursor});
  assert.equal(next.turns[0].turn, page.turns.length);
  assert.equal(next.turns[0].original.messages[0].blocks[0], '字'.repeat(18_000));
});
