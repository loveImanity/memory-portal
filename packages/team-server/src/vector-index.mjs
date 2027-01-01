import {cardText} from './local-embedding.mjs';
import {check,digest} from './domain.mjs';

const WIDTH=768,MAX_CHUNKS=256;
const preparedValues=new WeakMap();
const inactive=card=>['withdrawn','rejected','superseded'].includes(card.status);
export function fingerprint(value){check(typeof value==='string'&&value.length>0&&value.length<=1024,'invalid_fingerprint');return value;}
function normalized(vector){
  check((Array.isArray(vector)||vector instanceof Float32Array)&&vector.length===WIDTH,'invalid_vector');
  const values=Array.from(vector);check(values.every(x=>Number.isFinite(x)&&Math.abs(x)<=1),'invalid_vector');
  const norm=Math.hypot(...values);check(norm>0&&Number.isFinite(norm),'invalid_vector');
  return values.map(x=>x/norm);
}
function chunks(values){check(Array.isArray(values)&&values.length>0&&values.length<=MAX_CHUNKS,'invalid_vector');return values.map(normalized);}

// Opaque process-local capability: never accept prepared vectors from command/wire JSON.
export async function prepareTextVector(text,provider,signal){
  signal?.throwIfAborted();
  const value={text};
  try {
    value.fingerprint=fingerprint(provider?.fingerprint);
    check(provider.dimensions===WIDTH,'invalid_vector');
    value.vectors=chunks(await provider.embed(text,signal));
  } catch(error) {signal?.throwIfAborted();value.error='embedding_unavailable';}
  signal?.throwIfAborted();
  const token=Object.freeze({});preparedValues.set(token,value);return token;
}

export async function prepareVector(command,provider,signal){
  signal?.throwIfAborted();
  const card=command?.payload?.card??command?.card;
  if(!card)return undefined;
  return prepareTextVector(cardText(card),provider,signal);
}

export class VectorIndex {
  constructor(db){
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS vector_state(
      id TEXT PRIMARY KEY REFERENCES heads(id) ON DELETE CASCADE,revision INTEGER NOT NULL,
      projection TEXT NOT NULL,fingerprint TEXT NOT NULL,state TEXT NOT NULL,error TEXT);
      CREATE TABLE IF NOT EXISTS vector_chunks(
      id TEXT NOT NULL REFERENCES heads(id) ON DELETE CASCADE,revision INTEGER NOT NULL,
      fingerprint TEXT NOT NULL,chunk INTEGER NOT NULL,vector BLOB NOT NULL,
      PRIMARY KEY(id,revision,fingerprint,chunk));
      INSERT OR IGNORE INTO vector_state SELECT h.id,h.revision,'','','pending','not_prepared'
      FROM heads h JOIN revisions r USING(id,revision)
      WHERE json_extract(r.body,'$.status') NOT IN ('withdrawn','rejected','superseded');`);
  }
  save(card,prepared){
    const prior=this.db.prepare('SELECT * FROM vector_state WHERE id=?').get(card.id);
    if(inactive(card)){
      this.db.prepare('DELETE FROM vector_chunks WHERE id=?').run(card.id);
      this.db.prepare('DELETE FROM vector_state WHERE id=?').run(card.id);return;
    }
    const text=cardText(card),projection=digest(text),value=preparedValues.get(prepared);
    const valid=value?.text===text?value:undefined;
    if(!valid?.vectors&&(!valid?.fingerprint||valid.fingerprint===prior?.fingerprint)&&prior?.projection===projection&&prior.state==='ready'){
      this.db.prepare('UPDATE vector_chunks SET revision=? WHERE id=?').run(card.revision,card.id);
      this.db.prepare('UPDATE vector_state SET revision=? WHERE id=?').run(card.revision,card.id);return;
    }
    this.db.prepare('DELETE FROM vector_chunks WHERE id=?').run(card.id);
    const ready=Boolean(valid?.vectors),model=valid?.fingerprint??'';
    this.db.prepare(`INSERT INTO vector_state VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      revision=excluded.revision,projection=excluded.projection,fingerprint=excluded.fingerprint,state=excluded.state,error=excluded.error`)
      .run(card.id,card.revision,projection,model,ready?'ready':'pending',ready?null:valid?.error??'not_prepared');
    if(ready)for(const [index,vector] of valid.vectors.entries()){
      const bytes=Buffer.alloc(WIDTH*4);vector.forEach((x,i)=>bytes.writeFloatLE(x,i*4));
      this.db.prepare('INSERT INTO vector_chunks VALUES (?,?,?,?,?)').run(card.id,card.revision,model,index,bytes);
    }
  }
  missing(card,model){
    fingerprint(model);
    return !this.db.prepare(`SELECT 1 FROM vector_state s WHERE id=? AND revision=? AND fingerprint=? AND state='ready'
      AND EXISTS (SELECT 1 FROM vector_chunks v WHERE v.id=s.id AND v.revision=s.revision AND v.fingerprint=s.fingerprint)`)
      .get(card.id,card.revision,model);
  }
  search(rows,query,{limit=10,threshold=0.74}={}){
    const model=fingerprint(query?.fingerprint);
    check(Number.isInteger(limit)&&limit>=1&&limit<=100,'invalid_limit');
    check(Number.isFinite(threshold)&&threshold>=-1&&threshold<=1,'invalid_threshold');
    check(query.vector===undefined||query.vectors===undefined,'invalid_vector');
    const queries=chunks(query.vectors??[query.vector]);let incomplete=false;const matches=[];
    for(const row of rows){
      const card=JSON.parse(row.body);
      if(this.missing(card,model)){incomplete=true;continue;}
      let score=-Infinity;
      for(const item of this.db.prepare('SELECT vector FROM vector_chunks WHERE id=? AND revision=? AND fingerprint=?').iterate(card.id,card.revision,model)){
        const bytes=Buffer.from(item.vector);
        if(bytes.length!==WIDTH*4){incomplete=true;continue;}
        const vector=Array.from({length:WIDTH},(_,i)=>bytes.readFloatLE(i*4));
        const norm=Math.hypot(...vector);if(!Number.isFinite(norm)||!norm){incomplete=true;continue;}
        for(const q of queries)score=Math.max(score,Math.max(-1,Math.min(1,q.reduce((sum,x,i)=>sum+x*vector[i],0)/norm)));
      }
      if(score>=threshold)matches.push({card,score});
    }
    matches.sort((a,b)=>b.score-a.score||(a.card.id<b.card.id?-1:a.card.id>b.card.id?1:0));
    return {cards:matches.slice(0,limit).map(x=>x.card),incomplete};
  }
}

/** Vector index bound to immutable learning cards (learning_vector_state / learning_vector_chunks). */
export class CardVectorIndex {
  constructor(db){
    this.db=db;
  }
  save(card,prepared){
    const cardId=card.cardId;
    const prior=this.db.prepare('SELECT * FROM learning_vector_state WHERE card_id=?').get(cardId);
    const text=cardText(card),projection=digest(text),value=preparedValues.get(prepared);
    const valid=value?.text===text?value:undefined;
    if(!valid?.vectors&&(!valid?.fingerprint||valid.fingerprint===prior?.fingerprint)&&prior?.projection===projection&&prior.state==='ready'){
      this.db.prepare('UPDATE learning_vector_state SET revision=? WHERE card_id=?').run(card.revision,cardId);
      return;
    }
    this.db.prepare('DELETE FROM learning_vector_chunks WHERE card_id=?').run(cardId);
    const ready=Boolean(valid?.vectors),model=valid?.fingerprint??'';
    this.db.prepare(`INSERT INTO learning_vector_state(card_id,revision,projection,fingerprint,state,error) VALUES (?,?,?,?,?,?)
      ON CONFLICT(card_id) DO UPDATE SET
      revision=excluded.revision,projection=excluded.projection,fingerprint=excluded.fingerprint,state=excluded.state,error=excluded.error`)
      .run(cardId,card.revision,projection,model,ready?'ready':'pending',ready?null:valid?.error??'not_prepared');
    if(ready)for(const [index,vector] of valid.vectors.entries()){
      const bytes=Buffer.alloc(WIDTH*4);vector.forEach((x,i)=>bytes.writeFloatLE(x,i*4));
      this.db.prepare('INSERT INTO learning_vector_chunks(card_id,fingerprint,chunk,vector) VALUES (?,?,?,?)').run(cardId,model,index,bytes);
    }
  }
  missing(cardId,model){
    fingerprint(model);
    return !this.db.prepare(`SELECT 1 FROM learning_vector_state s WHERE card_id=? AND fingerprint=? AND state='ready'
      AND EXISTS (SELECT 1 FROM learning_vector_chunks v WHERE v.card_id=s.card_id AND v.fingerprint=s.fingerprint)`)
      .get(cardId,model);
  }
  search(cards,query,{limit=10,threshold=0.74}={}){
    check(Number.isInteger(limit)&&limit>=1&&limit<=100,'invalid_limit');
    return this.rank(cards,query,threshold,limit);
  }
  rank(cards,query,threshold,limit=cards.length){
    const model=fingerprint(query?.fingerprint);
    check(Number.isFinite(threshold)&&threshold>=-1&&threshold<=1,'invalid_threshold');
    check(query.vector===undefined||query.vectors===undefined,'invalid_vector');
    const queries=chunks(query.vectors??[query.vector]);let incomplete=false;const matches=[];
    for(const card of cards){
      if(this.missing(card.cardId,model)){incomplete=true;continue;}
      let score=-Infinity;
      for(const item of this.db.prepare('SELECT vector FROM learning_vector_chunks WHERE card_id=? AND fingerprint=?').iterate(card.cardId,model)){
        const bytes=Buffer.from(item.vector);
        if(bytes.length!==WIDTH*4){incomplete=true;continue;}
        const vector=Array.from({length:WIDTH},(_,i)=>bytes.readFloatLE(i*4));
        const norm=Math.hypot(...vector);if(!Number.isFinite(norm)||!norm){incomplete=true;continue;}
        for(const q of queries)score=Math.max(score,Math.max(-1,Math.min(1,q.reduce((sum,x,i)=>sum+x*vector[i],0)/norm)));
      }
      if(score>=threshold)matches.push({card,score});
    }
    matches.sort((a,b)=>b.score-a.score||(a.card.cardId<b.card.cardId?-1:a.card.cardId>b.card.cardId?1:0));
    return {cards:matches.slice(0,limit).map(x=>x.card),incomplete};
  }
}
