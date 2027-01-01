import {digest} from './domain.mjs';

// Only local enums cross the owner RPC. Never keep errors, response data, SDK
// configs, input lines, credentials, session titles or raw session IDs here.
const stages=new Set(['scan','history_read','authorization','team_access','projection','candidate_search','candidate_validation','model_prepare','model_request','model_parse','decision_validation','token_validation','retry','write','origin','progress']);
const codes=new Set([
 'history_overlap','history_unavailable','history_session_changed','history_workspace_unavailable','history_session_unavailable','history_session_ineligible','history_storage_unavailable','history_log_invalid','history_log_too_large','history_turn_not_found','history_turn_secret','history_turn_omitted','history_turn_too_large','history_team_unavailable',
 'request_aborted','forbidden','unauthorized','owner_required','workspace_changed','config_changed','binding_changed','context_revoked','policy_changed','distillation_busy','team_credentials_unavailable','remote_contribution_disabled','registration_disabled','registration_failed','registration_rate_limit','missing_token','transport_unknown','connection_failed','invalid_response','too_large','response_too_large',
 'model_unavailable','model_changed','invalid_max_tokens','model_response_too_large','model_output_incomplete','invalid_model_response','model_usage_unknown','model_usage_exceeded','model_dispatch_unconfirmed','invalid_model_json','invalid_model_request','projection_too_large',
 'invalid_decisions','invalid_decision','too_many_decisions','team_budget_exceeded','duplicate_correct_target','token_budget_exceeded','tokenizer_unavailable','invalid_source','domain_mismatch','invalid_target','invalid_shape','invalid_text','invalid_id','invalid_kind','invalid_pitfall','invalid_evidence','private_evidence','secret_evidence','invalid_card','candidates_required',
 'write_unconfirmed','write_disabled','revision_conflict','stale_revision','evidence_conflict','evidence_capacity','ambiguous_conflict','not_found','inactive_card','idempotency_conflict','origin_conflict','progress_busy','progress_unavailable','progress_closed','disposed'
]);
const MAX_ROWS=200;
const elapsed=start=>Math.max(0,Math.round(performance.now()-start));
const routePart=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,95}$/u.test(value)&&!/(?:\/\/|(?:^|[/:])(?:sk-|ghp_|github_pat_|xox[baprs]-)|[a-f0-9]{32})/iu.test(value)?value:'—';
export const sessionRef=id=>digest(['history-session',id]).slice(0,10);

function classify(error,stage,aborted){
 if(aborted)return 'request_aborted';
 try{
  const code=error?.code;
  const model=stage==='model_request'||stage==='model_prepare';
  if(model&&code==='model_output_incomplete'){
   if(error.finishKind==='max-tokens')return 'model_max_tokens';
   if(error.finishKind==='aborted')return 'model_aborted';
   if(error.finishKind==='tool-calls')return 'model_unexpected_tools';
  }
  if(codes.has(code)&&code!=='model_output_incomplete')return code;
  if(error?.name==='TimeoutError'||code==='ETIMEDOUT')return model?'model_timeout':'timeout';
  if(error?.name==='AbortError')return 'request_aborted';
  const status=error?.status??error?.statusCode;
  if(model){
   if(status===429)return 'model_rate_limited';
   if(status===401||status===403)return 'model_access_denied';
   if(status===408||status===504)return 'model_timeout';
   if(Number.isInteger(status)&&status>=500&&status<=599)return 'model_server_error';
   if(Number.isInteger(status)&&status>=400&&status<=499)return 'model_request_rejected';
   if(['ECONNRESET','ECONNREFUSED','ENOTFOUND','EAI_AGAIN'].includes(code))return 'model_network_error';
  }else if(status===401||status===403)return 'unauthorized';
  if(code==='model_output_incomplete')return error.finishKind==='error'?'model_provider_error':code;
 }catch{/* A foreign error may have throwing getters. */}
 return 'unknown_error';
}
const totals=()=>({committed:0,skipped:0,partial:0,failed:0,uncertain:0});
const bad=result=>['failed','partial','uncertain'].includes(result.outcome);

/** One report per active workspace batch. Summary counts are exhaustive. Keep
 * failed turns preferentially when the detail cap is reached. The summary is
 * observational: it is never consulted by write authorization or retries. */
export function createBulkReport(pin){
 const start=performance.now(),summary=totals(),rows=[],reasons=new Map();
 const byDomain={personal:{...totals(),previous:0},team:{...totals(),previous:0}};
 let current,turnStart,unit,stage='scan',end,interruption,omitted=0,unavailableSessions=0;
 let route=pin?{provider:routePart(pin.provider),model:routePart(pin.model)}:null;
 function mark(name){if(stages.has(name))stage=name;}
 function trace(domain){
  const entry={domain,applied:0,dispatched:false};unit={entry,start:performance.now()};
  return {
   mark,
   dispatch(resolved){
    entry.dispatched=true;
    if(resolved?.provider&&resolved?.model)route={provider:routePart(resolved.provider),model:routePart(resolved.model)};
    mark('model_request');
   },
   committed(){entry.applied++;},
  };
 }
 function record(entry){current.domains.push(entry);unit=undefined;}
 function failed(error,aborted=false){
  const {entry,start}=unit,code=classify(error,stage,aborted);
  const uncertain=stage==='write'&&['transport_unknown','write_unconfirmed','invalid_response','response_too_large','request_aborted','timeout','unknown_error'].includes(code);
  record({...entry,stage,code,elapsedMs:elapsed(start),outcome:uncertain?'uncertain':entry.applied?'partial':'failed'});
 }
 function complete(result){
  const {entry,start}=unit;
  const code=entry.applied?'committed':!entry.dispatched?'no_sources':result.skipped?'model_skip':'no_decisions';
  record({...entry,elapsedMs:elapsed(start),outcome:entry.applied?'committed':'skipped',code});
 }
 function finishTurn(){
  const {domains}=current;
  const hasFailure=domains.some(bad),written=domains.some(d=>d.applied>0);
  const outcome=domains.some(d=>d.outcome==='uncertain')?'uncertain':hasFailure?
   (written||domains.some(d=>!bad(d))?'partial':'failed'):written?'committed':'skipped';
  summary[outcome]++;
  for(const item of domains){
   if(item.domain!=='source')byDomain[item.domain][item.outcome]++;
   if(!bad(item))continue;
   const {domain,stage,code}=item,key=[domain,stage,code].join(':');
   if(!reasons.has(key))reasons.set(key,{domain,stage,code,count:0});
   reasons.get(key).count++;
  }
  const row={...current,outcome,elapsedMs:elapsed(turnStart)};
  if(rows.length===MAX_ROWS){
   omitted++;const normal=rows.findIndex(r=>!bad(r));
   if(normal>=0||bad(row))rows.splice(Math.max(0,normal),1);
  }
  if(rows.length<MAX_ROWS)rows.push(row);
  current=undefined;unit=undefined;stage='scan';
 }
 return {
  mark,trace,complete,failed,finishTurn,
  begin(sessionId,{turn,throughSeq}){
   turnStart=performance.now();
   current={ref:sessionRef(sessionId),turn:Number.isSafeInteger(turn)?turn:0,throughSeq:Number.isSafeInteger(throughSeq)?throughSeq:0,domains:[]};
   stage='history_read';
  },
  previous(domain){record({domain,outcome:'previous',applied:0,elapsedMs:0,dispatched:false});},
  unavailable(){unavailableSessions++;},
  stop(error,aborted=false){
   end=elapsed(start);
   if(arguments.length===0)return;
   const code=classify(error,stage,aborted);
   if(unit)failed(error,aborted);
   interruption={stage,code,...current,...(current&&{elapsedMs:elapsed(turnStart)})};
  },
  snapshot(){
   const live=unit?{domain:unit.entry.domain,stage,elapsedMs:elapsed(unit.start)}:undefined;
   return structuredClone({route,elapsedMs:end??elapsed(start),summary,byDomain,omitted,unavailableSessions,rows,
    reasons:[...reasons.values()].sort((a,b)=>b.count-a.count),...(interruption?{interruption}:{}),...(live?{live}:{})});
  }
 };
}
