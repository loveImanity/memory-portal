import {createElement as h,useEffect,useRef,useState} from 'react';
import {ReviewStatus} from './review-status.mjs';
import {HistoryWorkspacePage,hasHistoryPresentation,setHistoryPresentation,clearHistoryPresentation} from './history.mjs';
const styles=/*__EMBEDDED_CSS__*/'';
let feedbackSequence=0;

const relationOf=value=>['self','other','mixed','unknown'].includes(value)?value:'unknown';
const verified=card=>{
 if(typeof card.verified==='boolean')return card.verified;
 if(card.trust&&Object.hasOwn(card.trust,'verification'))return card.trust.verification==='verified';
 if(card.hasRefutation===true||card.hasRefutation===null)return false;
 const feedbacks=Array.isArray(card.feedbacks)?card.feedbacks:[];
 return !feedbacks.some(fb=>fb?.verdict==='refuted')&&feedbacks.some(fb=>fb?.verdict==='verified');
};
const relationLabel=(relation,t)=>({self:t('本人','Self'),other:t('他人','Others'),mixed:t('本人及他人','Self and others'),unknown:t('来源不明','Unknown source')})[relationOf(relation)];
const priorVersion=card=>{const target=card.conflictsWith??card.supersedes;return typeof target?.cardId==='string'&&target.cardId&&Number.isSafeInteger(target.revision)&&target.revision>0?target:null;};
const targetText=target=>`${target.cardId} · r${target.revision}`;
const cardIdOf=card=>typeof card?.cardId==='string'&&card.cardId?card.cardId:card?.id;
const shareScopeOf=card=>card?.shareScope==='shareable'?'shareable':'personal';
const evidenceCount=card=>card.evidenceCount??card.evidence?.length??0;
const visibilityOf=card=>({
 state:card?.visibility?.state==='blocked'?'blocked':'visible',
 stateVersion:Number.isSafeInteger(card?.visibility?.stateVersion)&&card.visibility.stateVersion>=0?card.visibility.stateVersion:0,
 reason:typeof card?.visibility?.reason==='string'?card.visibility.reason:null,
 remoteSyncStatus:typeof card?.visibility?.remoteSyncStatus==='string'?card.visibility.remoteSyncStatus:null,
});
const makeRequestId=()=>{
 try{if(typeof crypto?.randomUUID==='function')return `owner-fb-${crypto.randomUUID()}`;}catch{/* fallback below */}
 return `owner-fb-${Date.now().toString(36)}-${++feedbackSequence}`;
};

function Trust({card,t}){
 const relation=relationOf(card.trust?.relation??(card.isMine===true?'self':card.isMine===false?'other':'unknown')),isVerified=verified(card);
 const origin=({manual:t('历史提炼 · 手动提炼','History · Manual distillation'),bulk:t('历史提炼 · 批量提炼','History · Bulk distillation'),auto:t('自动提炼','Automatic distillation'),review:t('历史提炼','History distillation'),foreground:t('会话学习','Conversation learning')})[card.originKind];
 const warn=!isVerified&&(relation==='other'||relation==='mixed');
 return h('div',{className:'mp-trust','data-tone':warn?'warning':undefined},
  h('span',null,origin?`${origin} · `:'',origin&&relation==='unknown'?'':`${relationLabel(relation,t)} · `,isVerified?t('已验证','Verified'):t('未验证','Unverified')),
  warn?h('strong',null,t('他人的未验证陈述不可靠，请勿据此行动。','Unverified assertions by others are not reliable. Do not act on them.')):null);
}

export function MemoryView(props){
 const zh=props.locale?.startsWith('zh'),t=(a,b)=>zh?a:b,team=props.domain==='team',writable=props.writable===true;
 const [query,setQuery]=useState(''),[cards,setCards]=useState([]),[revision,setRevision]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false),[selected,setSelected]=useState(null),[filter,setFilter]=useState('all'),[notice,setNotice]=useState(''),[incomplete,setIncomplete]=useState(false);
 const [fbVerdict,setFbVerdict]=useState('support'),[fbBasis,setFbBasis]=useState('user'),[fbComment,setFbComment]=useState(''),[fbConfirmed,setFbConfirmed]=useState(false);
 const [visReason,setVisReason]=useState(''),[visConfirmed,setVisConfirmed]=useState(false);
 const [writePending,setWritePending]=useState(false),[earlierWrite,setEarlierWrite]=useState(false);
 const [page,setPage]=useState(1),[size,setSize]=useState(10),[counts,setCounts]=useState(null),[submitted,setSubmitted]=useState('');
 const generation=useRef(0),detailGeneration=useRef(0),teamGrant=useRef(0),inFlight=useRef(null),mounted=useRef(true),detailRef=useRef(null),management=props.management;
 const owns=ticket=>mounted.current&&ticket===generation.current;
 const statusLabel=s=>({published:team?t('已共享','Shared'):t('已保存','Saved'),rejected:t('已停用','Inactive'),withdrawn:t('已撤回','Withdrawn'),superseded:t('已被取代','Superseded'),visible:t('可见','Visible'),blocked:t('已禁用','Disabled')})[s]??s;
 const kindLabel=s=>({preference:t('偏好','Preference'),fact:t('事实','Fact'),pitfall:t('踩坑记录','Pitfall')})[s]??s;
 const verdictLabel=s=>({support:t('支持','Support'),partial:t('部分支持','Partial'),oppose:t('反对','Oppose'),uncertain:t('不确定','Uncertain'),verified:t('已验证','Verified'),refuted:t('已反驳','Refuted')})[s]??s;
 const syncLabel=s=>({
  conflict:t('团队记录冲突，无法确认共享','Conflicting team record; sharing unconfirmed'),
  access_denied:t('无权核验团队记录','Cannot verify team record: access denied'),
  unverified:t('未能读取团队记录，无法确认共享','Team record unavailable; sharing unconfirmed'),
  committed:t('已同步','Synced'),verified:t('已核验','Verified'),not_applicable:t('仅本地','Local only'),local_only:t('仅本地','Local only'),pending:t('待同步','Pending sync'),pending_remote_verify:t('待远端核验','Pending remote check'),blocked:t('远端已禁用','Blocked remotely'),failed:t('同步失败','Sync failed'),unknown:t('同步结果未知','Sync status unknown'),skipped:t('未同步','Skipped')})[s]??s;
 function resetManagementForms(){setFbVerdict('support');setFbBasis('user');setFbComment('');setFbConfirmed(false);setVisReason('');setVisConfirmed(false);}
 function readError(code,teamLoss=false){
  if(teamLoss||team&&code==='forbidden')return t('团队服务拒绝了访问。请检查团队设置。','The team service refused access. Check team configuration.');
  if(code==='forbidden'||code==='owner_required')return t('只有本机所有者可以访问记忆。','Only the local owner can access memories.');
  if(code==='feature_unavailable')return t('该功能暂不可用。','This feature is currently unavailable.');
  if(code==='team_credentials_unavailable'||code==='unauthorized')return t('团队访问凭证未配置或未获授权。请检查配置。','Team credentials are missing or unauthorized. Check Configuration.');
  if(code==='unbound_team'||code==='workspace_unavailable')return t('工作空间未绑定到团队项目或已不可用。','The workspace is not bound to a team project or is unavailable.');
  if(code==='workspace_excluded')return t('该工作空间已排除。','This workspace is excluded.');
  if(code==='invalid_scope')return t('工作空间范围无效（invalid_scope）。请选择工作空间后重试。','The workspace scope is invalid (invalid_scope). Choose a workspace and retry.');
  if(code==='revision_conflict'||code==='stale_revision')return t('版本已变化，请刷新后核对。','Revision changed. Refresh and check before submitting.');
  if(code==='write_disabled')return t('策略禁止写入。','Writes are disabled by policy.');
  if(code==='semantic_unavailable')return t('语义检索不可用；未自动改用明文查询。','Semantic retrieval is unavailable. Plaintext search was not used as a fallback.');
  if(team&&code==='invalid_operation')return t('团队服务不支持卡片分页，请更新团队服务。','Update the team server to support card pagination.');
  return t('无法读取或管理记忆，请核对配置和访问权限。','Memory is unavailable. Check configuration and access.');
 }
 function closeDetail(){detailGeneration.current++;setSelected(null);resetManagementForms();}
 const viewGeneration=generation.current;
 function retireTeam(){
  if(inFlight.current)setEarlierWrite(true);
  teamGrant.current++;generation.current++;closeDetail();setCards([]);setCounts(null);setPage(1);setRevision('');setIncomplete(false);setNotice('');setBusy(false);
 }
 async function load(nextPage=page,nextSize=size,term=submitted,nextFilter=filter){
  setCounts(null);
  const ticket=++generation.current;setBusy(true);setError('');setCards([]);setRevision('');setIncomplete(false);closeDetail();
  try{
   const result=await management.read('browse',{query:term,page:nextPage,limit:nextSize,filter:nextFilter});
   if(!owns(ticket))return;
   if(!Array.isArray(result?.value)||(team&&(typeof result.revision!=='string'||!result.revision)))throw Error('invalid_response');
   if(team)teamGrant.current++;
   setPage(result.page??nextPage);setSize(nextSize);setSubmitted(term);setFilter(nextFilter);
   setCounts({total:result.total,matched:result.matched});
   setCards(result.value.slice(0,nextSize));setRevision(typeof result.revision==='string'?result.revision:'');setIncomplete(result.incomplete===true);
  }catch(e){if(owns(ticket))setError(readError(e?.code,e?.accessLoss==='team'));}
  finally{if(owns(ticket))setBusy(false);}
  return ticket;
 }
 async function inspect(card){
  if(viewGeneration!==generation.current)return;
  const targetId=cardIdOf(card);
  resetManagementForms();setError('');setSelected(card);const ticket=++detailGeneration.current,grant=teamGrant.current;
  if(!props.exactDetail)return;
  try{
   const result=await management.read('detail',{cardId:targetId,revision:card.revision});
   if(ticket!==detailGeneration.current||!mounted.current)return;
   if(cardIdOf(result.value)!==targetId||result.value.revision!==card.revision)throw Error('card_unavailable');
   setSelected(team?{...result.value,isMine:card.isMine??result.value.isMine}:result.value);
   if(!team&&result.value.visibility)setCards(prev=>prev.map(c=>cardIdOf(c)===targetId?{...c,visibility:result.value.visibility}:c));
  }catch(error){
   if(!mounted.current)return;
   if(team&&error?.accessLoss==='team'){
    if(grant===teamGrant.current){retireTeam();setError(readError(error.code,true));}
   }else if(ticket===detailGeneration.current){setSelected(null);setError(readError(error?.code));}
  }
 }
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
 useEffect(()=>{setCards([]);resetManagementForms();setSelected(null);if(management)void load(1);return()=>{teamGrant.current++;generation.current++;detailGeneration.current++;};},[management,props.refreshKey]);
 useEffect(()=>{if(selected)detailRef.current?.focus();},[selected]);

 async function submitFeedback(){
  if(!selected||!revision||!fbConfirmed||!fbComment.trim()||!management||!writable||inFlight.current?.pending||busy||!owns(viewGeneration))return;
  setError('');setNotice('');
  const ticket=viewGeneration,write={pending:true},targetId=cardIdOf(selected);
  const command={action:'feedback',requestId:makeRequestId(),target:targetId,verdict:fbVerdict,basis:fbBasis,comment:fbComment.trim()};
  setBusy(true);inFlight.current=write;setWritePending(true);
  try{
   let result;
   try{result=await management.mutate('execute',command,{confirmed:true,expectedRevision:revision});}
   finally{write.pending=false;if(mounted.current)setWritePending(false);}
   if(!owns(ticket))return;
   const payload=result?.value??result;
   const item=payload?.items?.[0];
   const localState=item?.local??payload?.completion;
   const remoteState=item?.remote;
   const reloadTicket=await load();
   if(!owns(reloadTicket))return;
   if(localState==='committed'){
    setNotice(remoteState?t(`评价已保存（本地：已提交，远端：${syncLabel(remoteState)}）。`,`Feedback saved (local: committed, remote: ${syncLabel(remoteState)}).`):t('评价已保存。','Feedback saved.'));
   }else{
    setNotice(t('保存结果未确认，可能已经生效。请刷新核对，不要立即重试。','The save is not confirmed and may already have taken effect. Refresh to check before retrying.'));
   }
   props.onRefresh?.();
  }catch(e){
   if(owns(ticket)){
    if(e?.accessLoss==='team'){retireTeam();setError(readError(e.code,true));return;}
    setFbConfirmed(false);
    setError(e?.code==='transport_unknown'||!e?.code&&inFlight.current===write?t('写入结果不明，可能已经生效。请刷新核对，不要立即重试。','Write outcome unknown. It may already have taken effect; refresh before trying again.'):readError(e?.code));
   }
  }finally{
   if(inFlight.current===write)inFlight.current=null;
   if(owns(ticket))setBusy(false);
  }
 }

 async function submitVisibility(){
  if(!selected||!revision||!visConfirmed||!management||!writable||inFlight.current?.pending||busy||!owns(viewGeneration))return;
  setError('');setNotice('');
  const ticket=viewGeneration,write={pending:true},targetId=cardIdOf(selected),vis=visibilityOf(selected);
  const nextState=vis.state==='blocked'?'visible':'blocked';
  const trimmedReason=visReason.trim();
  const command={action:'visibility',cardId:targetId,state:nextState,expectedStateVersion:vis.stateVersion,...(trimmedReason?{reason:trimmedReason}:{})};
  setBusy(true);inFlight.current=write;setWritePending(true);
  try{
   let result;
   try{result=await management.mutate('execute',command,{confirmed:true,expectedRevision:revision});}
   finally{write.pending=false;if(mounted.current)setWritePending(false);}
   if(!owns(ticket))return;
   const payload=result?.value??result;
   const updated=payload?.visibility;
   const reloadTicket=await load();
   if(!owns(reloadTicket))return;
   if(updated?.state){
    setNotice(t(`可见性已更新为「${statusLabel(updated.state)}」（版本 v${updated.stateVersion}）。`,`Visibility updated to ${statusLabel(updated.state)} (state v${updated.stateVersion}).`));
   }else{
    setNotice(t('保存结果未确认，可能已经生效。请刷新核对，不要立即重试。','The save is not confirmed and may already have taken effect. Refresh to check before retrying.'));
   }
   props.onRefresh?.();
  }catch(e){
   if(owns(ticket)){
    if(e?.accessLoss==='team'){retireTeam();setError(readError(e.code,true));return;}
    setVisConfirmed(false);
    setError(e?.code==='transport_unknown'||!e?.code&&inFlight.current===write?t('写入结果不明，可能已经生效。请刷新核对，不要立即重试。','Write outcome unknown. It may already have taken effect; refresh before trying again.'):readError(e?.code));
   }
  }finally{
   if(inFlight.current===write)inFlight.current=null;
   if(owns(ticket))setBusy(false);
  }
 }

 const shown=cards.filter(c=>filter==='all'||(filter==='pitfall'?c.kind==='pitfall':(c.visibility?visibilityOf(c).state==='visible':c.status==='published')));
 const button=(label,onClick,extra={})=>h('button',{type:'button',className:'mp-button',disabled:busy,onClick,...extra},label);
 const pages=counts?Math.ceil(counts.matched/size)||1:0;
 const pageNumbers=[...new Set([1,page-1,page,page+1,pages])].filter(n=>n>0&&n<=pages);
 function applyFilter(id){
  if(page===1&&filter!=='pitfall'&&id!=='pitfall'){setFilter(id);closeDetail();return;}
  return load(1,size,submitted,id);
 }
 const badge=(label,tone='neutral')=>h('span',{className:'mp-badge','data-tone':tone},label);
 function shareBadge(card){
  const scope=shareScopeOf(card);
  if(team)return badge(t('已共享','Shared'),'shared');
  if(scope==='personal')return badge(t('纯私人记忆','Private only'));
  return ['verified','committed'].includes(visibilityOf(card).remoteSyncStatus)?badge(t('已共享','Shared'),'shared'):badge(t('未共享','Not shared'),'warning');
 }
 const date=value=>value?new Date(value).toLocaleDateString(zh?'zh-CN':'en-US'):t('未记录','Not recorded');
 const field=(label,value)=>value?h('div',{className:'mp-field'},h('h4',null,label),h('p',null,value)):null;
 const conflictLabel=card=>{const target=priorVersion(card);return target?h('p',{className:'mp-supersession'},t(`关联的先前版本：${targetText(target)}`,`Related prior version: ${targetText(target)}`)):null;};
 const selectedVis=selected?visibilityOf(selected):null;
 const selectedRelations=Array.isArray(selected?.relations)?selected.relations:[];
 const selectedFeedbacks=Array.isArray(selected?.feedbacks)?selected.feedbacks:[];

 return h('section',{className:'mp-workbench','aria-label':team?t('团队记忆工作台','Team memory workbench'):t('个人记忆工作台','Personal memory workbench')},
  h('style',null,styles),
  h('header',{className:'mp-header'},h('div',null,h('div',{className:'mp-eyebrow'},h('span',{className:'mp-brand-mark','aria-hidden':true},'M'),'MEMORY PORTAL',h('span',{className:'mp-dot'},'/'),team?t('团队知识','TEAM KNOWLEDGE'):t('个人空间','PERSONAL SPACE')),
   h('h2',null,team?t('让经验成为团队的共同记忆','Keep team knowledge grounded'):t('属于你的长期记忆','A memory space of your own')),
   h('p',{className:'mp-subtitle'},team?t('查看共享事实与踩坑记录，保留来源；共享不代表验证。','Inspect shared facts and lessons with traceable evidence. Sharing does not verify truth.'):t('查看偏好、事实与经验；仅可对已有记忆添加评价或调整可见性。','Inspect preferences, facts and lessons. Owners can record feedback or change visibility only.'))),
   badge(writable?t('可管理 · 评价与可见性','Manage · feedback & visibility'):t('只读','Read only'))),
  !management?h('div',{className:'mp-empty'},h('h3',null,t('先连接一个工作区','Connect a workspace first')),h('p',null,t('请选择已绑定的工作区，记忆不会跨工作区自动显示。','Select a bound workspace. Memories are not automatically exposed across workspaces.'))):h('div',{className:'mp-content'},
   h('div',{className:'mp-stats'},...[
    [t('总卡片数','Total cards'),counts?.total??'—',counts&&(submitted.trim()||filter!=='all')?t(`匹配 ${counts.matched} 张`,`${counts.matched} matches`):t('全部可见卡片','All visible cards')],
    [t('当前页卡片数','Cards on this page'),counts?shown.length:'—',t(`每页 ${size} 条`,`${size} per page`)],
    [t('当前页码','Current page'),counts?t(`第 ${page} / ${pages} 页`,`Page ${page} / ${pages}`):'—',counts?t(`本页已验证 ${shown.filter(verified).length} 张`,`Verified memories ${shown.filter(verified).length} on this page`):'—'],
   ].map(([label,value,hint])=>h('div',{className:'mp-stat',key:label},h('span',null,label),h('strong',null,value),h('small',null,hint)))),
   h('div',{className:'mp-toolbar'},h('form',{className:'mp-search',onSubmit:e=>{e.preventDefault();setNotice('');return load(1,size,query);}},h('span',{'aria-hidden':true},'⌕'),h('input',{'aria-label':t('搜索记忆','Search memories'),placeholder:t('搜索标题、内容或项目关键词…','Search titles, content or project keywords…'),value:query,maxLength:512,disabled:busy,onChange:e=>setQuery(e.target.value)}),h('button',{className:'mp-button',disabled:busy,type:'submit'},t('搜索 / 刷新','Search / refresh'))),
    h('div',{className:'mp-filters','aria-label':t('筛选记忆','Filter memories')},...[['all',t('全部','All')],['published',team?t('已共享','Shared'):t('已保存','Saved')],['pitfall',t('踩坑','Pitfalls')]].map(([id,label])=>button(label,()=>applyFilter(id),{key:id,'aria-pressed':filter===id})))),
   error?h('div',{className:'mp-callout','data-tone':'error',role:'alert'},h('strong',null,t('操作未完成','Action not completed')),h('p',null,error)):null,
   notice?h('p',{className:'mp-callout',role:'status'},notice):null,
   incomplete?h('p',{className:'mp-callout',role:'status'},t('部分记忆尚未建立语义索引，结果可能不完整。','Some memories are not yet indexed for semantic search, so results may be incomplete.')):null,
   earlierWrite?h('p',{className:'mp-callout',role:'status'},t('访问权限变化前发送的一次团队写入可能已经生效。请核对结果后再重试。','An earlier team write was sent before access changed and may have taken effect. Check the results before retrying it.')):null,
   h('div',{className:'mp-result-line',role:'status','aria-live':'polite'},h('span',null,busy?t('正在加载或保存…','Loading or saving…'):t(`显示 ${shown.length} 条记忆`,`Showing ${shown.length} memories`)),h('span',null,revision?`rev ${revision}`:'—')),
   h('nav',{className:'mp-pages','aria-label':team?t('团队记忆分页','Team memory pages'):t('个人记忆分页','Personal memory pages')},
    h('label',null,t('每页条数','Cards per page'),h('select',{'aria-label':t('每页条数','Cards per page'),className:'mp-button',disabled:busy,value:size,onChange:e=>load(1,Number(e.target.value))},...[10,20,50].map(n=>h('option',{key:n,value:n},n)))),
    button(t('上一页','Previous page'),()=>load(page-1),{disabled:busy||!counts||page===1}),
    ...pageNumbers.flatMap((n,i)=>[
     i&&n-pageNumbers[i-1]>1?h('span',{key:`gap-${n}`,'aria-hidden':true},'…'):null,
     button(String(n),()=>load(n),{key:n,'aria-label':t(`第 ${n} 页`,`Page ${n}`),'aria-current':page===n?'page':undefined,disabled:busy||n===page}),
    ]),
    button(t('下一页','Next page'),()=>load(page+1),{disabled:busy||page>=pages})),
   h('div',{className:'mp-layout','data-detail':!!selected,'aria-busy':busy},
    h('div',{className:'mp-list'},shown.length?h('ul',{className:'mp-cards'},...shown.map(card=>{
     const id=cardIdOf(card),vis=visibilityOf(card);
     return h('li',{className:'mp-card','data-selected':cardIdOf(selected)===id,key:id},
      h('div',{className:'mp-card-top'},
       badge(kindLabel(card.kind)),
       shareBadge(card),
       badge(statusLabel(card.visibility?vis.state:(card.status??'visible')),vis.state==='blocked'?'warning':'accent'),
       card.hasRefutation===true?badge(t('存在反驳','Has refutation'),'warning'):null),
      h('h3',null,card.title),h('p',{className:'mp-excerpt'},card.content),h(Trust,{card,t}),conflictLabel(card),
      h('div',{className:'mp-card-bottom'},h('span',null,t(`${evidenceCount(card)} 条证据`,`${evidenceCount(card)} evidence items`),' · r',card.revision,vis.remoteSyncStatus?` · ${syncLabel(vis.remoteSyncStatus)}`:''),button(t('查看详情','View details'),()=>inspect(card),{'aria-label':t(`查看详情：${card.title}`,`View details: ${card.title}`)})));
    }))
     :h('div',{className:'mp-empty'},h('span',{className:'mp-empty-icon','aria-hidden':true},'▤'),h('h3',null,error?t('暂时无法读取记忆','Memories unavailable'):busy?t('正在读取记忆','Loading memories'):t('这里还没有匹配的记忆','No matching memories yet')),h('p',null,t('尝试其他关键词或筛选。只有获准访问的记忆才会出现在这里。','Try another query or filter. Only memories you can access appear here.')))),
    selected?h('aside',{className:'mp-inspector',ref:detailRef,tabIndex:-1,'aria-label':t('记忆详情','Memory details')},h('div',{className:'mp-inspector-head'},h('span',{className:'mp-eyebrow'},t('记忆详情','MEMORY DETAIL')),button(t('关闭详情','Close details'),closeDetail)),
     h('h3',null,selected.title),
     h('div',{className:'mp-badges'},
      shareBadge(selected),
      badge(kindLabel(selected.kind)),
      badge(statusLabel(selectedVis.state),selectedVis.state==='blocked'?'warning':'accent'),
      selectedVis.remoteSyncStatus?badge(syncLabel(selectedVis.remoteSyncStatus)):null,
      selected.hasRefutation===true?badge(t('存在反驳','Has refutation'),'warning'):null),
     h(Trust,{card:selected,t}),conflictLabel(selected),
     field(t('内容','Content'),selected.content),field(t('适用范围','Applicability'),selected.applicability),
     selected.pitfall?h('div',{className:'mp-pitfall'},...Object.entries({symptom:t('现象','Symptom'),cause:t('原因','Cause'),resolution:t('解决方法','Resolution'),verification:t('验证方法（描述）','Verification method (description)')}).map(([key,label])=>h('div',{key},field(label,selected.pitfall[key])))):null,
     selectedRelations.length?h('section',{className:'mp-details'},h('h4',null,t('关联记忆','Relations')),h('ul',{className:'mp-relation-list'},...selectedRelations.map((rel,i)=>h('li',{key:rel.relationId??i},h('code',null,`${rel.fromId} → ${rel.toId}`),' ',rel.description)))):null,
     selectedFeedbacks.length?h('section',{className:'mp-details'},h('h4',null,t('已有评价','Feedback history')),h('ul',{className:'mp-feedback-list'},...selectedFeedbacks.map((fb,i)=>h('li',{key:fb.feedbackId??i},h('div',{className:'mp-card-top'},badge(verdictLabel(fb.verdict),fb.verdict==='refuted'||fb.verdict==='oppose'?'warning':'neutral'),h('span',{className:'mp-muted'},`${fb.basis} · ${date(fb.evaluatedAt??fb.recordedAt)}`)),h('p',null,fb.comment))))):null,
     writable?h('section',{className:'mp-details mp-management','aria-label':t('所有者管理','Owner management')},
      h('p',{className:'mp-muted'},t('管理操作仅支持评价与可见性调整，服务端校验权限与版本。','Owner management supports feedback and visibility changes only; access and versions are enforced by the Host.')),
      h('div',{className:'mp-management-section','data-management-action':'feedback'},
       h('h4',null,t('添加评价','Record feedback')),
       h('label',{className:'mp-history-select'},t('评价结论','Feedback verdict'),
        h('select',{'aria-label':t('评价结论','Feedback verdict'),value:fbVerdict,disabled:busy,onChange:e=>{setFbVerdict(e.target.value);setFbConfirmed(false);}},
         ...['support','partial','oppose','uncertain','verified','refuted'].map(v=>h('option',{key:v,value:v},verdictLabel(v))))),
       h('label',{className:'mp-history-select'},t('评价依据','Feedback basis'),
        h('select',{'aria-label':t('评价依据','Feedback basis'),value:fbBasis,disabled:busy,onChange:e=>{setFbBasis(e.target.value);setFbConfirmed(false);}},
         h('option',{value:'user'},t('用户确认','User')),
         h('option',{value:'analysis'},t('分析核对','Analysis')))),
       h('label',{className:'mp-history-select'},t('评价说明','Feedback comment'),
        h('textarea',{'aria-label':t('评价说明','Feedback comment'),rows:3,maxLength:2000,value:fbComment,disabled:busy,onChange:e=>{setFbComment(e.target.value);setFbConfirmed(false);}})),
       h('label',{className:'mp-confirm'},
        h('input',{type:'checkbox','aria-label':t('确认提交评价','Confirm feedback submission'),checked:fbConfirmed,disabled:busy,onChange:e=>setFbConfirmed(e.target.checked)}),
        t('我已核对评价结论、依据与说明','I checked the verdict, basis and comment')),
       button(t('提交评价','Submit feedback'),submitFeedback,{className:'mp-button mp-primary',disabled:busy||writePending||!fbConfirmed||!fbComment.trim()||!revision})),
      h('div',{className:'mp-management-section','data-management-action':'visibility'},
       h('h4',null,t('可见性状态','Visibility')),
       h('p',{className:'mp-muted'},t(`当前状态：${statusLabel(selectedVis.state)} · 状态版本 v${selectedVis.stateVersion}`,`Current state: ${statusLabel(selectedVis.state)} · state v${selectedVis.stateVersion}`)),
       selectedVis.remoteSyncStatus?h('p',{className:'mp-muted'},t(`同步状态：${syncLabel(selectedVis.remoteSyncStatus)}`,`Sync status: ${syncLabel(selectedVis.remoteSyncStatus)}`)):null,
       selectedVis.reason?h('p',{className:'mp-muted'},t(`上次原因：${selectedVis.reason}`,`Last reason: ${selectedVis.reason}`)):null,
       h('label',{className:'mp-history-select'},t('变更原因（可选）','Visibility reason'),
        h('input',{type:'text','aria-label':t('变更原因（可选）','Visibility reason'),maxLength:500,value:visReason,disabled:busy,onChange:e=>{setVisReason(e.target.value);setVisConfirmed(false);}})),
       h('label',{className:'mp-confirm'},
        h('input',{type:'checkbox','aria-label':t('确认更改可见性','Confirm visibility change'),checked:visConfirmed,disabled:busy,onChange:e=>setVisConfirmed(e.target.checked)}),
        selectedVis.state==='blocked'?t('我确认恢复此记忆的可见性','I confirm restoring visibility for this memory'):t('我确认禁用此记忆（不会删除历史记录）','I confirm disabling this memory (history is preserved)')),
       button(selectedVis.state==='blocked'?t('恢复记忆','Restore memory'):t('禁用记忆','Disable memory'),submitVisibility,{className:selectedVis.state==='blocked'?'mp-button mp-primary':'mp-button mp-danger',disabled:busy||writePending||!visConfirmed||!revision}))):null,
     h('details',{className:'mp-details'},h('summary',null,t('技术详情','Technical details')),h('pre',null,JSON.stringify(selected,(key,value)=>key==='evidence'?undefined:value,2))))
    :h('aside',{className:'mp-inspector mp-guide'},h('span',{className:'mp-eyebrow'},t('记忆详情','MEMORY DETAIL')),h('h3',null,t('选择一张卡片','Select a card')),h('p',null,t('查看完整内容、适用范围与评价。','Inspect its content, applicability and feedback.')),h('ol',null,h('li',null,t('可共享记忆写入时同步，缺失时异步补传。','Shareable memories sync on write and backfill asynchronously when missing.')),h('li',null,t('共享不代表事实已经验证。','Sharing does not verify truth.')),h('li',null,t('所有者管理仅开放评价与禁用/恢复。','Owner management only exposes feedback and disable/restore controls.'))))),
   h('footer',{className:'mp-footer'},h('span',null,team?t('团队共享 · 由服务端控制可见性','Team sharing · server-enforced visibility'):t('个人私有 · 仅可共享记忆会同步','Personal library · only shareable cards sync')),h('span',null,'Memory Portal'))));
}

const languageFallback=(zh,en)=>en;
const sessionOf=list=>Object.values(list?.byId??{}).find(row=>(row.retainedBy?.mainView??0)>0);
const workspaceOf=list=>sessionOf(list)?.workspaceId;
const sessionIdOf=list=>sessionOf(list)?.id;
const workspaceKey=value=>typeof value==='string'&&/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/u.test(value);
const safeCode=code=>typeof code==='string'&&/^[a-z][a-z0-9_]{0,63}$/u.test(code)?code:'unavailable';
let tabSequence=0;

async function callMemory(rpc,endpoint,payload,signal){
 signal.throwIfAborted();
 let result;
 try{result=await rpc(endpoint,payload,signal);}catch{throw Object.assign(Error('transport_unknown'),{code:'transport_unknown'});}
 signal.throwIfAborted();
 if(result?.ok!==true){const code=safeCode(result?.error?.code);throw Object.assign(Error(code),{code,accessLoss:result?.error?.details?.accessLoss==='team'?'team':undefined});}
 return result.value;
}

function MemoryScope({rpc,domain,workspaceId,locale,writable,refreshKey}){
 const [bound,setBound]=useState(null);
 useEffect(()=>{
  const controller=new AbortController(),{signal}=controller;
  const scope={domain,...(workspaceId&&{workspaceId})};
  setBound({rpc,management:{
   read:(operation,input)=>callMemory(rpc,'read',{...scope,operation,input},signal),
   mutate:(operation,command,{confirmed,expectedRevision})=>{
    if(operation!=='execute')throw Error('invalid_operation');
    return callMemory(rpc,'manage',{...scope,command,confirmed,expectedRevision},signal);
   },
  }});
  return ()=>controller.abort();
 },[rpc,domain,workspaceId]);
 return bound?.rpc===rpc?h(MemoryView,{domain,locale,writable,refreshKey,management:bound.management,exactDetail:true}):null;
}

export function Workbench({t:tx,locale,useSessions,memoryRpc,configurationRpc,historyRpc,ConfigurationPage,refreshKey,initialTab,onTabChange}){
 const language=locale??tx?.('portalLanguage')??'en',zh=language.startsWith('zh');
 const t=zh?(a,b)=>a:languageFallback;
 const nativeWorkspaceId=useSessions?.(workspaceOf),sessionId=useSessions?.(sessionIdOf);
 const [tab,setTab]=useState(()=>initialTab??(hasHistoryPresentation(historyRpc)?'history':'personal')),[prefix]=useState(()=>`memory-portal-${++tabSequence}`);
 const [configVisited,setConfigVisited]=useState(initialTab==='configuration'),[catalog,setCatalog]=useState(null),[selection,setSelection]=useState(undefined),[binding,setBinding]=useState(undefined),[refresh,setRefresh]=useState(0);
 const priorRpc=useRef(historyRpc);
 useEffect(()=>{
  if(priorRpc.current===historyRpc)return;
  clearHistoryPresentation(priorRpc.current);priorRpc.current=historyRpc;
 },[historyRpc]);
 useEffect(()=>{
  const controller=new AbortController(),{signal}=controller;
  setCatalog(null);
  if(typeof memoryRpc==='function')void (async()=>{
   try{
    const value=await callMemory(memoryRpc,'catalog',{},signal);
    if(!Array.isArray(value?.workspaces)||!value.activation)throw Error('Invalid workspace catalog');
    const workspaces=value.workspaces.filter(row=>workspaceKey(row?.storageId)&&typeof row.title==='string');
    if(!signal.aborted)setCatalog({rpc:memoryRpc,refresh,value:{...value,workspaces}});
   }catch(error){if(!signal.aborted)setCatalog({rpc:memoryRpc,refresh,error:error?.code});}
  })();
  return ()=>controller.abort();
 },[memoryRpc,refresh]);
 useEffect(()=>{setSelection(undefined);setBinding(undefined);},[memoryRpc]);
 const current=catalog?.rpc===memoryRpc&&catalog?.refresh===refresh?catalog:null;
 const workspaces=current?.value?.workspaces??[];
 const nonempty=value=>typeof value==='string'&&value.trim().length>0;
 const hasNative=nonempty(nativeWorkspaceId);
 const native=nonempty(nativeWorkspaceId)?workspaces.find(row=>nonempty(row.nativeWorkspaceId)&&row.nativeWorkspaceId===nativeWorkspaceId)?.storageId:undefined;
 const sole=workspaces.length===1?workspaces[0].storageId:undefined;
 const chosen=selection?.rpc===memoryRpc?selection:null;
 const manual=chosen===null?undefined:chosen.stale?undefined:workspaces.find(row=>row.storageId===chosen.value)?.storageId;
 const bound=binding?.rpc===memoryRpc?binding:null;
 const boundWorkspace=bound===null?undefined:bound.stale?undefined:workspaces.find(row=>row.storageId===bound.value)?.storageId;
 const firstSole=!chosen&&bound===null&&!hasNative?sole:undefined;
 const automatic=hasNative?native:bound!==null?boundWorkspace:firstSole;
 const personalWorkspaceId=chosen?manual:automatic;
 const sharedWorkspaceId=chosen?manual:native;
 useEffect(()=>{
  if(!current?.value)return;
  setSelection(previous=>{
   if(!previous||previous.rpc!==memoryRpc||previous.stale||!previous.value)return previous;
   return current.value.workspaces.some(row=>row.storageId===previous.value)?previous:{...previous,stale:true};
  });
 },[memoryRpc,current]);
 useEffect(()=>{
  if(!hasNative&&!current?.value)return;
  const rows=current?.value?.workspaces??[];
  setBinding(previous=>{
   if(hasNative)return undefined;
   if(previous&&previous.rpc!==memoryRpc)previous=undefined;
   if(previous){
    if(previous.stale)return previous;
    return rows.some(row=>row.storageId===previous.value)?previous:{...previous,stale:true};
   }
   if(!chosen&&rows.length===1)return {rpc:memoryRpc,value:rows[0].storageId,stale:false};
   return undefined;
  });
 },[memoryRpc,current,nativeWorkspaceId,chosen]);
 const tabs=[['personal',t('个人记忆','Personal memory')],['team',t('团队记忆','Team memory')],['history',t('历史提炼','History distillation')],['configuration',t('配置','Configuration')],['review',t('提炼状态','Review status')]];
 const date=value=>Number.isSafeInteger(value)?new Date(value).toLocaleDateString(zh?'zh-CN':'en-US'):'';
 const dateTime=value=>Number.isSafeInteger(value)?new Date(value).toLocaleString(zh?'zh-CN':'en-US'):'';
 const refreshCatalog=()=>setRefresh(n=>n+1);
 const activate=id=>{
  if(id!=='history')clearHistoryPresentation(historyRpc);
  else if(tab!==id&&typeof historyRpc==='function')setHistoryPresentation(historyRpc,null);
  if(id==='configuration')setConfigVisited(true);
  setTab(id);onTabChange?.(id);
 };
 const select=(event,index)=>{
  const next={ArrowLeft:(index+tabs.length-1)%tabs.length,ArrowRight:(index+1)%tabs.length,Home:0,End:tabs.length-1}[event.key];
  if(next===undefined)return;
  event.preventDefault();activate(tabs[next][0]);event.currentTarget.parentElement.querySelectorAll('[role=tab]')[next]?.focus();
 };
 const label=t('记忆工作空间','Memory workspace');
 const activation=current?.value?.activation.state;
 const fault=(s,callback)=>h('div',{className:'mp-workbench'},h('p',{role:'alert',className:'mp-callout','data-tone':'error'},s),callback?h('button',{type:'button',className:'mp-button',onClick:callback},t('刷新状态','Refresh availability')):null);
 const memory=()=>{
  if(typeof memoryRpc!=='function')return null;
  if(!current)return h('p',{role:'status'},t('正在读取记忆状态…','Loading memory availability…'));
  if(!current.value)return current.error==='forbidden'?fault(t('只有本机所有者可以访问记忆。','Only the local owner can access memories.')):fault(t('记忆服务不可用；请检查配置。','Memory is unavailable. Check Configuration.'),refreshCatalog);
  if(activation!=='active')return fault(activation==='disabled'?t('记忆已停用；请按需在配置中启用。','Memory is disabled. Enable it in Configuration if needed.'):activation==='waiting-dependencies'?t('记忆运行时正在等待 DSH 依赖。','The memory runtime is waiting for DSH dependencies.'):t('记忆运行时启动失败；请检查配置。','The memory runtime failed. Check Configuration.'),refreshCatalog);
  const workspaceId=tab==='personal'?personalWorkspaceId:sharedWorkspaceId;
 return h('div',null,h('label',{className:'mp-workspace-picker'},label,h('select',{'aria-label':label,value:workspaceId??'',onChange:e=>setSelection({rpc:memoryRpc,value:e.target.value})},h('option',{value:''},t('请选择工作空间','Choose a workspace')),...workspaces.map(row=>h('option',{key:row.storageId,value:row.storageId},`${row.title} · ${row.storageId}`)))),
   !workspaceId?h('p',{role:'status'},tab==='team'?t('请选择已注册的工作空间；团队授权仍由服务端校验。','Choose a registered workspace. Team access is still enforced by the server.'):chosen?.stale||bound?.stale?t('所选工作空间已不再可用。请重新选择工作空间。','The selected workspace is no longer available. Choose a workspace again.'):workspaces.length===0?t('尚未注册工作空间。请先在 DSH 中注册并配置工作空间。','No registered workspaces. Register and configure a workspace in DSH first.'):t('请选择一个工作空间以查看个人记忆。','Choose a workspace to view personal memories.')):
    h(MemoryScope,{key:JSON.stringify([tab,workspaceId,sessionId,refresh]),rpc:memoryRpc,domain:tab,workspaceId,locale:language,writable:current.value.writeEnabled===true,refreshKey:refresh}));
 };
 return h('div',{className:'mp-group'},h('style',null,styles),
  h('div',{className:'mp-portal'},h('h1',null,'Memory Portal'),
   h('div',{role:'tablist','aria-label':'Memory Portal',className:'mp-tablist'},...tabs.map(([id,name],i)=>h('button',{key:id,id:`${prefix}-${id}`,type:'button',role:'tab',tabIndex:tab===id?0:-1,'aria-selected':tab===id,'aria-controls':`${prefix}-panel-${id}`,onClick:()=>activate(id),onKeyDown:event=>select(event,i)},name))),
   ...tabs.filter(([id])=>id!=='configuration').map(([id])=>h('div',{key:id,id:`${prefix}-panel-${id}`,role:'tabpanel','aria-labelledby':`${prefix}-${id}`,hidden:tab!==id},tab!==id?null:
    id==='history'?h(HistoryWorkspacePage,{rpc:historyRpc,refreshKey:JSON.stringify([refresh,refreshKey]),t,date,onApplied:refreshCatalog}):id==='review'?h(ReviewStatus,{rpc:memoryRpc,workspaceId:sharedWorkspaceId,workspaces,sessionId,t,date:dateTime}):memory())),
   h('div',{id:`${prefix}-panel-configuration`,role:'tabpanel','aria-labelledby':`${prefix}-configuration`,hidden:tab!=='configuration'},configVisited&&ConfigurationPage?h(ConfigurationPage,{t:tx,rpc:configurationRpc,sessionId,onSaved:refreshCatalog,active:tab==='configuration'}):null)));
}
