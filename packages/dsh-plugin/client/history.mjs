import {createElement as h,useEffect,useRef,useState} from 'react';
import {BulkReport} from './bulk-report.mjs';

const historyPresentation=new WeakMap();
export function hasHistoryPresentation(rpc){return historyPresentation.has(rpc);}
export function setHistoryPresentation(rpc,value){historyPresentation.set(rpc,value);}
export function clearHistoryPresentation(rpc){historyPresentation.delete(rpc);}

const sessionLimit=10,turnLimit=10;
const cursorOf=value=>typeof value==='string'&&value.length>0&&value.length<=1024?value:null;
const uint=value=>Number.isSafeInteger(value)&&value>=0;
const safeCode=value=>typeof value==='string'&&/^[a-z0-9_.-]{1,64}$/iu.test(value)?value:'';
const turnKey=({turn,startSeq,throughSeq})=>`${turn}:${startSeq??''}:${throughSeq}`;
const countsOf=(value,keys)=>keys.every(key=>uint(value?.[key]))?Object.fromEntries(keys.map(key=>[key,value[key]])):null;

const turnStateLabels={
 unreviewed:['待提炼','Pending'],
 running:['提炼中','Running'],
 succeeded:['已提炼','Extracted'],
 failed:['提炼失败','Failed'],
 interrupted:['已中断','Interrupted'],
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

function turnStateLabel(state,t){
 const pair=Object.hasOwn(turnStateLabels,state)?turnStateLabels[state]:turnStateLabels.unreviewed;
 return t(pair[0],pair[1]);
}

function syncText(remoteSummary,t){
 if(!remoteSummary||typeof remoteSummary.state!=='string')return '';
 const pair=Object.hasOwn(syncLabels,remoteSummary.state)?syncLabels[remoteSummary.state]:syncLabels.unknown;
 return t(pair[0],pair[1]);
}

function taskOutcomeText(task,remoteSummary,t){
 const label=task.state==='running'?t('运行中','Running')
  :task.state==='failed'?t('失败','Failed')
  :task.state==='interrupted'?t('已中断','Interrupted')
  :isEmptySuccess(task)?t('已完成（空结果 / 无需新增）','Succeeded (empty — no new cards)')
  :t('已完成','Succeeded');
 const s=task.stats;
 const stats=s?t(
  `模型 ${uint(s.modelCalls)?s.modelCalls:0} 次 · 工具 ${uint(s.toolCalls)?s.toolCalls:0} 次${durationText(s.elapsedMs)?' · '+durationText(s.elapsedMs):''} · 输入 Token ${tokenText(s.inputTokens,t)} · 输出 Token ${tokenText(s.outputTokens,t)} · 前台写入 ${uint(s.reviewedWrites)?s.reviewedWrites:0} · 后台：新增 ${uint(s.added)?s.added:0} / 观察 ${uint(s.observed)?s.observed:0} / 评价 ${uint(s.feedbacks)?s.feedbacks:0} / 关系 ${uint(s.relations)?s.relations:0}`,
  `Model: ${uint(s.modelCalls)?s.modelCalls:0} · Tools: ${uint(s.toolCalls)?s.toolCalls:0}${durationText(s.elapsedMs)?' · '+durationText(s.elapsedMs):''} · Input tokens: ${tokenText(s.inputTokens,t)} · Output tokens: ${tokenText(s.outputTokens,t)} · Foreground reviewed: ${uint(s.reviewedWrites)?s.reviewedWrites:0} · Background: +${uint(s.added)?s.added:0} / ${uint(s.observed)?s.observed:0} obs / ${uint(s.feedbacks)?s.feedbacks:0} fb / ${uint(s.relations)?s.relations:0} rel`,
 ):'';
 const sync=syncText(remoteSummary,t);
 const reason=safeCode(task.reason);
 return [label,stats,sync?t(`团队同步：${sync}`,`Team sync: ${sync}`):'',reason?t(`原因：${reason}`,`Reason: ${reason}`):''].filter(Boolean).join(' · ');
}

async function callHistory(rpc,endpoint,payload,signal){
 signal.throwIfAborted();
 const response=await rpc(endpoint,payload,signal);
 signal.throwIfAborted();
 if(response?.ok!==true){
  const code=response?.error?.code;
  throw Object.assign(new Error('History unavailable'),{code});
 }
 return response.value;
}

function createHistorySelection(rpc,workspace){
 const controller=new AbortController(),{signal}=controller,{key:workspaceKey}=workspace;
 return {workspace,rpc,controller,management:{
  read:(operation,input)=>callHistory(rpc,'history-read',{workspaceKey,operation,input},signal),
  mutate:(operation,input,{expectedRevision,confirmed})=>callHistory(rpc,'history-write',{workspaceKey,operation,input,expectedRevision,confirmed},signal),
 }};
}

function workspaceContextNote(workspace,t){
 const meta=[];
 if(typeof workspace?.projectId==='string'&&workspace.projectId.trim())meta.push(t(`绑定项目：${workspace.projectId}`,`Bound project: ${workspace.projectId}`));
 if(typeof workspace?.contributeRemote==='boolean')meta.push(workspace.contributeRemote?t('团队同步开关：开启','Team sync setting: on'):t('团队同步开关：关闭','Team sync setting: off'));
 return meta.join(' · ');
}

export function HistoryWorkspacePage({rpc,refreshKey,t,date,onApplied}){
 const [catalog,setCatalog]=useState(null),[selection,setSelection]=useState(null),current=useRef(null);
 const reset=()=>{current.current?.controller.abort();current.current=null;};
 useEffect(()=>{
  if(typeof rpc!=='function')return;
  const controller=new AbortController(),{signal}=controller;
  setCatalog(null);setSelection(null);
  (async()=>{
   try{
    const {workspaces}=await callHistory(rpc,'history-workspaces',{},signal);
    if(!Array.isArray(workspaces))throw Error('Invalid directory catalog');
    const keys=new Set();
    for(const row of workspaces){
     if(typeof row?.key!=='string'||!row.key||keys.has(row.key)||typeof row.writable!=='boolean')throw Error('Invalid directory row');
     keys.add(row.key);
    }
    if(signal.aborted)return;
    const key=historyPresentation.get(rpc),workspace=workspaces.find(row=>row.key===key);
    if(historyPresentation.has(rpc))historyPresentation.set(rpc,workspace?.key??null);
    setCatalog({rpc,workspaces});
    if(workspace)selectWorkspace(workspace);
   }catch(error){if(!signal.aborted){
    historyPresentation.delete(rpc);
    const kind=error?.code==='forbidden'||error?.code==='history_owner_required'?'owner':error?.code==='feature_unavailable'?'feature_unavailable':'unavailable';
    setCatalog({rpc,error:kind});
   }}
  })();
  return()=>{controller.abort();reset();};
 },[rpc]);
 const available=typeof rpc==='function',matching=catalog?.rpc===rpc?catalog:null;
 const shown=selection?.rpc===rpc?selection:null;
 function selectWorkspace(workspace){
  reset();
  current.current=workspace?createHistorySelection(rpc,workspace):null;
  setSelection(current.current);
 }
 const choose=key=>{
  if(current.current?.workspace.key===key)return;
  const workspace=matching?.workspaces?.find(row=>row.key===key);
  if(historyPresentation.has(rpc))historyPresentation.set(rpc,workspace?.key??null);
  selectWorkspace(workspace);
 };
 const label=t('历史工作空间','History workspace');
 const note=(copy,role)=>h('p',{className:'mp-muted',role},copy);
 const unavailable=t('历史不可用。请确认已启用本地历史。','History is unavailable. Check whether local history is enabled.');
 const featureUnavailable=t('历史提炼功能暂不可用（提炼模块未启用或未挂载）。','History distillation is currently unavailable (feature unavailable).');
 if(!available)return note(unavailable);
 if(!matching)return note(t('正在读取历史工作空间…','Loading history workspaces…'),'status');
 if(matching.error)return note(matching.error==='owner'?t('只有本机所有者可以访问历史。','Only the local owner can access history.'):matching.error==='feature_unavailable'?featureUnavailable:unavailable,'alert');
 if(!matching.workspaces.length)return note(t('没有可用的工作空间，请先在 DSH 添加工作空间。','No registered workspaces are available.'));
 const contextInfo=shown?workspaceContextNote(shown.workspace,t):'';
 return h('div',null,
  h('label',{className:'mp-workspace-picker'},label,h('select',{'aria-label':label,value:shown?.workspace.key??'',onChange:event=>choose(event.target.value)},
   h('option',{value:''},t('请选择工作空间','Choose a workspace')),...matching.workspaces.map(({key,title})=>h('option',{key,value:key},title?`${title} · ${key}`:key)))),
  shown?.workspace.empty?note(t('此工作空间暂无可提炼的会话。','No eligible sessions in this workspace.'),'status'):shown?h('div',{key:shown.workspace.key},
   h('p',{className:'mp-muted'},t('选定工作空间：','Selected workspace:'),' ',h('code',null,shown.workspace.key),contextInfo?' · '+contextInfo:null),
   h('p',{className:'mp-muted'},t('以上项目信息仅作上下文参考；每张卡片的 shareScope 由模型独立判定，手动或批量提炼不会覆盖。','Project metadata above is context only; per-card shareScope is decided by the model and is not overridden by manual or bulk review.')),
   !shown.workspace.writable?note(t('只读：可浏览此工作空间的历史，但不能提交提炼。','Read only: you can browse history for this workspace but cannot submit review.')):null,
   h(HistoryOverview,{management:shown.management,workspace:shown.workspace,refreshKey,writable:shown.workspace.writable,t,date,onApplied:()=>{
    if(current.current===shown)onApplied?.();
   }})):
   note(t('选择已登记的工作空间，查看可提炼的会话。','Choose a registered workspace to view eligible sessions.')));
}

export function HistoryOverview({management,workspace,refreshKey,writable,t,date,onApplied}){
 const [page,setPage]=useState(null),[job,setJob]=useState(undefined),[busy,setBusy]=useState(false),[warning,setWarning]=useState('');
 const [confirmedBulk,setConfirmedBulk]=useState(false);
 const [status,setStatus]=useState('all');
 const currentStatus=useRef('all');
 const scope=useRef(null),coverageTicket=useRef(0),jobTicket=useRef(0),writing=useRef(false),currentJob=useRef(undefined),unknown=useRef(false);
 const errorText=t('无法读取历史提炼进度，请刷新重试。','Could not read history review progress. Refresh to try again.');
 const featureUnavailable=t('历史提炼功能暂不可用（提炼模块未启用或未挂载）。','History distillation is currently unavailable (feature unavailable).');
 const uncertain=t('未能确认批量请求结果，任务可能已启动；启动新批次前请先刷新进度。','Could not confirm the bulk request. A job may already have started; refresh progress before starting another batch.');
 const canRead=()=>scope.current?.management===management;
 async function readCoverage(cursor){
   const filter=currentStatus.current;
  const context=scope.current;if(!canRead())return;
  const ticket=++coverageTicket.current;
  const live=()=>scope.current===context&&ticket===coverageTicket.current;
  setPage(null);setConfirmedBulk(false);
  try{
   const {revision,value}=await management.read('history-coverage',{limit:sessionLimit,...(cursor&&{cursor}),...(filter!=='all'&&{status:filter})});
   if(typeof revision!=='string'||!revision||!countsOf(value?.totals,['unclaimed','succeeded','failed','interrupted','running','unneeded','excluded','unavailableSessions'])||!Array.isArray(value?.sessions))throw Error('Invalid coverage');
   if(!live())return;
   setPage({...value,revision,context,nextCursor:cursorOf(value.nextCursor),sessions:value.sessions.filter(row=>typeof row?.sessionId==='string'&&countsOf(row,['unclaimed','succeeded','failed','interrupted','running','unneeded','excluded'])).slice(0,sessionLimit)});
  }catch(error){if(live())setWarning(error?.code==='feature_unavailable'?featureUnavailable:errorText);}
 }
 async function readJob({recover=false,priorId}={}){
  const context=scope.current;if(!canRead())return;
  const ticket=++jobTicket.current;const live=()=>scope.current===context&&ticket===jobTicket.current;
  try{
   const {value}=await management.read('history-bulk-status',{});
   if(value!==null&&(!['running','completed','interrupted'].includes(value?.state)||typeof value?.jobId!=='string'||!countsOf(value,['totalTasks','processedTasks','succeededTasks','failedTasks','interruptedTasks','skippedSessions'])||!Array.isArray(value.tasks)))throw Error('Invalid job');
   if(!live())return;
   const previous=currentJob.current;currentJob.current=value;setJob(value);
   if(recover||value&&value.jobId!==priorId){if(unknown.current)setWarning('');unknown.current=false;}
   if(previous?.state==='running'&&value?.state!=='running'){
    void readCoverage();
    if(value?.succeededTasks>0)onApplied?.();
    if(value===null){unknown.current=true;setWarning(uncertain);}
   }
  }catch(error){if(live()){if(error?.code==='feature_unavailable')setWarning(featureUnavailable);else{unknown.current=true;setWarning(uncertain);}}}
 }
 useEffect(()=>{
  scope.current={management};currentJob.current=undefined;setJob(undefined);setWarning('');setConfirmedBulk(false);
  void readCoverage();void readJob();
  return()=>{scope.current=null;};
 },[management,refreshKey]);
 useEffect(()=>{
  if(job?.state!=='running')return;
  const timer=setTimeout(()=>void readJob(),1200);
  return()=>clearTimeout(timer);
 },[job,management,refreshKey]);
 const visible=page?.context===scope.current?page:null;
 const running=job?.state==='running';
 const eligible=visible?visible.totals.unclaimed+visible.totals.failed+visible.totals.interrupted:0;
 const canStart=writable&&confirmedBulk&&!busy&&!running&&job!==undefined&&!unknown.current&&eligible>0;
 async function refresh(){setWarning('');await Promise.all([readCoverage(),readJob({recover:true})]);}
 async function start(){
  if(!canStart||!canRead()||writing.current||unknown.current||currentJob.current?.state==='running')return;
  const context=scope.current,priorId=currentJob.current?.jobId;writing.current=true;setBusy(true);setConfirmedBulk(false);setWarning('');++jobTicket.current;
  try{
   const {value}=await management.mutate('history-bulk-start',{},{expectedRevision:visible.revision,confirmed:true});
   if(typeof value?.jobId!=='string'||!value.jobId)throw Error('Missing job receipt');
   if(scope.current){
    if(currentJob.current?.jobId!==value.jobId){
     ++jobTicket.current;currentJob.current=value;setJob(value);
    }
    unknown.current=false;
    if(value.state!=='running'){void readCoverage();if(value.succeededTasks>0)onApplied?.();}
   }
  }catch(error){
   if(!scope.current)return;
   if(error?.code==='feature_unavailable'){setWarning(featureUnavailable);return;}
   if(['model_unavailable','model_changed','invalid_max_tokens','stale_fence','revision_conflict','write_disabled','workspace_excluded'].includes(error?.code)){
    setWarning(`${t('本批未启动','Batch not started')} · ${error.code}`);
    if(error.code==='revision_conflict')void readCoverage();
    return;
   }
   unknown.current=true;setWarning(uncertain);if(scope.current===context)await readJob({priorId});
  }finally{writing.current=false;if(scope.current)setBusy(false);}
 }
 const counts=row=>['unclaimed','running','succeeded','failed','interrupted'].filter(key=>row[key]>0)
  .map(key=>`${turnStateLabel(key==='unclaimed'?'unreviewed':key,t)} ${row[key]}${t(' 轮','')}`).join(' · ');
 const exclusions=row=>{
  const labels=[];
  const skipped=row.unneeded+row.excluded;
  if(skipped>0){
   const reasons=row.blockedReasons;
   const breakdown=[
    [reasons?.omitted,n=>t(`原文缺失或不完整 ${n} 轮`,`${n} turns with missing or incomplete text`)],
    [reasons?.secret,n=>t(`含敏感内容 ${n} 轮`,`${n} turns with sensitive content`)],
    [reasons?.tooLarge,n=>t(`超出大小限制 ${n} 轮`,`${n} turns over size limits`)],
   ].filter(([n])=>uint(n)&&n>0).map(([n,label])=>label(n));
   labels.push(t(`无需提炼 ${skipped} 轮`,`${skipped} turns need no extraction`)+
    (breakdown.length?t(`（${breakdown.join('、')}）`,` (${breakdown.join(', ')})`):''));
  }
  return labels;
 };
 const totalsNotes=visible?exclusions(visible.totals):[];
 if(visible?.totals.unavailableSessions){
  const n=visible.totals.unavailableSessions;
  totalsNotes.push(t(`无法读取 ${n} 个会话`,`${n} sessions unavailable`));
 }
 const contextInfo=workspaceContextNote(workspace??visible?.workspace,t);
 const bulkConfirmLabel=t('确认批量提炼','Confirm bulk extraction');
 const refreshButton=h('button',{type:'button',className:'mp-button',disabled:busy,onClick:refresh},t('刷新进度','Refresh progress'));
 return h('section',{className:'mp-workbench mp-history-overview','aria-label':t('历史提炼','History distillation')},
  h('h2',null,t('历史提炼','History distillation')),
  contextInfo?h('p',{className:'mp-muted'},contextInfo):null,
  warning?h('p',{className:'mp-callout','data-tone':'error',role:'alert'},warning):null,
  visible?h('div',{className:'mp-history-results'},
   running?h('small',{className:'mp-muted'},t('最近一次统计 · 批次结束后更新','Last snapshot · updates when the batch ends')):null,
   h('p',{className:'mp-history-total',role:'status'},counts(visible.totals)||t('没有可提炼的轮次','No eligible turns')),
   totalsNotes.length?h('p',{className:'mp-muted'},totalsNotes.join(' · ')):null):null,
  h('p',{className:'mp-muted'},t('批量提炼包含待提炼、失败和中断的轮次。按会话分组，每个任务可包含多轮，任务数随上下文大小调整。','Each batch includes pending, failed and interrupted turns. Tasks group turns within one session and may split to fit the context budget.')),
  writable?h('div',{className:'mp-history-controls'},
   h('label',{className:'mp-confirm'},
    h('input',{type:'checkbox','aria-label':bulkConfirmLabel,checked:confirmedBulk,disabled:busy||running||!eligible,onChange:event=>setConfirmedBulk(event.target.checked)}),
    t(`确认提炼本工作区符合条件的全部 ${eligible} 轮`,`Extract all ${eligible} turns eligible in this workspace`)),
   h('button',{type:'button',className:'mp-button mp-primary',disabled:!canStart,onClick:start},t('开始批量提炼','Start bulk extraction')),
   refreshButton):h('div',{className:'mp-history-controls'},refreshButton),
  job?h(BulkReport,{key:job.jobId,job,t,unknown:unknown.current}):null,
  h(HistoryPanel,{management,refreshKey,writable,t,date,onApplied:async()=>{await readCoverage();onApplied?.();}}),
  visible?h('div',{className:'mp-history-results'},
   h('h3',null,t('会话概览','Session overview')),
   h('div',{className:'mp-filters',role:'group','aria-label':t('筛选会话，不影响批量范围','Filter sessions without changing batch scope')},
    ...[['all','全部','All'],['pending','待提炼','Pending'],['retry','失败或中断','Failed or interrupted'],['running','提炼中','Running'],['succeeded','已提炼','Extracted'],['unneeded','无需提炼','Not needed']].map(([key,zh,en])=>
     h('button',{key,type:'button',className:'mp-button','aria-pressed':status===key,disabled:busy,onClick:()=>{currentStatus.current=key;setStatus(key);void readCoverage();}},t(zh,en)))),
   visible.sessions.length?h('ul',{className:'mp-history-sessions'},...visible.sessions.map(row=>h('li',{key:row.sessionId},
    h('strong',null,typeof row.title==='string'&&row.title.trim()?row.title:t('未命名会话','Untitled session')),date(row.createdAt)?h('small',{className:'mp-muted'},date(row.createdAt)):null,
     row.incognito?h('span',{className:'mp-badge'},t('🔒 无痕模式 · 不参与提炼','🔒 Incognito · Excluded from review')):
     row.unavailable?h('span',{className:'mp-muted'},t('无法读取会话','Session unavailable')):h('span',null,[counts(row),...exclusions(row)].filter(Boolean).join(' · '))))):
     h('p',{className:'mp-muted'},t('没有符合条件的会话。','No matching sessions.')),
   visible.nextCursor?h('button',{type:'button',className:'mp-button',onClick:()=>readCoverage(visible.nextCursor)},t('下一页','Next page')):null):
   !warning?h('p',{role:'status',className:'mp-muted'},t('正在统计会话轮次…','Counting session turns…')):null);
}

function HistoryMessages({turn,t}){
 const messages=Array.isArray(turn.original?.messages)?turn.original.messages.filter(m=>m?.role==='user'||m?.role==='assistant'):[];
 let budget=2000,clipped=messages.length>8;
 const excerpts=[];
 for(const message of messages.slice(0,8)){
  const raw=Array.isArray(message.blocks)?message.blocks.filter(block=>typeof block==='string').join('\n'):'';
  if(!raw)continue;
  const text=raw.slice(0,Math.min(480,budget));budget-=text.length;clipped||=text.length<raw.length;
  if(text)excerpts.push(h('div',{className:'mp-history-message',key:`${message.role}:${message.seq}`},h('strong',null,message.role==='user'?t('用户','User'):t('助手','Assistant')),h('p',null,text,text.length<raw.length?'…':'')));
 }
 return h('div',{className:'mp-history-messages'},...excerpts,
  !excerpts.length?h('p',{className:'mp-muted'},t('没有可显示的原文。','No original text to display.')):null,
  clipped?h('p',{className:'mp-muted'},t('预览已截短；选择涵盖该轮完整记录。','Preview shortened; selection covers the whole turn.')):null);
}

export function HistoryPanel({management,refreshKey,writable,t,date,onApplied}){
 const [open,setOpen]=useState(false),[list,setList]=useState(null),[sessionId,setSessionId]=useState(''),[preview,setPreview]=useState(null);
 const [selection,setSelection]=useState([]),[redo,setRedo]=useState(false),[confirmed,setConfirmed]=useState(false);
 const [filter,setFilter]=useState('all');
 const [loading,setLoading]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[outcome,setOutcome]=useState(null);
 const mounted=useRef(true),panelOpen=useRef(false),readTicket=useRef(0),openTicket=useRef(0),writing=useRef(false);
 const current=useRef(null);current.current={management,refreshKey};
 const currentScope=()=>current.current.management===management&&current.current.refreshKey===refreshKey;
 const clearPreview=()=>{setPreview(null);setSelection([]);setRedo(false);setConfirmed(false);};
 const unavailable=t('此工作空间的会话历史不可用。请确认已启用历史提炼且工作空间仍可访问。','History is unavailable in this workspace. Check whether session history is enabled and this workspace is still accessible.');
 const featureUnavailable=t('历史提炼功能暂不可用（提炼模块未启用或未挂载）。','History distillation is currently unavailable (feature unavailable).');
 const previewError=t('无法预览此会话或页面。请选择其他会话，或重新预览。','This session or page could not be previewed. Choose another session or preview again.');
 const stale=t('预览已变更或失效，请重新预览并确认选中的轮次。','The preview changed or expired. Preview again and confirm the selected turns.');
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
 useEffect(()=>{
  setList(null);setSessionId('');clearPreview();setLoading('');setError('');
  return()=>{readTicket.current++;};
 },[management,refreshKey]);

 async function loadList(cursor){
  if(!panelOpen.current||!currentScope()||writing.current)return;
  const ticket=++readTicket.current;const live=()=>mounted.current&&currentScope()&&ticket===readTicket.current;
  setLoading('list');setError('');setList(null);setSessionId('');clearPreview();
  try{
   const {value}=await management.read('history-coverage',{limit:sessionLimit,...(cursor&&{cursor})});
   if(!Array.isArray(value?.sessions))throw new Error('Invalid history list');
   if(live())setList({sessions:value.sessions.slice(0,sessionLimit).filter(s=>typeof s?.sessionId==='string'&&s.sessionId.length>0&&!s.unavailable),nextCursor:cursorOf(value.nextCursor),management,refreshKey});
  }catch(reason){if(live())setError(reason?.code==='feature_unavailable'?featureUnavailable:unavailable);}
  finally{if(live())setLoading('');}
 }
 async function loadPreview(id,cursor){
  if(!panelOpen.current||!currentScope()||writing.current)return;
  const ticket=++readTicket.current;const live=()=>mounted.current&&currentScope()&&ticket===readTicket.current;
  if(id!==sessionId)setFilter('all');
   setSessionId(id);clearPreview();setError('');setOutcome(null);
   if(!id||isPrivate(id)){setLoading('');return;}
   setLoading('preview');
  try{
   const {revision,value}=await management.read('history-preview',{sessionId:id,limit:turnLimit,...(cursor&&{cursor})});
   if(typeof revision!=='string'||!revision||!Array.isArray(value?.turns))throw new Error('Invalid history preview');
   if(live())setPreview({sessionId:id,revision,ticket,turns:value.turns.slice(0,turnLimit).filter(x=>uint(x?.turn)&&uint(x?.throughSeq)&&x.throughSeq>0),nextCursor:cursorOf(value.nextCursor),management,refreshKey});
  }catch(reason){if(live())setError(reason?.code==='feature_unavailable'?featureUnavailable:previewError);}
  finally{if(live())setLoading('');}
 }
 function toggle(event){
  const next=event.currentTarget.open;
  if(panelOpen.current===next)return;
  panelOpen.current=next;openTicket.current++;setOpen(next);
  if(next)return loadList();
  readTicket.current++;setList(null);setSessionId('');clearPreview();setLoading('');setError('');setOutcome(null);
 }
 const currentPage=page=>page&&page.management===management&&page.refreshKey===refreshKey?page:null;
  const sessions=currentPage(list);
  const isPrivate=id=>sessions?.sessions.some(s=>s.sessionId===id&&s.incognito);
  const incognito=isPrivate(sessionId),turnPage=incognito?null:currentPage(preview);
 const shownTurns=turnPage?.turns.filter(({taskState:state})=>filter==='all'||(filter==='retry'?['failed','interrupted'].includes(state):filter===state))??[];
 const selectedTurns=shownTurns.filter(turn=>turn.taskState!=='running'&&selection.includes(turnKey(turn)));
 const successful=selectedTurns.filter(turn=>turn.taskState==='succeeded');
 const needsRedo=successful.length>0;
 const canSubmit=!!(open&&writable&&turnPage?.sessionId===sessionId&&selectedTurns.length>=1&&selectedTurns.length<=turnLimit&&(!needsRedo||redo)&&confirmed&&!busy&&!loading);
 async function submit(){
  if(!canSubmit||!panelOpen.current||!currentScope()||writing.current||turnPage.ticket!==readTicket.current)return;
  readTicket.current++;
  const ticket=openTicket.current;const live=()=>mounted.current&&ticket===openTicket.current;
  writing.current=true;setBusy(true);setConfirmed(false);setOutcome(null);setError('');
  try{
   const turns=selectedTurns.map(turn=>({turn:turn.turn,...(uint(turn.startSeq)?{startSeq:turn.startSeq}:{}),throughSeq:turn.throughSeq}));
    const response=await management.mutate('history-distill',{sessionId,turns,redo:needsRedo&&redo},{expectedRevision:turnPage.revision,confirmed:true});
   if(live()){
    const task=response?.value?.task;
    clearPreview();
    if(task&&typeof task.taskId==='string'&&typeof task.state==='string'){
     setOutcome({task,remoteSummary:response?.value?.remoteSummary??null});
     if(currentScope())await onApplied?.();
    }else{
     setError(t('无法确认结果，写入可能已生效。请查看「提炼状态」并核对记忆，不要立即重试。','The result could not be confirmed; writes may have taken effect. Check Review status and saved memories before trying again.'));
    }
   }
  }catch(reason){
   if(live()){
    clearPreview();
    const code=reason?.code??reason?.message;
    if(code==='feature_unavailable'){setError(featureUnavailable);return;}
    const safe=safeCode(reason?.code);
    if(safe==='revision_conflict'||safe==='history_preview_stale'||safe==='history_session_unavailable'||safe==='history_turn_not_found'){
     setError(stale);return;
    }
    if(safe==='already_claimed'){
     setError(stale);return;
    }
    if(safe==='stale_fence'){
     setError(t('当前会话已有正在运行的提炼任务，请等待其结束后刷新重试。','Another review task is already running for this session. Refresh after it finishes.'));return;
    }
    setError(t('无法确认手动提炼是否完成，写入可能已生效。请先查看「提炼状态」并核对记忆。','Could not confirm the manual review outcome; writes may have taken effect. Check Review status and saved memories first.')+(safe?' · '+safe:''));
   }
  }finally{writing.current=false;if(mounted.current)setBusy(false);}
 }
 const button=(label,onClick,disabled=false,className='mp-button')=>h('button',{type:'button',className,disabled,onClick},label);
 const sessionLabel=t('历史会话','History session'),redoLabel=t('重新提炼已成功的轮次','Redo successful turns'),confirmLabel=t('确认手动提炼所选轮次','Confirm selected turns for manual review');
 return h('details',{className:'mp-details mp-history',open,onToggle:toggle},h('summary',null,t('会话历史','Session history')),
  open?h('div',{className:'mp-history-body'},
   h('p',{className:'mp-muted'},t('最多选择 10 轮进行一次手动提炼；每张卡片的 shareScope 由模型独立判定。','Select up to 10 turns for one manual review task. Per-card shareScope is decided by the model.')),
   !writable?h('p',{className:'mp-muted'},t('只读：可以预览，但不能提交提炼。','Read only: you can preview but cannot submit.')):null,
   error?h('p',{className:'mp-callout','data-tone':'error',role:'alert'},error):null,
   outcome?h('p',{className:'mp-callout',role:'status'},taskOutcomeText(outcome.task,outcome.remoteSummary,t)):null,
   loading?h('p',{className:'mp-muted',role:'status'},loading==='list'?t('正在读取会话…','Loading sessions…'):t('正在读取轮次…','Loading turns…')):null,
   h('div',{className:'mp-history-controls'},
    button(t('从第一页读取会话','Load sessions from first page'),()=>loadList(),busy||loading==='list'),
    sessions?.nextCursor?button(t('下一页会话','Next session page'),()=>loadList(sessions.nextCursor),busy||loading==='list'):null),
   sessions&&!sessions.sessions.length?h('p',{className:'mp-muted'},t('此页没有可预览的会话。','No sessions to preview on this page.')):null,
   sessions?.sessions.length?h('label',{className:'mp-history-select'},sessionLabel,h('select',{value:sessionId,'aria-label':sessionLabel,disabled:busy,onChange:e=>loadPreview(e.target.value)},
    h('option',{value:''},t('请选择会话','Choose a session')),...sessions.sessions.map(s=>h('option',{value:s.sessionId,key:s.sessionId},`${s.incognito?t('【无痕】','[Incognito] '):''}${typeof s.title==='string'&&s.title.trim()?s.title:t('未命名会话','Untitled session')}${date(s.createdAt)?' · '+date(s.createdAt):''}`)))):null,
   incognito?h('p',{className:'mp-callout',role:'status'},t('本会话为无痕模式，仅允许读取已有记忆，不会写入记忆，也不参与任何自动或手动提炼。','Incognito mode: read-only access to existing memories. This session cannot write memories and is excluded from automatic and manual review.')):
   sessions&&sessionId?h('div',{className:'mp-history-controls'},
    button(t('从第一页预览轮次','Preview turns from first page'),()=>loadPreview(sessionId),busy||loading==='preview'),
    turnPage?.nextCursor?button(t('下一页轮次','Next turn page'),()=>loadPreview(sessionId,turnPage.nextCursor),busy||loading==='preview'):null):null,
   turnPage?h('label',{className:'mp-history-select'},t('本页轮次状态','Turn status on this page'),
    h('select',{'aria-label':t('本页轮次状态','Turn status on this page'),value:filter,disabled:busy,onChange:e=>{setFilter(e.target.value);setSelection([]);setConfirmed(false);setRedo(false);}},
     ...['all','unreviewed','retry','running','succeeded'].map(key=>h('option',{key,value:key},key==='all'?t('全部','All'):key==='retry'?t('失败或中断','Failed or interrupted'):turnStateLabel(key,t))))):null,
   turnPage&&!shownTurns.length?h('p',{className:'mp-muted'},t('本页没有符合条件的轮次。','No matching turns on this page.')):null,
   shownTurns.length?h('ol',{className:'mp-history-turns'},...shownTurns.map(turn=>{
    const key=turnKey(turn),checked=selection.includes(key);
    const label=t(`选择第 ${turn.turn} 轮（截至事件 ${turn.throughSeq}）`,`Select turn ${turn.turn} through event ${turn.throughSeq}`);
    const state=typeof turn.taskState==='string'?turn.taskState:'unreviewed';
    const disabled=busy||state==='running'||(!checked&&selection.length>=turnLimit);
    return h('li',{key,className:'mp-history-turn'},
     writable?h('label',{className:'mp-history-turn-label'},
      h('input',{type:'checkbox','aria-label':label,disabled,checked,onChange:e=>{
       const next=e.target.checked;setSelection(old=>next?[...new Set([...old,key])].slice(0,turnLimit):old.filter(item=>item!==key));setConfirmed(false);setRedo(false);
      }}),label):h('h4',null,t(`第 ${turn.turn} 轮 · 截至事件 ${turn.throughSeq}`,`Turn ${turn.turn} · through event ${turn.throughSeq}`)),
     ' ',h('span',{className:'mp-badge','data-tone':state==='failed'||state==='interrupted'?'warning':undefined},turnStateLabel(state,t)),
     turn.priorState&&turn.priorState!==state?h('small',{className:'mp-muted'},' · ',t(`此前状态：${turnStateLabel(turn.priorState,t)}`,`Prior: ${turnStateLabel(turn.priorState,t)}`)):null,
     h(HistoryMessages,{turn,t}));
   })):null,
   writable&&!incognito?h('div',{className:'mp-history-submit'},
    h('p',{className:'mp-muted'},t(`已选 ${selectedTurns.length} / ${turnLimit} 轮`,`Selected ${selectedTurns.length} / ${turnLimit} turns`)),
    needsRedo?h('p',{role:'alert',className:'mp-callout','data-tone':'warning'},t(
      `第 ${successful.map(x=>x.turn).join('、')} 轮已提炼。重新提炼可能产生重复观察或新评价。`,
      `Already extracted: ${successful.map(x=>x.turn).join(', ')}. Repeating may add duplicate observations or new feedback.`,
    )):null,
     needsRedo?h('label',{className:'mp-confirm'},
      h('input',{type:'checkbox','aria-label':redoLabel,checked:redo,disabled:busy||!selectedTurns.length,onChange:e=>{setRedo(e.target.checked);setConfirmed(false);}}),
      redoLabel):null,
    h('label',{className:'mp-confirm'},
     h('input',{type:'checkbox','aria-label':confirmLabel,checked:confirmed,disabled:busy||!selectedTurns.length||(needsRedo&&!redo),onChange:e=>setConfirmed(e.target.checked)}),
     t('我确认手动提炼所选轮次；不自动重跑其他未选轮次。','I confirm manual review of the selected turns; other turns are not retried.')),
    button(busy?t('正在提炼…','Reviewing…'):t('提炼所选轮次','Review selected turns'),submit,!canSubmit,'mp-button mp-primary')):null):null);
}
