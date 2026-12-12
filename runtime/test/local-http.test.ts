import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,type ChildProcess} from 'node:child_process';
import {createServer as portServer} from 'node:net';
import {request as httpRequest} from 'node:http';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {createStore} from '../server/store.ts';

const ORIGIN='https://example.test';
const iso=(offset:number)=>new Date(Date.now()+offset).toISOString();
async function unusedPort(){
  const server=portServer();
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const address=server.address();assert.ok(address&&typeof address!=='string');
  await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  return address.port;
}

test('real SQLite entry point supports two phones and recovers accepted stops after restart', {timeout:60000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'little-days-http-')),file=join(dir,'household.sqlite');
  const processes=new Set<ChildProcess>();
  async function stop(child:ChildProcess){
    if(child.exitCode!==null||child.signalCode!==null){processes.delete(child);return;}
    await new Promise<void>(resolve=>{
      const timer=setTimeout(()=>child.kill('SIGKILL'),5000);
      child.once('exit',()=>{clearTimeout(timer);processes.delete(child);resolve();});
      child.kill('SIGTERM');
    });
  }
  t.after(async()=>{await Promise.all([...processes].map(stop));rmSync(dir,{recursive:true,force:true});});
  const setupDb=new DatabaseSync(file),setup=createStore(setupDb);
  setupDb.exec(readFileSync(new URL('../server/local.sql',import.meta.url),'utf8'));
  setup.putSetting('app','storageMode','sqlite-v1');
  setup.putSetting('app','people',['Owner','Caregiver']);
  setup.putSetting('app','unitContract',{verified:true,volume:'ml',temperature:'C',weight:'kg',length:'cm'});
  for(const [id,name] of [[17,'Owner'],[18,'Caregiver']] as const)setupDb.prepare('INSERT INTO local_accounts(user_id,username) VALUES(?,?)').run(id,name);
  const models=['child','feeding','pumping','diaperchange','sleep','medication','note','timer','temperature','weight','height','headcircumference','tummytime'];
  setup.putSetting('user:17','permissions',models.flatMap(model=>['view','add','change',...(model==='child'?[]:['delete'])].map(action=>`core.${action}_${model}`)));
  setup.putSetting('user:17','timerDeletePermission',true);
  setup.putSetting('user:18','permissions',['child','feeding','diaperchange','sleep','note','timer'].flatMap(model=>(model==='child'?['view']:['view','add','change']).map(action=>`core.${action}_${model}`)));
  setup.putSetting('user:18','timerDeletePermission',false);
  setup.close();
  const port=await unusedPort(),base=`http://127.0.0.1:${port}`;
  async function start(){
    const child=spawn(process.execPath,[fileURLToPath(new URL('../server/main.ts',import.meta.url))],{
      cwd:fileURLToPath(new URL('../',import.meta.url)),stdio:['ignore','pipe','pipe'],
      env:{LITTLE_DAYS_STORAGE:'sqlite',LITTLE_DAYS_DB:file,LITTLE_DAYS_ORIGIN:ORIGIN,LITTLE_DAYS_PASSCODE:'off',HOST:'127.0.0.1',PORT:String(port),TZ:'America/Mexico_City'},
    });
    processes.add(child);
    await new Promise<void>((resolve,reject)=>{
      let output='';
      const timer=setTimeout(()=>reject(new Error('The local server did not start. '+output)),12000);
      const failed=(code:number|null)=>{clearTimeout(timer);reject(new Error('The local server exited '+code+'. '+output));};
      child.once('error',error=>{clearTimeout(timer);reject(error);});
      child.once('exit',failed);
      child.stderr!.on('data',chunk=>{output=(output+String(chunk)).slice(-12000);});
      child.stdout!.on('data',chunk=>{
        output=(output+String(chunk)).slice(-12000);
        if(/Little Days .*started\./.test(output)){clearTimeout(timer);child.off('exit',failed);resolve();}
      });
    });
    return child;
  }
  let child=await start();
  assert.equal((await fetch(base+'/api/state')).status,401);
  async function phone(username:string){
    const boot=await fetch(base+'/api/session'),csrf=(await boot.json()).csrf;
    const login=await fetch(base+'/api/session',{method:'POST',headers:{origin:ORIGIN,'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify({username})});
    assert.equal(login.status,200);
    const body=await login.json(),cookie=login.headers.get('set-cookie')!.split(';')[0];
    assert.equal(body.me,username);
    const headers={cookie,origin:ORIGIN,'x-csrf-token':body.csrf};
    return {cookie,csrf:body.csrf,headers,async call(path:string,method='GET',data?:unknown){
      const response=await fetch(base+path,{method,headers:{...headers,...(data===undefined?{}:{'content-type':'application/json'})},body:data===undefined?undefined:JSON.stringify(data)});
      return {status:response.status,body:await response.json()};
    }};
  }
  const owner=await phone('Owner');
  assert.equal((await owner.call('/api/state')).body.child,null);
  const created=await owner.call('/api/children','POST',{operationId:randomUUID(),firstName:'Sample',birthDate:'2026-10-01',dueDate:''});
  assert.equal(created.status,200);assert.equal(created.body.status,'saved');
  const caregiver=await phone('Caregiver');
  assert.notEqual(owner.cookie,caregiver.cookie);assert.notEqual(owner.csrf,caregiver.csrf);
  const initial=(await caregiver.call('/api/state')).body;
  assert.equal(initial.child.firstName??initial.child.name,'Sample');
  assert.equal(initial.permissions.resources.changes.delete,false);
  const when=iso(-3600000),save={operationId:randomUUID(),event:{type:'diaper',kind:'W',time:when,note:'original'}};
  // The server has sent headers after the commit. Drop the reply body before the phone can read its receipt.
  await new Promise<void>((resolve,reject)=>{
    const request=httpRequest(base+'/api/events',{method:'POST',headers:{...owner.headers,'content-type':'application/json'}},response=>{assert.equal(response.statusCode,200);response.destroy();resolve();});
    request.once('error',reject);request.end(JSON.stringify(save));
  });
  const retry=await owner.call('/api/events','POST',save);
  assert.equal(retry.status,200);assert.equal(retry.body.status,'saved');
  const entries=(await owner.call('/api/state')).body.entries;
  assert.equal(entries.filter((entry:any)=>entry.type==='diaper').length,1);
  const original=entries.find((entry:any)=>entry.type==='diaper');
  assert.equal(typeof original.version,'string');
  const edited=await owner.call('/api/events/'+encodeURIComponent(original.id),'PATCH',{operationId:randomUUID(),event:{...save.event,note:'corrected',version:original.version}});
  assert.equal(edited.status,200);assert.equal(edited.body.status,'saved');
  const stale=await caregiver.call('/api/events/'+encodeURIComponent(original.id),'PATCH',{operationId:randomUUID(),event:{...save.event,kind:'D',version:original.version}});
  assert.equal(stale.status,409);assert.equal(stale.body.code,'stale_entry');assert.equal(stale.body.current.note,'corrected');
  assert.equal((await caregiver.call('/api/events/'+encodeURIComponent(original.id),'DELETE',{operationId:randomUUID(),version:stale.body.current.version})).status,403);
  assert.equal((await owner.call('/api/events','POST',{...save,event:{...save.event,note:'changed request'}})).status,409);

  const timer=await owner.call('/api/timers','POST',{operationId:randomUUID(),kind:'sleep',nap:true,start:iso(-60000)});
  assert.equal(timer.status,200);assert.equal(timer.body.status,'saved');
  const stopId=randomUUID(),stopped=await owner.call(`/api/timers/${timer.body.timerId}/stop`,'POST',{operationId:stopId});
  assert.equal(stopped.status,200);assert.equal(stopped.body.status,'pending');
  const deadline=Date.parse(stopped.body.undoUntil);assert.ok(Number.isFinite(deadline));
  await stop(child);
  const persisted=new DatabaseSync(file,{readOnly:true});
  assert.equal(persisted.prepare('SELECT count(*) AS n FROM local_stops WHERE operation_id=?').get(stopId)!.n,1);
  persisted.close();
  await delay(Math.max(0,deadline-Date.now()+100));
  child=await start();
  // No state or operation GET has reached the restarted service. Inspect persistence directly.
  const check=new DatabaseSync(file,{readOnly:true});
  try{
    const until=Date.now()+5000;
    while(check.prepare('SELECT state FROM operations WHERE id=?').get(stopId)?.state!=='saved'&&Date.now()<until)await delay(50);
    assert.equal(check.prepare('SELECT state FROM operations WHERE id=?').get(stopId)!.state,'saved');
    assert.equal(check.prepare('SELECT count(*) AS n FROM local_stops').get()!.n,0);
    assert.equal(check.prepare("SELECT count(*) AS n FROM local_records WHERE resource='timers'").get()!.n,0);
    assert.equal(check.prepare("SELECT count(*) AS n FROM local_records WHERE resource='sleep'").get()!.n,1);
  }finally{check.close();}
  const recovered=(await caregiver.call('/api/state')).body;
  assert.equal(recovered.sleepRun,null);assert.equal(recovered.entries.filter((entry:any)=>entry.type==='sleep').length,1);
  assert.equal((await owner.call(`/api/operations/${stopId}`)).body.status,'saved');

  const form=new FormData(),photoId=randomUUID();
  form.set('operationId',photoId);form.set('event',JSON.stringify({type:'note',text:'Photo note',title:'Smile',time:iso(-1000)}));
  form.set('file',new Blob([Buffer.from([137,80,78,71,13,10,26,10])],{type:'image/png'}),'smile.png');
  const uploaded=await fetch(base+'/api/photos',{method:'POST',headers:owner.headers,body:form});
  assert.equal(uploaded.status,200);assert.equal((await uploaded.json()).status,'saved');
  const gallery=await owner.call('/api/photos');assert.equal(gallery.status,200);assert.equal(gallery.body.photos.length,1);
  const image=await fetch(base+gallery.body.photos[0].url,{headers:owner.headers});
  assert.equal(image.status,200);assert.equal(image.headers.get('content-type'),'image/png');await image.arrayBuffer();
  await stop(child);
});
