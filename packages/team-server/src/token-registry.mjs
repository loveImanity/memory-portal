import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {check} from './domain.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const valid=token=>typeof token==='string'&&/^[A-Za-z0-9._~-]{20,256}$/u.test(token);

export function openTokenRegistry(dataDir,tokens,managementDigests=[]){
 check(Array.isArray(tokens)&&tokens.every(valid),'invalid_tokens');
 // Preserved configured-token receipt hash namespace for v4 store compatibility.
 const supplied=new Map(tokens.map(token=>[hash(token),`configured-${hash('membridge/configured/'+token)}`]));
 check(supplied.size===tokens.length,'duplicate_token');
 const reserved=new Set(managementDigests);
 for(const digest of reserved)check(!supplied.has(digest),'shared_token');
 mkdirSync(dataDir,{recursive:true,mode:0o700});
 const db=new DatabaseSync(join(dataDir,'credentials.sqlite'));
 try{
  db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS credentials (digest TEXT PRIMARY KEY, receipt_id TEXT NOT NULL UNIQUE) STRICT');
  const find=db.prepare('SELECT receipt_id FROM credentials WHERE digest=?');
  for(const digest of reserved)check(!find.get(digest),'shared_token');
  const add=db.prepare('INSERT INTO credentials(digest,receipt_id) VALUES(?,?)');
  return {
   authenticate(token){
    if(!valid(token))return undefined;
    const digest=hash(token);
    if(reserved.has(digest))return undefined;
    return supplied.get(digest)??find.get(digest)?.receipt_id;
   },
   issue(){
    let token,digest;
    do{token=randomBytes(32).toString('base64url');digest=hash(token);}
    while(reserved.has(digest)||supplied.has(digest)||find.get(digest));
    add.run(digest,randomUUID());return token;
   },
   close(){db.close();}
  };
 }catch(error){db.close();throw error;}
}
