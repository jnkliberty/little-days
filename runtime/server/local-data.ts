import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {ServerResponse} from 'node:http';
import type {BabyBuddyRequest} from './babybuddy.ts';
import type {Store} from './store.ts';
import type {Session} from './app.ts';
import {etagMatches,HttpError} from './http.ts';
import {permissionCode} from './records.ts';

type Row=Record<string,any>;
const models:Record<string,string>={children:'child',feedings:'feeding',pumping:'pumping',changes:'diaperchange',sleep:'sleep',medication:'medication',notes:'note',timers:'timer',weight:'weight',height:'height','head-circumference':'headcircumference',temperature:'temperature','tummy-times':'tummytime'};
const periods=new Set(['feedings','pumping','sleep','timers','tummy-times']);
const measurements=new Set(['weight','height','head-circumference']);
const common=['child','limit','offset','ordering'];
const filters:Record<string,string[]>={
  children:['id','slug','first_name','last_name','birth_date','birth_time','limit','offset','ordering'],
  feedings:[...common,'start','start_min','start_max','end','end_min','end_max','type','method'],
  pumping:[...common,'start','start_min','start_max','end','end_min','end_max'],
  sleep:[...common,'start','start_min','start_max','end','end_min','end_max'],
  'tummy-times':[...common,'start','start_min','start_max','end','end_min','end_max'],
  timers:[...common,'start','start_min','start_max','end','end_min','end_max','name','user'],
  changes:[...common,'date','date_min','date_max','wet','solid','color','amount'],
  medication:[...common,'date','date_min','date_max','name','dosage_unit'],
  notes:[...common,'date','date_min','date_max'],
  temperature:[...common,'date','date_min','date_max'],
  weight:[...common,'date'],height:[...common,'date'],'head-circumference':[...common,'date'],
};
const numeric=(value:unknown,min=1)=>{
  if(!/^\d+$/.test(String(value))||!Number.isSafeInteger(Number(value))||Number(value)<min)throw new HttpError(400,'Use a valid record number.');
  return Number(value);
};
const object=(value:unknown):value is Row=>!!value&&typeof value==='object'&&!Array.isArray(value);
function checkedTime(value:unknown,dateOnly=false):string{
  if(typeof value!=='string'||(dateOnly?!/^\d{4}-\d{2}-\d{2}$/.test(value):!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value))||!Number.isFinite(Date.parse(value)))throw new HttpError(400,'Use a valid date and time.');
  const normalized=new Date(value).toISOString();
  if(dateOnly&&normalized.slice(0,10)!==value)throw new HttpError(400,'Use a valid date.');
  return dateOnly?value:normalized;
}

export function createLocalData(db:DatabaseSync,store:Store){
  function resource(value:string):void{
    if(!Object.hasOwn(models,value))throw new HttpError(400,'Unknown record type.');
  }
  function permitted(userId:number,type:string):void{
    resource(type);
    if(!Number.isSafeInteger(userId)||!db.prepare('SELECT 1 FROM local_accounts WHERE user_id=?').get(userId))throw new HttpError(403,'This account is unavailable.');
    const grants=store.getSetting(`user:${userId}`,'permissions');
    if(!Array.isArray(grants)||!grants.includes(permissionCode(type,'view')))throw new HttpError(403,'This account cannot view these records.');
  }
  function user(session:Session):number{
    const saved=store.getSession(session.sessionId);
    if(!saved||saved.adult!==session.adult||saved.expiresAt<=Date.now())throw new HttpError(401,'Sign in again.');
    const account=db.prepare('SELECT username FROM local_accounts WHERE user_id=?').get(saved.babyBuddyUserId);
    if(!account||account.username!==saved.adult)throw new HttpError(401,'Sign in again.');
    return saved.babyBuddyUserId;
  }
  function get(type:string,id:number):Row|null{
    resource(type);numeric(id);
    const stored=db.prepare('SELECT body FROM local_records WHERE resource=? AND id=?').get(type,id);
    if(!stored)return null;
    const body=JSON.parse(String(stored.body));
    if(!object(body)||body.id!==id)throw new HttpError(500,'The stored record is not valid.');
    return body;
  }
  function validated(type:string,id:number,body:Row):{row:Row,child:number,time:string}{
    resource(type);
    if(!object(body)||(Object.hasOwn(body,'id')&&body.id!==id))throw new HttpError(400,'The record is not valid.');
    const child=type==='children'?id:numeric(object(body.child)?body.child.id:body.child);
    if(type!=='children'&&!get('children',child))throw new HttpError(400,'The child does not exist.');
    if(type==='timers'&&!db.prepare('SELECT 1 FROM local_accounts WHERE user_id=?').get(numeric(body.user)))throw new HttpError(400,'The timer owner does not exist.');
    const time=checkedTime(type==='children'?body.birth_date:periods.has(type)?body.start:measurements.has(type)?body.date:body.time,type==='children'||measurements.has(type));
    if(periods.has(type)&&type!=='timers'){
      checkedTime(body.end);
      if(Date.parse(body.end)<Date.parse(body.start))throw new HttpError(400,'The end precedes the start.');
    }
    const row={...body,id,...(type==='children'?{}:{child})};
    try{JSON.stringify(row);}catch{throw new HttpError(400,'The record is not valid.');}
    return {row,child,time};
  }
  function insert(type:string,body:Row):Row{
    resource(type);
    const last=db.prepare('SELECT MAX(id) AS value FROM local_records WHERE resource=?').get(type)?.value;
    const seq=db.prepare('SELECT last_id FROM local_sequences WHERE resource=?').get(type)?.last_id;
    const id=Math.max(Number(last)||0,Number(seq)||0)+1;
    numeric(id);
    const value=validated(type,id,body);
    db.prepare('INSERT INTO local_records(resource,id,child,occurred_at,body) VALUES(?,?,?,?,?)').run(type,id,value.child,value.time,JSON.stringify(value.row));
    db.prepare('INSERT INTO local_sequences(resource,last_id) VALUES(?,?) ON CONFLICT(resource) DO UPDATE SET last_id=excluded.last_id').run(type,id);
    return value.row;
  }
  function replace(type:string,id:number,body:Row):Row{
    if(!get(type,id))throw new HttpError(404,'Record not found.');
    const value=validated(type,id,body);
    db.prepare('UPDATE local_records SET child=?,occurred_at=?,body=? WHERE resource=? AND id=?').run(value.child,value.time,JSON.stringify(value.row),type,id);
    return value.row;
  }
  function remove(type:string,id:number):void{
    resource(type);numeric(id);
    if(type==='children'&&db.prepare("SELECT 1 FROM local_records WHERE child=? AND resource<>'children' LIMIT 1").get(id))throw new HttpError(409,'Remove the child records first.');
    db.prepare('DELETE FROM local_media WHERE resource=? AND id=?').run(type,id);
    db.prepare('DELETE FROM local_records WHERE resource=? AND id=?').run(type,id);
  }
  function read(userId:number,req:BabyBuddyRequest):any{
    if(req.method!=='GET')throw new HttpError(405,'This data interface is read only.');
    permitted(userId,req.resource);
    const type=req.resource;
    if(req.id!==undefined){
      let row:Row|null;
      if(type==='children'&&!/^\d+$/.test(String(req.id))){
        const stored=db.prepare("SELECT id FROM local_records WHERE resource='children' AND json_extract(body,'$.slug')=?").get(String(req.id));
        row=stored?get(type,Number(stored.id)):null;
      }else row=get(type,numeric(req.id));
      if(!row)throw new HttpError(404,'Record not found.');
      if(type==='notes'&&object(store.getEventMetadata(type,String(row.id))?.metadata)&& (store.getEventMetadata(type,String(row.id))!.metadata as Row).appType==='visit')permitted(userId,'children');
      return row;
    }
    const query=req.query||{},limit=numeric(query.limit??100),offset=numeric(query.offset??0,0);
    if(limit>1000||Object.keys(query).some(key=>!filters[type].includes(key)))throw new HttpError(400,'Use a valid record query.');
    const ordering=String(query.ordering||'id').split(',');
    if(ordering.some(key=>!['id','start','end','time','date','birth_date','name','first_name','last_name'].includes(key.replace(/^-/,''))))throw new HttpError(400,'Use a valid record order.');
    for(const [key,value] of Object.entries(query))if(/_(min|max)$/.test(key))checkedTime(value);
    // Narrow the indexed read to UTC days, then apply the inclusive timestamp checks below.
    // Imported values can have microseconds while new records use milliseconds.
    const low=query.start_min ?? query.date_min, high=query.start_max ?? query.date_max;
    const selected=query.child===undefined
      ? db.prepare('SELECT body FROM local_records WHERE resource=? ORDER BY id').all(type)
      : db.prepare('SELECT body FROM local_records WHERE resource=? AND child=? AND occurred_at>=? AND occurred_at<? ORDER BY id')
        .all(type,numeric(query.child),low ? checkedTime(low).slice(0,10) : '',high ? checkedTime(high).slice(0,10)+'T24' : 'Z');
    let rows=selected.map(stored=>JSON.parse(String(stored.body)) as Row);
    rows=rows.filter(row=>Object.entries(query).every(([key,value])=>{
      if(['limit','offset','ordering'].includes(key))return true;
      const range=/^(start|end|date)_(min|max)$/.exec(key);
      if(range){const actual=range[1]==='date'?row.time??row.date:row[range[1]];if(typeof actual!=='string')return false;return range[2]==='min'?Date.parse(actual)>=Date.parse(String(value)):Date.parse(actual)<=Date.parse(String(value));}
      const actual=key==='date'?row.date??row.time:row[key];
      if(type==='children'&&['first_name','last_name'].includes(key))return String(actual||'').toLocaleLowerCase().includes(String(value).toLocaleLowerCase());
      return String(actual)===String(value);
    }));
    rows.sort((a,b)=>{
      for(const field of ordering){const key=field.replace(/^-/,'');let cmp=key==='id'?a.id-b.id:['start','end','time','date','birth_date'].includes(key)?Date.parse(a[key])-Date.parse(b[key]):String(a[key]??'').localeCompare(String(b[key]??''));if(field[0]==='-')cmp=-cmp;if(cmp)return cmp;}
      return a.id-b.id;
    });
    const page=(at:number)=>'/api/'+type+'/?'+new URLSearchParams({...Object.fromEntries(Object.entries(query).map(([k,v])=>[k,String(v)])),limit:String(limit),offset:String(at)});
    return {count:rows.length,next:offset+limit<rows.length?page(offset+limit):null,previous:offset>0?page(Math.max(0,offset-limit)):null,results:rows.slice(offset,offset+limit)};
  }
  function saveMedia(type:string,id:number,photo:{bytes:Buffer,digest:string,mime:string}):void{
    if(!['notes','children'].includes(type)||!get(type,id)||!Buffer.isBuffer(photo.bytes)||!photo.bytes.length||photo.bytes.length>25*1024*1024||!['image/jpeg','image/png','image/webp'].includes(photo.mime)||photo.digest!==createHash('sha256').update(photo.bytes).digest('hex'))throw new HttpError(400,'The photo is not valid.');
    const bytes=photo.bytes;
    const mime=bytes.length>12&&bytes.subarray(0,3).equals(Buffer.from([255,216,255]))?'image/jpeg':bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))?'image/png':bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP'?'image/webp':null;
    if(mime!==photo.mime)throw new HttpError(400,'The photo type does not match its contents.');
    db.prepare('INSERT INTO local_media(resource,id,mime,digest,bytes) VALUES(?,?,?,?,?) ON CONFLICT(resource,id) DO UPDATE SET mime=excluded.mime,digest=excluded.digest,bytes=excluded.bytes').run(type,id,photo.mime,photo.digest,photo.bytes);
  }
  function listPhotos(session:Session,offsetParam:string|null){
    const who=user(session);permitted(who,'notes');
    const offset=numeric(offsetParam||0,0),child=store.getSetting('app','child') as Row|null;
    if(!child)return {photos:[],nextOffset:null};
    const rows=db.prepare("SELECT r.id,r.body FROM local_records r JOIN local_media m ON m.resource=r.resource AND m.id=r.id WHERE r.resource='notes' AND r.child=? ORDER BY r.occurred_at DESC,r.id DESC").all(child.id);
    const photos=rows.flatMap(stored=>{
      const row=JSON.parse(String(stored.body)),metadata=store.getEventMetadata('notes',String(stored.id))?.metadata as Row|null;
      if(metadata?.appType==='visit'||!row.image)return [];
      return [{id:'notes:'+row.id,time:row.time,url:'/api/photos/'+encodeURIComponent('notes:'+row.id),title:typeof metadata?.title==='string'?metadata.title:'',photoName:typeof metadata?.photoName==='string'?metadata.photoName:''}];
    });
    return {photos:photos.slice(offset,offset+100),nextOffset:offset+100<photos.length?offset+100:null};
  }
  function sendPhoto(session:Session,res:ServerResponse,id?:string):void{
    const who=user(session),type=id?'notes':'children';permitted(who,type);
    if(id&&!/^notes:[1-9]\d{0,15}$/.test(id))throw new HttpError(404,'Photo not found.');
    const child=store.getSetting('app','child') as Row|null,key=id?numeric(id.slice(6)):child?.id;
    const row=key?get(type,key):null;
    if(!child||!row||(type==='notes'?row.child:row.id)!==child.id)throw new HttpError(404,'Photo not found.');
    if(type==='notes'&&(store.getEventMetadata(type,String(key))?.metadata as Row|null)?.appType==='visit')permitted(who,'children');
    const media=db.prepare('SELECT mime,digest,bytes FROM local_media WHERE resource=? AND id=?').get(type,key);
    if(!media)throw new HttpError(404,'Photo not found.');
    const etag=`"${media.digest}"`,unchanged=etagMatches(res.req?.headers['if-none-match'],etag);
    res.writeHead(unchanged?304:200,{'content-type':String(media.mime),'cache-control':'private, no-cache',etag,'x-content-type-options':'nosniff','content-security-policy':"default-src 'none'; sandbox"});
    res.end(unchanged?undefined:Buffer.from(media.bytes as Uint8Array));
  }
  return {read,get,insert,replace,remove,saveMedia,listPhotos,sendPhoto};
}
