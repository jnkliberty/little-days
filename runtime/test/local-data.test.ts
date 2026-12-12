import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createStore} from '../server/store.ts';
import {createLocalData} from '../server/local-data.ts';

const session={sessionId:'S'.repeat(43),csrfToken:'C'.repeat(43),adult:'Parent'};
function fixture(){
  const db=new DatabaseSync(':memory:'),store=createStore(db);
  db.exec(readFileSync(new URL('../server/local.sql',import.meta.url),'utf8'));
  db.prepare('INSERT INTO local_accounts(user_id,username) VALUES(?,?)').run(17,'Parent');
  store.createSession({...session,babyBuddyUserId:17,expiresAt:Date.now()+60000});
  store.putSetting('user:17','permissions',['child','timer','sleep','note','height','diaperchange'].map(model=>'core.view_'+model));
  const data=createLocalData(db,store);
  const child=data.insert('children',{slug:'sample-child',first_name:'Sample',birth_date:'2026-01-01'});
  store.putSetting('app','child',{id:child.id,slug:child.slug});
  return {db,store,data,child,close(){store.close();}};
}

test('local reads enforce membership, permission, child filters, inclusive times and pagination',()=>{
  const f=fixture(),{data,child,store}=f;
  try{
    const other=data.insert('children',{slug:'other',first_name:'Other',birth_date:'2026-01-01'});
    const body={child:child.id,start:'2026-12-11T14:00:00Z',end:'2026-12-11T15:00:00Z',nap:true};
    const first=data.insert('sleep',body),second=data.insert('sleep',{...body,start:'2026-12-11T15:00:00Z',end:'2026-12-11T16:00:00Z'});
    data.insert('sleep',{...body,child:other.id});
    assert.equal(data.read(17,{resource:'children',method:'GET',id:child.slug}).id,child.id);
    assert.equal(data.read(17,{resource:'sleep',method:'GET',id:String(first.id)}).nap,true);
    const page=data.read(17,{resource:'sleep',method:'GET',query:{child:child.id,start_min:body.start,start_max:second.start,limit:1,offset:1,ordering:'start'}});
    assert.equal(page.count,2);assert.equal(page.results.length,1);assert.equal(page.results[0].id,second.id);
    assert.equal(page.next,null);assert.ok(page.previous);
    const utc=data.insert('sleep',{...body,start:'2026-12-11T09:30:00-06:00',end:'2026-12-11T10:30:00-06:00'});
    assert.equal(data.read(17,{resource:'sleep',method:'GET',query:{child:child.id,ordering:'-start',limit:1}}).results[0].id,utc.id);
    assert.throws(()=>data.read(17,{resource:'sleep',method:'POST',body}),{status:405});
    assert.throws(()=>data.read(99,{resource:'sleep',method:'GET'}),{status:403});
    store.putSetting('user:17','permissions',['core.view_child']);
    assert.throws(()=>data.read(17,{resource:'sleep',method:'GET'}),{status:403});
    assert.throws(()=>data.read(17,{resource:'children',method:'GET',id:'missing'}),{status:404});
  }finally{f.close();}
});

test('local rows allocate IDs, replace completely, validate data and roll back with the caller',()=>{
  const f=fixture(),{data,db,child}=f;
  try{
    const row=data.insert('changes',{child:child.id,time:'2026-12-11T15:00:00Z',wet:true,solid:false,notes:'old'});
    const changed=data.replace('changes',row.id,{child:child.id,time:row.time,wet:false,solid:true});
    assert.equal(changed.id,row.id);assert.equal(changed.notes,undefined);
    assert.throws(()=>data.replace('changes',row.id,{...changed,id:99}),{status:400});
    assert.throws(()=>data.insert('changes',{child:999,time:row.time}),{status:400});
    assert.throws(()=>data.insert('changes',{child:child.id,time:'invalid'}),{status:400});
    assert.throws(()=>data.read(17,{resource:'changes',method:'GET',query:{limit:-1}}),{status:400});
    assert.throws(()=>data.read(17,{resource:'changes',method:'GET',query:{ordering:'unknown'}}),{status:400});
    assert.throws(()=>data.read(17,{resource:'changes',method:'GET',query:{date_min:'invalid'}}),{status:400});
    db.exec('BEGIN IMMEDIATE');const pending=data.insert('changes',{child:child.id,time:row.time});db.exec('ROLLBACK');
    assert.equal(data.get('changes',pending.id),null);
    data.remove('changes',row.id);assert.equal(data.get('changes',row.id),null);
    assert.ok(data.insert('changes',{child:child.id,time:row.time}).id>row.id);
  }finally{f.close();}
});

test('date and timer queries use the same filters as record and alert readers',()=>{
  const f=fixture(),{data,child}=f;
  try{
    data.insert('height',{child:child.id,date:'2026-12-10',height:55});
    data.insert('height',{child:child.id,date:'2026-12-11',height:56});
    assert.equal(data.read(17,{resource:'height',method:'GET',query:{date:'2026-12-11'}}).results[0].height,56);
    data.insert('timers',{child:child.id,user:17,name:'Sleep',start:'2026-12-11T15:00:00Z'});
    assert.equal(data.read(17,{resource:'timers',method:'GET',query:{child:child.id,user:17,name:'Sleep'}}).count,1);
    assert.equal(data.read(17,{resource:'timers',method:'GET',query:{user:18}}).count,0);
  }finally{f.close();}
});

test('photo reads validate sessions, restrict child and visit access, and support private revalidation',()=>{
  const f=fixture(),{data,store,child}=f;
  const bytes=Buffer.from([137,80,78,71,13,10,26,10]),photo={bytes,mime:'image/png',digest:createHash('sha256').update(bytes).digest('hex')};
  const send=(id?:string,etag?:string)=>{
    let status=0,headers:any,body:any;
    data.sendPhoto(session,{req:{headers:{'if-none-match':etag}},writeHead:(s:number,h:any)=>{status=s;headers=h;},end:(b:any)=>{body=b;}} as any,id);
    return {status,headers,body};
  };
  try{
    const note=data.insert('notes',{child:child.id,time:'2026-12-11T15:00:00Z',note:'hello',image:true});
    store.putEventMetadata({resource:'notes',babyBuddyId:String(note.id),adult:session.adult,metadata:{title:'Smile',photoName:'smile.png'}});
    data.saveMedia('notes',note.id,photo);data.saveMedia('children',child.id,photo);
    assert.throws(()=>data.saveMedia('notes',note.id,{...photo,mime:'image/jpeg'}),{status:400});
    data.saveMedia('notes',note.id,photo);
    const listing=data.listPhotos(session,null);
    assert.equal(listing.photos.length,1);assert.equal(listing.photos[0].title,'Smile');
    assert.equal(listing.photos[0].url,'/api/photos/'+encodeURIComponent('notes:'+note.id));
    const image=send('notes:'+note.id);
    assert.equal(image.status,200);assert.deepEqual(Buffer.from(image.body),bytes);
    assert.equal(image.headers['cache-control'],'private, no-cache');
    assert.equal(send('notes:'+note.id,image.headers.etag).status,304);
    assert.equal(send().status,200);
    store.putEventMetadata({resource:'notes',babyBuddyId:String(note.id),adult:session.adult,metadata:{appType:'visit'}});
    assert.equal(data.listPhotos(session,null).photos.length,0);
    store.putSetting('user:17','permissions',['core.view_note']);
    assert.throws(()=>send('notes:'+note.id),{status:403});
    assert.throws(()=>send(),{status:403});
    assert.throws(()=>data.listPhotos(session,'-1'),{status:400});
    store.deleteSession(session.sessionId);
    assert.throws(()=>data.listPhotos(session,null),{status:401});
    data.remove('notes',note.id);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM local_media WHERE resource='notes'").get()!.n,0);
  }finally{f.close();}
});

test('photo pagination is stable and metadata stays in the shared transaction',()=>{
  const f=fixture(),{data,store,child,db}=f;
  const bytes=Buffer.from([137,80,78,71,13,10,26,10]),photo={bytes,mime:'image/png',digest:createHash('sha256').update(bytes).digest('hex')};
  try{
    for(let i=0;i<101;i++){
      const row=data.insert('notes',{child:child.id,time:'2026-12-11T15:00:00Z',note:'photo',image:true});
      data.saveMedia('notes',row.id,photo);
    }
    const first=data.listPhotos(session,null),second=data.listPhotos(session,String(first.nextOffset));
    assert.equal(first.photos.length,100);assert.equal(second.photos.length,1);
    assert.equal(second.nextOffset,null);
    assert.equal(new Set([...first.photos,...second.photos].map(row=>row.id)).size,101);
    db.exec('BEGIN IMMEDIATE');
    const row=data.insert('notes',{child:child.id,time:'2026-12-11T15:01:00Z',note:'temporary',image:true});
    store.putEventMetadata({resource:'notes',babyBuddyId:String(row.id),adult:session.adult,metadata:{title:'temporary'}});
    data.saveMedia('notes',row.id,photo);
    db.exec('ROLLBACK');
    assert.equal(data.get('notes',row.id),null);
    assert.equal(store.getEventMetadata('notes',String(row.id)),null);
    assert.equal(db.prepare('SELECT 1 FROM local_media WHERE resource=? AND id=?').get('notes',row.id),undefined);
  }finally{f.close();}
});
