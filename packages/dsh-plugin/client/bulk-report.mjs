import {createElement as h,useState} from 'react';

const uint=value=>Number.isSafeInteger(value)&&value>=0;
const count=value=>uint(value)?value:0;
const safeCode=value=>typeof value==='string'&&/^[a-z0-9_.-]{1,64}$/iu.test(value)?value:'';

const reasonLabels={
 timeout:['超时','Timed out'],
 foreground:['前台会话打断','Interrupted by foreground activity'],
 request_aborted:['请求已中止','Request aborted'],
 scope_changed:['作用域或策略已变化','Scope or policy changed'],
 budget_exhausted:['达到迭代或工具预算上限','Iteration or tool budget exhausted'],
 too_large:['内容超出上下文预算','Content exceeded context budget'],
 model_unavailable:['模型不可用','Model unavailable'],
 model_changed:['模型配置已变化','Model changed'],
 model_output_incomplete:['模型输出未正常结束','Incomplete model output'],
 unsupported_tools:['模型返回了不支持的工具调用','Unsupported tool calls'],
 invalid_max_tokens:['最大输出令牌配置无效','Invalid max tokens configuration'],
 remote_unavailable:['团队服务暂不可用','Team service unavailable'],
 review_failed:['提炼执行失败','Review failed'],
};

const syncLabels={
 committed:['已同步','Committed'],
 pending:['待同步','Pending'],
 failed:['同步失败','Sync failed'],
 partial:['部分同步','Partial'],
 unconfirmed:['结果待确认','Unconfirmed'],
 local_only:['仅本地','Local only'],
 unknown:['未知','Unknown'],
};

function tokenText(value,t){
 return uint(value)?String(value):t('未知','Unknown');
}

function durationText(ms){
 if(!uint(ms))return '';
 return ms>=1000?`${(ms/1000).toFixed(1)} s`:`${ms} ms`;
}

function isEmptySuccess(task){
 const s=task?.stats;
 if(task?.state!=='succeeded'||!s)return false;
 return count(s.added)+count(s.observed)+count(s.feedbacks)+count(s.relations)===0;
}

function taskStateLabel(task,t){
 if(task.state==='running')return t('运行中','Running');
 if(task.state==='failed')return t('失败','Failed');
 if(task.state==='interrupted')return t('已中断','Interrupted');
 if(isEmptySuccess(task))return t('已完成（空结果 / 无需新增）','Succeeded (empty — no new cards)');
 return t('已完成','Succeeded');
}

function reasonText(reason,t){
 const code=safeCode(reason);
 if(!code)return '';
 const pair=Object.hasOwn(reasonLabels,code)?reasonLabels[code]:null;
 return pair?`${t(pair[0],pair[1])} (${code})`:code;
}

function syncText(remoteSummary,t){
 if(!remoteSummary||typeof remoteSummary.state!=='string')return '';
 const pair=Object.hasOwn(syncLabels,remoteSummary.state)?syncLabels[remoteSummary.state]:syncLabels.unknown;
 return t(pair[0],pair[1]);
}

function taskStatsLine(stats,t){
 if(!stats||typeof stats!=='object')return '';
 const elapsed=durationText(stats.elapsedMs);
 const inTok=tokenText(stats.inputTokens,t);
 const outTok=tokenText(stats.outputTokens,t);
 return t(
  `模型 ${count(stats.modelCalls)} 次 · 工具 ${count(stats.toolCalls)} 次${elapsed?' · 耗时 '+elapsed:''} · 输入 Token ${inTok} · 输出 Token ${outTok} · 前台写入 ${count(stats.reviewedWrites)} · 后台：新增 ${count(stats.added)} / 观察 ${count(stats.observed)} / 评价 ${count(stats.feedbacks)} / 关系 ${count(stats.relations)}`,
  `Model: ${count(stats.modelCalls)} · Tools: ${count(stats.toolCalls)}${elapsed?' · '+elapsed:''} · Input tokens: ${inTok} · Output tokens: ${outTok} · Foreground reviewed: ${count(stats.reviewedWrites)} · Background: +${count(stats.added)} / ${count(stats.observed)} obs / ${count(stats.feedbacks)} fb / ${count(stats.relations)} rel`,
 );
}

/** Task-level batch report; no per-domain split or automatic retry controls. */
export function BulkReport({job,t,unknown=false}){
 const [issuesOnly,setIssuesOnly]=useState(false);
 if(!job||!Array.isArray(job.tasks))return null;
 const issueTasks=job.tasks.filter(task=>task.state==='failed'||task.state==='interrupted');
 const rows=issuesOnly&&issueTasks.length?issueTasks:job.tasks;
 const running=job.state==='running';
 const state=unknown?t('进度待确认','Status unknown'):running?t('正在批量提炼','Extracting'):job.state==='interrupted'?t('批量提炼已中断','Batch interrupted'):t('批量提炼已结束','Batch finished');
 const turns=count(job.totalTurns),done=count(job.processedTurns);
 return h('section',{className:'mp-bulk-report','aria-label':t('批量任务报告','Bulk task report')},
  h('div',{role:'status',className:'mp-history-job'},
   running&&!unknown?h('span',{className:'mp-history-spinner','aria-hidden':true}):null,
   h('strong',null,state),turns?t(`轮次进度 ${done}/${turns}`,`Turns ${done}/${turns}`):null,
   t(`任务进度 ${job.processedTasks}/${job.totalTasks}${running?'（预计）':''}`,`Tasks ${job.processedTasks}/${job.totalTasks}${running?' (estimated)':''}`)),
  turns?h('progress',{value:done,max:turns,'aria-label':t('轮次进度','Turn progress'),style:{width:'100%',accentColor:'var(--mp-accent)'}}):null,
  h('div',{className:'mp-bulk-metrics'},
   job.succeededTasks?h('span',null,t(`成功 ${job.succeededTasks} 个任务`,`Succeeded tasks: ${job.succeededTasks}`)):null,
   job.failedTasks?h('span',{'data-result':'failed'},t(`失败 ${job.failedTasks} 个任务`,`Failed tasks: ${job.failedTasks}`)):null,
   job.interruptedTasks?h('span',{'data-result':'failed'},t(`中断 ${job.interruptedTasks} 个任务`,`Interrupted tasks: ${job.interruptedTasks}`)):null,
   job.skippedTurns?h('span',null,t(`跳过 ${job.skippedTurns} 轮`,`Skipped turns: ${job.skippedTurns}`)):null,
   count(job.skippedSessions)>0?h('span',null,t(`跳过会话 ${count(job.skippedSessions)}`,`Skipped sessions: ${count(job.skippedSessions)}`)):null),
  !running&&(issueTasks.length||job.state==='interrupted')?h('p',{className:'mp-muted'},t('下次启动批量提炼时会重试符合条件的失败和中断轮次。','The next batch will retry eligible failed and interrupted turns.')):null,
  job.tasks.length?h('details',{className:'mp-bulk-details',open:issueTasks.length>0},
   h('summary',null,t('任务明细','Task details')),
   h('p',{className:'mp-muted'},t('仅保留当前运行期最近一次批量任务；完整历史请在「提炼状态」页签查看。','Shows the latest bulk job in this runtime. View persistent history in the Review status tab.')),
   issueTasks.length?h('label',{className:'mp-confirm'},
    h('input',{type:'checkbox',checked:issuesOnly,onChange:event=>setIssuesOnly(event.target.checked)}),
    t('只看失败或中断任务','Only failed or interrupted tasks')):null,
   h('ol',{className:'mp-bulk-lines'},...rows.map((task,index)=>{
    const reason=reasonText(task.reason,t);
    const sync=syncText(task.remoteSummary,t);
    const statsLine=taskStatsLine(task.stats,t);
    return h('li',{key:task.taskId??index},
     h('strong',{className:'mp-badge','data-tone':task.state==='failed'||task.state==='interrupted'?'warning':undefined},taskStateLabel(task,t)),' ',
     h('code',null,task.sessionId??task.taskId),' ',
     Array.isArray(task.turns)?h('span',null,t(`轮次 ${task.turns.join(', ')}`,`Turns ${task.turns.join(', ')}`)):null,
     statsLine?h('p',{className:'mp-muted'},statsLine):null,
     sync?h('p',{className:'mp-muted'},t(`团队同步：${sync}`,`Team sync: ${sync}`)):null,
     reason?h('p',{className:'mp-bulk-reason'},t(`原因：${reason}`,`Reason: ${reason}`)):null);
   }))):null);
}
