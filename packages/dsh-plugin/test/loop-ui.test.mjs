import assert from 'node:assert/strict';
import test from 'node:test';
import {all, button, clone, control, deferred, mountClient, text} from './client-fixture.mjs';

const WS_ID = 'a'.repeat(64);
const ok = value => ({ok: true, value});
const change = (view, node, target) => {
  assert.ok(node, 'missing control');
  node.props.onChange({target});
  view.render();
};

const sampleTask = (state, n, extra = {}) => ({
  taskId: `task-${n}`,
  workspaceId: WS_ID,
  sessionId: `session-${n}`,
  trigger: 'manual',
  redo: false,
  fence: `fence-${n}`,
  state,
  startedAt: 1_700_000_000_000 + n * 1000,
  deadlineAt: 1_700_000_600_000 + n * 1000,
  finishedAt: state === 'running' ? null : 1_700_000_002_500 + n * 1000,
  reason: state === 'failed' ? 'timeout' : state === 'interrupted' ? 'foreground' : null,
  selection: {workspaceId: WS_ID, sessionId: `session-${n}`, trigger: 'manual', turns: [{turn: n, startSeq: 0, throughSeq: 4}], redo: false},
  stats: state === 'running' ? null : {
    modelCalls: 2,
    toolCalls: 1,
    inputTokens: null,
    outputTokens: null,
    elapsedMs: 2500,
    reviewedWrites: 2,
    added: 0,
    observed: 0,
    feedbacks: 0,
    relations: 0,
  },
  ...extra,
});

test('ReviewStatus shows empty success, unknown tokens (never 0), team sync, trigger/redo badges, state filter, and zh/en copy without retry buttons', async () => {
  for (const [locale, t, expect] of [
    ['en', (_zh, en) => en, {
      empty: /Succeeded \(empty/i,
      unknownIn: /Input tokens:\s*Unknown/i,
      unknownOut: /Output tokens:\s*Unknown/i,
      sync: /Team sync:\s*Pending/i,
      redo: /Redo/i,
      fg: /Foreground writes reviewed:\s*2/i,
      filterLabel: 'Task state filter',
      reason: /Timed out/i,
    }],
    ['zh', zh => zh, {
      empty: /已完成（空结果/,
      unknownIn: /输入 Token\s*未知/,
      unknownOut: /输出 Token\s*未知/,
      sync: /团队同步：待同步/,
      redo: /重做/,
      fg: /已提炼前台写入\s*2/,
      filterLabel: '任务状态筛选',
      reason: /超时/,
    }],
  ]) {
    const calls = [];
    const rpc = async (ep, payload) => {
      calls.push([ep, clone(payload)]);
      if (payload.state === 'failed') {
        return ok({items: [sampleTask('failed', 9, {trigger: 'auto'})], nextCursor: null});
      }
      return ok({
        items: [
          sampleTask('succeeded', 1, {trigger: 'manual', redo: true, remoteSummary: {state: 'pending', shareable: 1, committed: 0, pending: 1, failed: 0, unknown: 0, notApplicable: 0}}),
          sampleTask('failed', 2, {trigger: 'bulk'}),
        ],
        nextCursor: null,
      });
    };
    const view = mountClient(c => c.portalComponents.ReviewStatus, {
      rpc,
      workspaceId: WS_ID,
      t,
      date: () => '2023-11-14',
    });
    await view.ready();
    const rendered = text(view.tree);
    assert.match(rendered, expect.empty, `${locale}: ${rendered}`);
    assert.match(rendered, expect.unknownIn, `${locale}: ${rendered}`);
    assert.match(rendered, expect.unknownOut, `${locale}: ${rendered}`);
    assert.doesNotMatch(rendered, /Input tokens:\s*0|输入 Token\s*0/i);
    assert.match(rendered, expect.sync, `${locale}: ${rendered}`);
    assert.match(rendered, expect.redo, `${locale}: ${rendered}`);
    assert.match(rendered, expect.fg, `${locale}: ${rendered}`);
    assert.match(rendered, expect.reason, `${locale}: ${rendered}`);
    assert.equal(all(view.tree, n => n.type === 'button' && /(?:retry|replay|resume)/i.test(text(n))).length, 0);

    change(view, control(view, expect.filterLabel, 'select'), {value: 'failed'});
    await view.ready();
    assert.equal(calls.at(-1)[1].state, 'failed');
    assert.match(text(view.tree), /session-9/);
    view.unmount();
  }
});

test('HistoryWorkspacePage, HistoryOverview, and BulkReport drop domain/destination controls and send {} for bulk-start after confirmation', async () => {
  for (const [locale, t, labels] of [
    ['en', (_zh, en) => en, {
      wsPicker: 'History workspace',
      bulkConfirm: 'Confirm bulk extraction',
      bulkBtn: 'Start bulk extraction',
      context: /Bound project:\s*proj-alpha/i,
      shareScopeNote: /shareScope is decided by the model/i,
      unknown: /Input tokens:\s*Unknown/i,
    }],
    ['zh', zh => zh, {
      wsPicker: '历史工作空间',
      bulkConfirm: '确认批量提炼',
      bulkBtn: '开始批量提炼',
      context: /绑定项目：proj-alpha/,
      shareScopeNote: /shareScope 由模型独立判定/,
      unknown: /输入 Token\s*未知/,
    }],
  ]) {
    const writes = [];
    const reads = [];
    let currentJob = null, poll;
    const late = deferred();
    const historyRpc = async (ep, payload) => {
      if (ep === 'history-workspaces') {
        return ok({workspaces: [{key: WS_ID, title: 'Alpha', path: 'F:/synthetic/alpha', writable: true, empty: false, projectId: 'proj-alpha', contributeRemote: true}]});
      }
      if (ep === 'history-read') {
        reads.push(clone(payload));
        if (payload.operation === 'history-coverage') {
          assert.equal('destination' in (payload.input ?? {}), false);
          assert.equal('domain' in (payload.input ?? {}), false);
          return ok({
            revision: 'cov-rev-1',
            value: {
              workspace: {key: WS_ID, projectId: 'proj-alpha', contributeRemote: true},
              totals: {unclaimed: 0, succeeded: 1, failed: 2, interrupted: 1, running: 0, unneeded: 0, excluded: 0, unavailableSessions: 0, blockedReasons: {omitted: 0, secret: 0, tooLarge: 0}},
              sessions: [{sessionId: 's-1', title: 'Session One', createdAt: 1_700_000_000_000, unclaimed: 0, succeeded: 1, failed: 1, interrupted: 0, running: 0, unneeded: 0, excluded: 0, blockedReasons: {omitted: 0, secret: 0, tooLarge: 0}},
                {sessionId:'private',title:'Private',incognito:true,unclaimed:0,succeeded:0,failed:0,interrupted:0,running:0,unneeded:0,excluded:0}],
              nextCursor: 'more',
            },
          });
        }
        if (payload.operation === 'history-bulk-status') {
          if(currentJob?.state==='running')return late.promise;
          return ok({value: currentJob});
        }
      }
      if (ep === 'history-write') {
        writes.push(clone(payload));
        currentJob = {
          jobId: 'bulk-1',
          totalTurns: 3, processedTurns: 3, skippedTurns: 0,
          state: 'running',
          totalTasks: 1,
          processedTasks: 1,
          succeededTasks: 1,
          failedTasks: 0,
          interruptedTasks: 0,
          skippedSessions: 0,
          tasks: [{
            taskId: 'task-b1',
            sessionId: 's-1',
            turns: [5, 6, 7],
            state: 'succeeded',
            reason: null,
            stats: {modelCalls: 1, toolCalls: 1, inputTokens: null, outputTokens: null, elapsedMs: 900, reviewedWrites: 0, added: 0, observed: 0, feedbacks: 0, relations: 0},
            remoteSummary: {state: 'local_only', shareable: 0, committed: 0, pending: 0, failed: 0, unknown: 0, notApplicable: 0},
          }],
        };
        return ok({value: currentJob});
      }
      throw new Error(`unexpected ${ep}`);
    };

    const view = mountClient(c => c.portalComponents.Workbench, {
      locale,
      memoryRpc: async ep => ep === 'catalog' ? ok({activation: {state: 'active'}, workspaces: [], domains: ['personal', 'team'], writeEnabled: true, confirmWrites: false}) : ok({revision: '0', value: [], truncated: false}),
      historyRpc,
    },{timers:{setTimeout(fn,ms){if(ms===1200)poll=fn;},clearTimeout(){}}});
    await view.ready();
    all(view.tree, n => n.props?.role === 'tab' && /History distillation|历史提炼/.test(text(n)))[0].props.onClick();
    await view.ready();
    change(view, control(view, labels.wsPicker, 'select'), {value: WS_ID});
    await view.ready();
    assert.match(text(view.tree),/🔒 (无痕模式 · 不参与提炼|Incognito · Excluded from review)/);
    const filters=all(view.tree,n=>n.props?.['aria-label']?.match(/筛选会话|Filter sessions/))[0];
    assert.equal(all(filters,n=>n.type==='button').length,6);

    const body = text(view.tree);
    assert.match(body, labels.context, `${locale}: ${body}`);
    assert.match(body, /全部 3 轮|all 3 turns/i);
    assert.doesNotMatch(body,/认领|claimed/i);
    assert.match(body, labels.shareScopeNote, `${locale}: ${body}`);
    assert.doesNotMatch(body, /Contribute to team|Memory destination|Confirm and start Team batch|贡献到团队|记忆去向|确认并启动团队批次/i);

    assert.equal(button(view, labels.bulkBtn).props.disabled, true);
    change(view, control(view, labels.bulkConfirm), {checked: true});
    assert.equal(button(view, labels.bulkBtn).props.disabled, false);
    await button(view, labels.bulkBtn).props.onClick();
    await view.ready();

    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0], {
      workspaceKey: WS_ID,
      operation: 'history-bulk-start',
      input: {},
      expectedRevision: 'cov-rev-1',
      confirmed: true,
    });
    assert.match(text(view.tree), labels.unknown);
    assert.match(text(view.tree),/3 ?\/ ?3/);
    assert.equal(all(view.tree,n=>n.type==='progress')[0].props.max,3);
    poll();
    button(view,locale==='zh'?'失败或中断':'Failed or interrupted').props.onClick();
    await view.ready();
    assert.equal(reads.at(-1).input.status,'retry');
    late.resolve(ok({value:{...currentJob,state:'completed',succeededTasks:0,failedTasks:1,
      tasks:[{...currentJob.tasks[0],state:'failed',reason:'too_large'}]}}));
    await view.ready();
    assert.equal(reads.filter(r=>r.operation==='history-coverage').at(-1).input.status,'retry');
    assert.match(text(view.tree).slice(-2000),/内容超出上下文预算|Content exceeded context budget/);
    view.unmount();
  }
});

test('incognito selection invalidates a confirmed selection without preview or submission',async()=>{
  let previews=0,writes=0;
  const management={async read(op){
    if(op==='history-coverage')return {value:{sessions:[{sessionId:'a'},{sessionId:'b',title:'Private',incognito:true}]}};
    previews++;
    return {revision:'r',value:{turns:[{turn:1,startSeq:0,throughSeq:3,taskState:'unreviewed'}]}};
  },async mutate(){writes++;}};
  const view=mountClient(c=>c.portalComponents.HistoryPanel,{management,writable:true,t:(_zh,en)=>en,date:()=>''});
  await view.ready();
  all(view.tree,n=>n.type==='details')[0].props.onToggle({currentTarget:{open:true}});
  await view.ready();
  const select=async value=>{change(view,control(view,'History session','select'),{value});await view.ready();};
  await select('a');
  change(view,control(view,'Select turn 1 through event 3'),{checked:true});
  change(view,control(view,'Confirm selected turns for manual review'),{checked:true});
  const submit=button(view,'Review selected turns');
  assert.equal(submit.props.disabled,false);
  await select('b');
  await submit.props.onClick();
  assert.equal(previews,1);
  assert.equal(writes,0);
  assert.match(text(view.tree),/\[Incognito\] Private/);
  assert.match(text(view.tree),/read-only/i);
  assert.doesNotMatch(text(view.tree),/Review selected turns|Preview turns from first page/);
});

test('HistoryPanel requires redo only for successes, disables running turns and clears redo on selection change', async () => {
  const writes = [];
  const previewTurns = Array.from({length: 12}, (_, i) => ({
    turn: i + 1,
    startSeq: i * 4,
    throughSeq: i * 4 + 3,
    startTime: 1_700_000_000_000 + i * 1000,
    endTime: 1_700_000_000_500 + i * 1000,
    original: {messages: [{seq: i * 4 + 1, role: 'user', blocks: [`Turn ${i + 1} note.`]}]},
    taskState: ['interrupted','succeeded','running','failed'][i] ?? 'unreviewed',
    ...(i === 0 ? {taskId: 't-old-1'} : i === 1 ? {taskId: 't-old-2', priorState: 'failed'} : {}),
  }));
  const management = {
    async read(op) {
      if (op === 'history-coverage') {
        return {value: {sessions: [{sessionId: 's-1', title: 'S1', createdAt: 1_700_000_000_000, unclaimed: 10, succeeded: 1, failed: 0, interrupted: 1, running: 0, unneeded: 0, excluded: 0, blockedReasons: {omitted: 0, secret: 0, tooLarge: 0}}], nextCursor: null}};
      }
      if (op === 'history-preview') {
        return {revision: 'prev-rev-1', value: {sessionId: 's-1', turns: previewTurns.slice(0, 10), nextCursor: null}};
      }
      throw new Error(`unexpected ${op}`);
    },
    async mutate(op, input, meta) {
      writes.push({op, input: clone(input), meta: clone(meta)});
      return {
        value: {
          task: sampleTask('succeeded', 1, {trigger: 'manual', redo: input.redo}),
          remoteSummary: {state: 'committed', shareable: 1, committed: 1, pending: 0, failed: 0, unknown: 0, notApplicable: 0},
        },
      };
    },
  };

  const view = mountClient(c => c.portalComponents.HistoryPanel, {
    management,
    refreshKey: '1',
    writable: true,
    t: (_zh, en) => en,
    date: () => '2023-11-14',
    onApplied: () => {},
  });
  await view.ready();
  all(view.tree, n => n.type === 'details')[0].props.onToggle({currentTarget: {open: true}});
  await view.ready();
  change(view, control(view, 'History session', 'select'), {value: 's-1'});
  await view.ready();

  const rendered = text(view.tree);
  assert.match(rendered, /Interrupted/);
  assert.match(rendered, /Prior: Failed/);
  assert.doesNotMatch(rendered, /Memory destination|Contribute to team/i);

  assert.equal(control(view,'Select turn 3 through event 11').props.disabled,true);
  change(view, control(view,'Select turn 2 through event 7'), {checked:true});
  assert.equal(control(view, 'Confirm selected turns for manual review').props.disabled, true);
  change(view, control(view, 'Redo successful turns'), {checked:true});
  change(view, control(view,'Select turn 2 through event 7'), {checked:false});
  change(view, control(view,'Turn status on this page','select'),{value:'retry'});
  assert.doesNotMatch(text(view.tree),/Turn 2 note/);
  change(view, control(view, 'Select turn 1 through event 3'), {checked: true});
  change(view, control(view, 'Select turn 4 through event 15'), {checked:true});
  assert.doesNotMatch(text(view.tree),/Redo successful turns/);
  assert.equal(button(view, 'Review selected turns').props.disabled, true);

  assert.equal(control(view, 'Confirm selected turns for manual review').props.disabled, false);
  change(view, control(view, 'Confirm selected turns for manual review'), {checked: true});
  assert.equal(button(view, 'Review selected turns').props.disabled, false);

  await button(view, 'Review selected turns').props.onClick();
  await view.ready();

  assert.deepEqual(writes, [{
    op: 'history-distill',
    input: {sessionId: 's-1', turns: [{turn: 1, startSeq: 0, throughSeq: 3},{turn:4,startSeq:12,throughSeq:15}], redo: false},
    meta: {expectedRevision: 'prev-rev-1', confirmed: true},
  }]);
  assert.match(text(view.tree), /Succeeded \(empty/i);
  assert.match(text(view.tree), /Input tokens:\s*Unknown/i);
  assert.match(text(view.tree), /Team sync:\s*Committed/i);
  view.unmount();
});
