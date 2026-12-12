import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createStore} from '../server/store.ts';
import {createLocalData} from '../server/local-data.ts';
import {createLocalTimers} from '../server/local-timers.ts';
import {transaction,putMapped,checkSleep} from '../server/local-common.ts';
import {HttpError} from '../server/http.ts';
import {mapEvent} from '../server/mapping.ts';

const base=Date.parse('2026-12-11T22:00:00Z'),iso=(at:number)=>new Date(at).toISOString();
const a={id:17,adult:'One'},b={id:18,adult:'Two'};
const models=['child','timer','feeding','pumping','sleep','diaperchange','tummytime','note'];
const all=models.flatMap(model=>['view','add','change','delete'].map(action=>`core.${action}_${model}`));
function fixture() {
  const dir=mkdtempSync(join(tmpdir(),'local-timers-')),path=join(dir,'care.sqlite');
  let clock=base,db:DatabaseSync,store:ReturnType<typeof createStore>,data:ReturnType<typeof createLocalData>,timers:ReturnType<typeof createLocalTimers>;
  function open() {
    db=new DatabaseSync(path);store=createStore(db);db.exec(readFileSync(new URL('../server/local.sql',import.meta.url),'utf8'));
    data=createLocalData(db,store);timers=createLocalTimers({db,store,data,now:()=>new Date(clock)});
  }
  open();
  db!.prepare('INSERT INTO local_accounts VALUES(?,?),(?,?)').run(a.id,a.adult,b.id,b.adult);
  store!.putSetting('app','people',[a.adult,b.adult]);
  store!.putSetting('app','unitContract',{verified:true,volume:'ml',temperature:'C',weight:'kg',length:'cm'});
  const child=data!.insert('children',{slug:'sample',first_name:'Sample',birth_date:'2026-10-01'});
  store!.putSetting('app','child',{id:child.id,slug:child.slug});
  for(const actor of [a,b]) {
    store!.putSetting(`user:${actor.id}`,'permissions',all);
    store!.createSession({sessionId:actor.adult.repeat(43),csrfToken:'c'.repeat(43),adult:actor.adult,babyBuddyUserId:actor.id,expiresAt:base+30*86400000});
  }
  function call(actor:typeof a,run:(p:any)=>any,values:any={}) {
    const operationId=values.operationId??randomUUID(),p={...values,operationId};
    return transaction(db!,()=>{
      const result={operationId,status:'saved',...run(p)};
      db!.prepare(`INSERT INTO operations(id,adult,resource,intent_json,request_json,metadata_json,state,created_at,updated_at)
        VALUES(?,?,'timers','{}',?,?,?, ?,?)`).run(operationId,actor.adult,JSON.stringify(p),JSON.stringify({local:true,digest:'test',result}),result.status,clock,clock);
      return result;
    });
  }
  return {get db(){return db!;},get store(){return store!;},get data(){return data!;},get timers(){return timers!;},call,
    session:(actor=a)=>({sessionId:actor.adult.repeat(43),csrfToken:'c'.repeat(43),adult:actor.adult}),
    advance:(ms:number)=>{clock+=ms;},clock:()=>clock,
    restart:()=>{db!.close();open();},close:()=>{db!.close();rmSync(dir,{recursive:true,force:true});}};
}

test('a frozen stop finishes once after database restart without either phone',()=>{
  const f=fixture();
  try {
    const start=f.call(a,p=>f.timers.start(a,p),{kind:'sleep',nap:true,start:iso(base-3600000)});
    const stop=f.call(a,p=>f.timers.change(a,start.timerId,'stop',p));
    assert.equal(stop.status,'pending');assert.equal(stop.undoUntil,iso(base+10000));
    assert.equal(f.timers.active(f.session()).sleepRun,null);
    assert.equal(f.timers.active(f.session(b)).pendingStops.length,1);
    f.restart();f.advance(10000);
    assert.deepEqual(f.timers.finishDue(),[stop.operationId]);assert.deepEqual(f.timers.finishDue(),[]);
    const saved=f.store.getOperation(stop.operationId)!;
    assert.equal(saved.state,'saved');
    const sleeps=f.data.read(a.id,{resource:'sleep',method:'GET'}).results;
    assert.equal(sleeps.length,1);assert.equal(sleeps[0].end,iso(base));
    assert.equal(f.timers.active(f.session()).sleepRun,null);
  } finally {f.close();}
});

test('Undo is actor-bound, repeatable before the deadline and unavailable after expiry',()=>{
  const f=fixture();
  try {
    const start=f.call(a,p=>f.timers.start(a,p),{kind:'sleep',nap:false,start:iso(base-3600000)});
    const stop=f.call(a,p=>f.timers.change(a,start.timerId,'stop',p));
    assert.throws(()=>transaction(f.db,()=>f.timers.undo(b,stop.operationId)),{status:404});
    assert.equal(transaction(f.db,()=>f.timers.undo(a,stop.operationId)).status,'cancelled');
    assert.equal(transaction(f.db,()=>f.timers.undo(a,stop.operationId)).status,'cancelled');
    f.advance(11000);assert.deepEqual(f.timers.finishDue(),[]);
    assert.ok(f.timers.active(f.session()).sleepRun);
    const again=f.call(a,p=>f.timers.change(a,start.timerId,'stop',p));
    f.advance(10000);
    assert.throws(()=>transaction(f.db,()=>f.timers.undo(a,again.operationId)),{status:409});
    f.timers.finishDue();assert.equal(f.data.read(a.id,{resource:'sleep',method:'GET'}).count,1);
  } finally {f.close();}
});

test('bottle and breast switches keep one session and validate amounts before reserving a stop',()=>{
  const f=fixture();
  try {
    const start=f.call(a,p=>f.timers.start(a,p),{kind:'feed',side:'bottle',start:iso(base-600000)});
    assert.throws(()=>f.call(a,p=>f.timers.change(a,start.timerId,'switch',p),{side:'L'}),{status:400});
    assert.ok(f.timers.active(f.session()).run);
    const first=f.call(a,p=>f.timers.change(a,start.timerId,'switch',p),{side:'L',amounts:{ml:60,milk:'formula'}});
    f.advance(10000);f.timers.finishDue();
    let timer=f.timers.active(f.session()).run;
    assert.equal(timer.side,'L');assert.equal(timer.sid,start.operationId);
    assert.equal(timer.startedAt,iso(base));
    f.advance(600000);
    f.call(a,p=>f.timers.change(a,timer.id,'side',p),{side:'B'});
    f.call(a,p=>f.timers.change(a,timer.id,'switch',p),{side:'R'});
    f.advance(10000);f.timers.finishDue();timer=f.timers.active(f.session()).run;
    f.advance(600000);f.call(a,p=>f.timers.change(a,timer.id,'stop',p));f.advance(10000);f.timers.finishDue();
    const feeds=f.data.read(a.id,{resource:'feedings',method:'GET'}).results;
    assert.equal(feeds.length,3);assert.equal(feeds[0].amount,60);
    assert.equal(new Set(feeds.map((row:any)=>(f.store.getEventMetadata('feedings',String(row.id))!.metadata as any).sessionId)).size,1);
    assert.equal(f.store.getOperation(first.operationId)!.state,'saved');
  } finally {f.close();}
});

test('pause and resume retain two sleep segments and exclude the awake gap across restart',()=>{
  const f=fixture();
  try {
    const start=f.call(a,p=>f.timers.start(a,p),{kind:'sleep',nap:true,start:iso(base-3600000)});
    const pause=f.call(a,p=>f.timers.change(a,start.timerId,'pause',p));
    f.advance(10000);f.timers.finishDue();f.restart();
    assert.equal(f.timers.active(f.session()).sleepPaused.id,pause.operationId);
    f.advance(600000);
    const resumed=f.call(a,p=>f.timers.paused(a,'resume',p),{pauseId:pause.operationId});
    assert.equal(f.timers.active(f.session()).sleepPaused,null);
    f.advance(600000);f.call(a,p=>f.timers.change(a,resumed.timerId,'stop',p));f.advance(10000);f.timers.finishDue();
    const sleeps=f.data.read(a.id,{resource:'sleep',method:'GET'}).results;
    assert.equal(sleeps.length,2);assert.equal(sleeps[0].end,iso(base));assert.equal(sleeps[1].start,iso(base+610000));
  } finally {f.close();}
});

test('permission loss or removed membership after acceptance restores the timer and fails the receipt',()=>{
  for(const mode of ['permission','membership']) {
    const f=fixture();
    try {
      const start=f.call(a,p=>f.timers.start(a,p),{kind:'sleep',nap:true,start:iso(base-3600000)});
      const stop=f.call(a,p=>f.timers.change(a,start.timerId,'stop',p));
      if(mode==='permission')f.store.putSetting('user:17','permissions',all.filter(value=>value!=='core.delete_timer'));
      else f.store.putSetting('app','people',[b.adult]);
      f.advance(10000);f.timers.finishDue();
      assert.equal(f.store.getOperation(stop.operationId)!.state,'failed');
      assert.ok(f.data.get('timers',Number(start.timerId)));
      assert.equal(f.data.read(b.id,{resource:'sleep',method:'GET'}).count,0);
    } finally {f.close();}
  }
});

test('a long timer requires correction, validates the corrected interval, then finishes with the frozen end',()=>{
  const f=fixture();
  try {
    const start=f.call(a,p=>f.timers.start(a,p),{kind:'sleep',nap:true,start:iso(base-3600000)});
    f.advance(25*3600000);
    const stop=f.call(a,p=>f.timers.change(a,start.timerId,'stop',p));
    assert.equal(stop.correctionRequired,true);assert.deepEqual(f.timers.finishDue(),[]);
    assert.throws(()=>transaction(f.db,()=>f.timers.correct(a,stop.operationId,{end:iso(base-3600001)})),{status:400});
    const result=transaction(f.db,()=>f.timers.correct(a,stop.operationId,{end:iso(base)}));
    assert.equal(result.undoUntil,iso(f.clock()+10000));
    f.advance(10000);f.timers.finishDue();
    assert.equal(f.data.read(a.id,{resource:'sleep',method:'GET'}).results[0].end,iso(base));
  } finally {f.close();}
});

test('other-adult interruption keeps the event, requires confirmation, and leaves sleep controllable',()=>{
  const f=fixture();
  try {
    const start=f.call(a,p=>f.timers.start(a,p),{kind:'sleep',nap:true,start:iso(base-3600000)});
    const wake=f.call(b,p=>{const write=mapEvent({type:'diaper',kind:'W',time:iso(base)},1,new Date(base),null).writes[0];const id=putMapped(f.store,f.data,b,write);return {id,...f.timers.interrupt(b,iso(base),p.operationId)};});
    assert.equal(wake.needsConfirmation,true);assert.equal(wake.eventSaved,true);
    assert.ok(f.timers.active(f.session()).sleepRun);assert.ok(f.timers.active(f.session(b)).sleepRun);
    f.restart();f.advance(60000);assert.deepEqual(f.timers.finishDue(),[]);
    const confirmed=transaction(f.db,()=>f.timers.confirmInterruption(b,wake.operationId));
    assert.equal(confirmed.status,'saved');assert.equal(confirmed.id,wake.id);assert.equal(confirmed.sleepEnded,true);
    assert.equal(f.data.read(b.id,{resource:'changes',method:'GET'}).count,1);
    assert.equal(f.data.read(b.id,{resource:'sleep',method:'GET'}).results[0].end,iso(base));
    assert.equal(transaction(f.db,()=>f.timers.confirmInterruption(b,wake.operationId)).id,wake.id);
    assert.equal(f.data.get('timers',Number(start.timerId)),null);
  } finally {f.close();}
});

test('undo of an interruption keeps the saved event and survives a lost reply',()=>{
  const f=fixture();
  try {
    f.call(a,p=>f.timers.start(a,p),{kind:'sleep',nap:true,start:iso(base-3600000)});
    const wake=f.call(b,p=>{
      const write=mapEvent({type:'diaper',kind:'W',time:iso(base)},1,new Date(base),null).writes[0];
      const id=putMapped(f.store,f.data,b,write);
      return {id,...f.timers.interrupt(b,iso(base),p.operationId)};
    });
    assert.equal(wake.status,'saved');
    assert.equal(wake.sleepPending,true);
    const answer=transaction(f.db,()=>f.timers.undo(b,wake.operationId));
    f.restart();
    const receipt=f.store.getOperation(wake.operationId)!;
    assert.equal(receipt.state,'saved');
    assert.equal((receipt.metadata as any).result.sleepCancelled,true);
    assert.equal((receipt.metadata as any).result.sleepPending,undefined);
    assert.equal(receipt.babyBuddyId,wake.id);
    assert.equal(f.data.read(b.id,{resource:'changes',method:'GET'}).count,1);
    assert.ok(f.timers.active(f.session(a)).sleepRun);
    assert.deepEqual(transaction(f.db,()=>f.timers.undo(b,wake.operationId)),answer);
  } finally {f.close();}
});

test('an ignored interruption resolves when the timer owner explicitly discards sleep',()=>{
  const f=fixture();
  try {
    const start=f.call(a,p=>f.timers.start(a,p),{kind:'sleep',nap:true,start:iso(base-3600000)});
    const wake=f.call(b,p=>({id:'changes:99',...f.timers.interrupt(b,iso(base),p.operationId)}));
    f.call(a,p=>f.timers.change(a,start.timerId,'discard',p));
    const receipt=f.store.getOperation(wake.operationId)!;
    assert.equal(receipt.state,'saved');assert.equal((receipt.metadata as any).result.sleepDiscarded,true);
    assert.equal((receipt.metadata as any).result.id,'changes:99');
    assert.equal(f.data.read(a.id,{resource:'sleep',method:'GET'}).count,0);
  } finally {f.close();}
});

test('running pumping leaves sleep active, while tummy time interrupts it and bath saves locally',()=>{
  const f=fixture();
  try {
    f.call(a,p=>f.timers.start(a,p),{kind:'sleep',nap:true,start:iso(base-3600000)});
    const pump=f.call(a,p=>f.timers.start(a,p),{kind:'pump',start:iso(base-600000)});
    assert.ok(f.timers.active(f.session()).sleepRun);
    assert.throws(()=>f.call(a,p=>f.timers.change(a,pump.timerId,'stop',p),{amounts:{leftMl:-1,rightMl:10}}),{status:400});
    f.call(a,p=>f.timers.change(a,pump.timerId,'stop',p),{amounts:{leftMl:10,rightMl:20}});
    const tummy=f.call(a,p=>f.timers.start(a,p),{kind:'tummy'});
    assert.equal(tummy.sleepEnded,true);assert.equal(f.timers.active(f.session()).sleepRun,null);
    f.advance(60000);f.call(a,p=>f.timers.change(a,tummy.timerId,'stop',p));
    const bath=f.call(a,p=>f.timers.start(a,p),{kind:'bath'});
    f.advance(60000);const stop=f.call(a,p=>f.timers.change(a,bath.timerId,'stop',p));
    f.advance(10000);f.timers.finishDue();
    assert.equal(f.data.read(a.id,{resource:'pumping',method:'GET'}).results[0].amount,30);
    assert.equal(f.data.read(a.id,{resource:'tummy-times',method:'GET'}).count,1);
    assert.equal(f.store.getAppEvent(stop.operationId)!.kind,'bath');
  } finally {f.close();}
});

test('pending sleep reserves its interval and blocks another stop or sleep start',()=>{
  const f=fixture();
  try {
    const start=f.call(a,p=>f.timers.start(a,p),{kind:'sleep',nap:true,start:iso(base-3600000)});
    f.call(a,p=>f.timers.change(a,start.timerId,'stop',p));
    assert.throws(()=>checkSleep(f.db,1,iso(base-1800000),iso(base+60000)),{status:400});
    assert.throws(()=>f.call(b,p=>f.timers.change(b,start.timerId,'stop',p),{confirmOther:true}),{status:409});
    assert.throws(()=>f.call(a,p=>f.timers.start(a,p),{kind:'sleep',nap:false}),{status:409});
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM local_stops').get()!.n,1);
  } finally {f.close();}
});

test('a switch finalization failure rolls back its saved segment and restores the original timer',()=>{
  const f=fixture();
  try {
    const start=f.call(a,p=>f.timers.start(a,p),{kind:'feed',side:'L',start:iso(base-600000)});
    const stop=f.call(a,p=>f.timers.change(a,start.timerId,'switch',p),{side:'R'});
    const insert=f.data.insert;
    f.data.insert=((type:string,body:any)=>{if(type==='timers')throw new HttpError(409,'Timer insertion refused.');return insert(type,body);}) as typeof insert;
    f.advance(10000);f.timers.finishDue();
    assert.equal(f.store.getOperation(stop.operationId)!.state,'failed');
    assert.equal(f.data.read(a.id,{resource:'feedings',method:'GET'}).count,0);
    assert.ok(f.data.get('timers',Number(start.timerId)));
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM local_stops').get()!.n,0);
  } finally {f.close();}
});

test('revocation also releases a correction with no deadline and restores control for another adult',()=>{
  const f=fixture();
  try {
    const start=f.call(a,p=>f.timers.start(a,p),{kind:'sleep',nap:true,start:iso(base-3600000)});
    f.advance(25*3600000);const stop=f.call(a,p=>f.timers.change(a,start.timerId,'stop',p));
    assert.equal(stop.correctionRequired,true);
    f.store.putSetting('app','people',[b.adult]);f.timers.finishDue();
    assert.equal(f.store.getOperation(stop.operationId)!.state,'failed');
    assert.ok(f.timers.active(f.session(b)).sleepRun);
    f.call(b,p=>f.timers.change(b,start.timerId,'discard',p),{confirmOther:true});
    assert.equal(f.timers.active(f.session(b)).sleepRun,null);
  } finally {f.close();}
});
