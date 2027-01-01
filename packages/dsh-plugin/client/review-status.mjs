import {createElement as h,useEffect,useRef,useState} from 'react';

const pageSize=20;
const taskStates=new Set(['running','succeeded','failed','interrupted']);
const uint=value=>Number.isSafeInteger(value)&&value>=0;
const validCursor=value=>typeof value==='string'&&value.length>0&&value.length<=4096;
const safeCode=value=>typeof value==='string'&&/^[a-z0-9_.-]{1,64}$/iu.test(value)?value:'';

const reasonLabels={
 timeout:['超时','Timed out'],
 foreground:['前台会话恢复或打断','Interrupted by foreground activity'],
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
 return (s.added??0)+(s.observed??0)+(s.feedbacks??0)+(s.relations??0)===0;
}

function stateLabel(task,t){
 if(task.state==='running')return t('运行中','Running');
 if(task.state==='failed')return t('失败','Failed');
 if(task.state==='interrupted')return t('已中断','Interrupted');
 if(isEmptySuccess(task))return t('已完成（空结果 / 无需新增）','Succeeded (empty — no new cards)');
 return t('已完成','Succeeded');
}

function triggerLabel(trigger,t){
 if(trigger==='auto')return t('自动','Auto');
 if(trigger==='manual')return t('手动','Manual');
 if(trigger==='bulk')return t('批量','Bulk');
 return '';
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

function formatStatsLine(stats,t){
 if(!stats||typeof stats!=='object')return '';
 const elapsed=durationText(stats.elapsedMs);
 const inTok=tokenText(stats.inputTokens,t);
 const outTok=tokenText(stats.outputTokens,t);
 return t(
  `模型调用 ${uint(stats.modelCalls)?stats.modelCalls:0} · 工具调用 ${uint(stats.toolCalls)?stats.toolCalls:0}${elapsed?' · 耗时 '+elapsed:''} · 输入 Token ${inTok} · 输出 Token ${outTok} · 已提炼前台写入 ${uint(stats.reviewedWrites)?stats.reviewedWrites:0} · 后台写入：新增 ${uint(stats.added)?stats.added:0} / 观察 ${uint(stats.observed)?stats.observed:0} / 评价 ${uint(stats.feedbacks)?stats.feedbacks:0} / 关系 ${uint(stats.relations)?stats.relations:0}`,
  `Model calls: ${uint(stats.modelCalls)?stats.modelCalls:0} · Tool calls: ${uint(stats.toolCalls)?stats.toolCalls:0}${elapsed?' · Duration: '+elapsed:''} · Input tokens: ${inTok} · Output tokens: ${outTok} · Foreground writes reviewed: ${uint(stats.reviewedWrites)?stats.reviewedWrites:0} · Background writes: +${uint(stats.added)?stats.added:0} added / ${uint(stats.observed)?stats.observed:0} observed / ${uint(stats.feedbacks)?stats.feedbacks:0} feedbacks / ${uint(stats.relations)?stats.relations:0} relations`,
 );
}

export function ReviewStatus({rpc,t,date,workspaceId,sessionId}){
 const [view,setView]=useState(null),[busy,setBusy]=useState(true),[error,setError]=useState(''),[stateFilter,setStateFilter]=useState('');
 const epoch=useRef(null);
 useEffect(()=>{
  const scope={rpc,workspaceId,sessionId,state:stateFilter,request:null,timer:null};epoch.current=scope;
  void load(scope);
  return ()=>{epoch.current=null;scope.request?.abort();clearTimeout(scope.timer);};
 },[rpc,workspaceId,sessionId,stateFilter]);
 async function load(scope,cursor,poll=false){
  if(!scope||epoch.current!==scope)return;
  scope.request?.abort();clearTimeout(scope.timer);
  const controller=new AbortController();scope.request=controller;let nextError='';
  const active=()=>epoch.current===scope&&scope.request===controller&&!controller.signal.aborted;
  if(!poll){setView(null);setBusy(true);setError('');}
  try{
   const filter={limit:pageSize,...(scope.workspaceId&&{workspaceId:scope.workspaceId}),...(scope.sessionId&&{sessionId:scope.sessionId}),...(scope.state&&taskStates.has(scope.state)&&{state:scope.state}),...(validCursor(cursor)&&{cursor})};
   const result=await rpc('review-status',filter,controller.signal);
   if(!active())return;
   if(result?.ok!==true){
    const code=result?.error?.code;
    nextError=code==='forbidden'?'owner':code==='feature_unavailable'?'feature_unavailable':'unavailable';
    setView(null);setError(nextError);return;
   }
   const value=result.value;
   if(!Array.isArray(value?.items)||!(value.nextCursor===null||value.nextCursor===undefined||validCursor(value.nextCursor)))throw Error('Invalid task page');
   const items=value.items.slice(0,pageSize).filter(row=>typeof row?.taskId==='string'&&taskStates.has(row.state));
   const nextCursor=validCursor(value.nextCursor)?value.nextCursor:null;
   setView({scope,items,nextCursor,cursor:cursor??null});setError('');
  }catch{if(active()){nextError='unavailable';setView(null);setError(nextError);}}
  finally{
   if(active()){
    setBusy(false);
    if(nextError!=='feature_unavailable'&&!cursor)scope.timer=setTimeout(()=>void load(scope,undefined,true),5000);
   }
  }
 }
 const page=view?.scope===epoch.current&&view?.scope?.rpc===rpc&&view?.scope?.workspaceId===workspaceId&&view?.scope?.sessionId===sessionId&&view?.scope?.state===stateFilter?view:null;
 const filterLabel=t('任务状态筛选','Task state filter');
 return h('section',{className:'mp-workbench mp-review-status','aria-label':t('提炼状态','Review status'),'aria-busy':busy},
  h('header',null,h('h2',null,t('提炼状态','Review status')),
   h('p',{className:'mp-muted'},t('下次启动批量提炼时会重试符合条件的失败和中断轮次。要逐轮选择，请进入「历史提炼 → 会话历史」。','The next batch retries eligible failed and interrupted turns. For individual turns, open History distillation → Session history.'))),
  h('div',{className:'mp-history-controls'},
   h('label',{className:'mp-history-select'},filterLabel,
    h('select',{'aria-label':filterLabel,value:stateFilter,onChange:event=>setStateFilter(event.target.value)},
     h('option',{value:''},t('全部状态','All states')),
     h('option',{value:'running'},t('运行中','Running')),
     h('option',{value:'succeeded'},t('已完成','Succeeded')),
     h('option',{value:'failed'},t('失败','Failed')),
     h('option',{value:'interrupted'},t('已中断','Interrupted')))),
   h('button',{type:'button',className:'mp-button',disabled:busy,onClick:()=>load(epoch.current)},t('刷新最新状态','Refresh latest status'))),
  error?h('p',{className:'mp-callout','data-tone':'error',role:'alert'},error==='owner'?t('只有本机所有者可以查看提炼状态。','Only the local owner can read review status.'):error==='feature_unavailable'?t('提炼状态功能暂不可用（提炼模块未启用或未挂载）。','Review status is currently unavailable (feature unavailable).'):t('提炼状态不可用。','Review status is unavailable.')):null,
  page?h('div',null,
   page.items.length?h('ol',{className:'mp-review-rows'},...page.items.map(task=>{
    const trig=triggerLabel(task.trigger,t);
    const reason=reasonText(task.reason,t);
    const sync=syncText(task.remoteSummary,t);
    const statsLine=formatStatsLine(task.stats,t);
    return h('li',{key:task.taskId},
     h('strong',{className:'mp-badge','data-tone':task.state==='failed'||task.state==='interrupted'?'warning':undefined},stateLabel(task,t)),' ',
     trig?h('span',{className:'mp-badge'},trig):null,
     trig?' ':null,
     task.redo===true?h('span',{className:'mp-badge','data-tone':'warning'},t('重做','Redo')):null,
     task.redo===true?' ':null,
     h('code',null,task.sessionId??task.taskId),
     uint(task.startedAt)?h('small',{className:'mp-muted'},' · ',date(task.startedAt)):null,
     Array.isArray(task.selection?.turns)?h('p',null,t(`轮次：${task.selection.turns.map(x=>x.turn).join(', ')}`,`Turns: ${task.selection.turns.map(x=>x.turn).join(', ')}`)):null,
     statsLine?h('p',{className:'mp-muted'},statsLine):null,
     sync?h('p',{className:'mp-muted'},t(`团队同步：${sync}`,`Team sync: ${sync}`)):null,
     reason?h('p',{className:'mp-muted'},t(`原因：${reason}`,`Reason: ${reason}`)):null);
   })):
    h('p',{className:'mp-muted'},t('暂无提炼任务记录。','No review tasks on this page.')),
   page.nextCursor?h('button',{type:'button',className:'mp-button',disabled:busy,onClick:()=>load(page.scope,page.nextCursor)},t('下一页','Next page')):null):null);
}
