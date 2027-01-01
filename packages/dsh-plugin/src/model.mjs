import {check} from './domain.mjs';

/** Read a bounded JSON HTTP response body, cancelling the stream on overflow. */
export async function boundedJson(response,limit=131072){
 const reader=response.body?.getReader();check(reader,'empty_response');const chunks=[];let size=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;check(size<=limit,'response_too_large');chunks.push(Buffer.from(value));}}catch(error){await reader.cancel().catch(()=>{});throw error;}finally{reader.releaseLock();}
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw Error('invalid_json');}
}
