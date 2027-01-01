// Synthetic substitution for the packaged local-embedding module, used by native and
// packed probes so no real tokenizer/ONNX inference ever runs. The substituted module
// keeps the real `cardText` projection and supplies a deterministic synthetic
// `localEmbedding` whose fingerprint matches the synthetic team server.
export const SYNTHETIC_SOURCE = String.raw`
export function cardText(card){return JSON.stringify([card?.title,card?.content,card?.applicability,...(card?.pitfall?['symptom','cause','resolution','verification'].map(key=>card.pitfall[key]):[])].map(value=>value??''));}
const concepts=['node','windows','build','cache','automobile','preference','answer'];
const unit=i=>Array.from({length:768},(_,n)=>Number(i===n));
function bucket(text){const s=String(text??'').toLowerCase();for(let i=0;i<concepts.length;i++)if(s.includes(concepts[i]))return i;let h=2166136261;for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619);}return concepts.length+(h>>>0)%32;}
export function createLocalEmbedding({fingerprint='synthetic-fixture-v1'}={}){return Object.freeze({fingerprint,dimensions:768,maxTokens:8192,async count(text){return Math.max(1,Math.ceil((String(text??'')).length/4));},async embed(text){return [unit(bucket(text))];}});}
export const localEmbedding=createLocalEmbedding({fingerprint:'synthetic-fixture-v1'});
export async function verifyResource(){}
export async function loadOnnxSession(){}
`;

export function syntheticLoad(url, context, nextLoad) {
  if (/\/src\/local-embedding\.mjs$/.test(url)) return { format: 'module', source: SYNTHETIC_SOURCE, shortCircuit: true };
  return nextLoad(url, context);
}
