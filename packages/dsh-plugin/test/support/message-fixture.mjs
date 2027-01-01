// Synthetic model-side helpers for installed-native fixtures. They only build
// ordinary message-review reports from the Host's public request projection.
export async function* modelText(text,{inputTokens=10,outputTokens=10}={}){
 yield {type:'block-start',index:0,blockType:'text'};
 yield {type:'block-end',index:0,block:{type:'text',text}};
 yield {type:'usage',usage:{inputTokens,outputTokens}};
 yield {type:'finish',reason:{kind:'stop'}};
}
export function skippedAll(pending){
 return {memories:[],skipped:pending.map(({id})=>id),deferred:[]};
}
export function deferredAll(pending){
 return {memories:[],skipped:[],deferred:pending.map(({id})=>id)};
}
export function memoryReport(pending,accepted=[],{skipped=[],deferred=[]}={}){
 const used=new Set(accepted.flatMap(m=>m.from));
 return {memories:accepted,skipped:[...new Set(skipped),...pending.map(({id})=>id).filter(id=>!used.has(id))],deferred:[...new Set(deferred)]};
}
// Fixture-only recovery of original Host sequence for assertions about which
// messages were selected. The production request carries no sequence numbers.
export function messagePending(input,log=[]){
 const byId=new Map(input.messages.map(m=>[m.id,m]));
 const users=log.filter(e=>e.type==='user/message'&&e.data?.role==='user').map(e=>({seq:e.seq,text:e.data.content?.map(c=>c.text??'').join('')}));
 const used=new Set();
 return input.pending.map(id=>{
  const message=byId.get(id);
  const content=message.content;
  const cleaned=content.split('\n').filter(line=>line!=='⟦HOST: omitted material⟧').join('\n');
  const match=users.find(u=>!used.has(u.seq)&&u.text===content)??users.find(u=>!used.has(u.seq)&&u.text===cleaned)??
   users.find(u=>!used.has(u.seq)&&(cleaned&&u.text.startsWith(cleaned.split('\n')[0])||cleaned.startsWith(u.text.slice(0,80))));
  if(match)used.add(match.seq);
  return {id,seq:match?.seq??null,role:message.role,content,mode:'pending',
   lines:content.split('\n').map((text,line)=>({line,text}))};
 });
}
