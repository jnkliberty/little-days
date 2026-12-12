import type {DatabaseSync} from 'node:sqlite';
import type {Store} from './store.ts';
import type {Session} from './app.ts';
import type {createLocalData} from './local-data.ts';
import {HttpError} from './http.ts';
import {instant,mapEvent,relativeMinutes,type MappedWrite,type UnitContract} from './mapping.ts';
import {localActor,grant,need,transaction,putMapped,checkSleep,childId,updateResult,type LocalActor} from './local-common.ts';

type Row=Record<string,any>;
type Stop={timer_id:number,operation_id:string,user_id:number,deadline:number|null,event_json:string,next_side:string|null,pause:number,kind:string};
const kinds=['feed','sleep','pump','tummy','bath'];
const sides=['L','R','B','bottle'];
const object=(value:unknown):Row|null=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Row:null;
const resource=(kind:string)=>({feed:'feedings',sleep:'sleep',pump:'pumping',tummy:'tummy-times',bath:'tummy-times'} as Row)[kind];
const MAX_PERIOD=86400000,UNDO=10000;

export function createLocalTimers({db,store,data,now=()=>new Date()}:{db:DatabaseSync,store:Store,data:ReturnType<typeof createLocalData>,now?:()=>Date}) {
  const current=()=>now().getTime();
  function note(value:unknown,fallback=''):string {
    if(value===undefined)return fallback;
    if(typeof value!=='string'||value.length>2000)throw new HttpError(400,'Check the timer note.');
    return value;
  }
  function id(value:unknown):number {
    if(!/^[1-9]\d*$/.test(String(value))||!Number.isSafeInteger(Number(value)))throw new HttpError(400,'Choose a valid timer.');
    return Number(value);
  }
  function opId(value:unknown):string {
    if(typeof value!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))throw new HttpError(400,'Use a valid operation ID.');
    return value;
  }
  function actorChecked(actor:LocalActor):LocalActor {return localActor(db,store,actor.id,actor.adult);}
  const pausedSleep=()=>{
    const pause=object(store.getSetting('app','sleepPaused'));
    return pause?.childId===childId(store)?pause:null;
  };
  const pending=(timer:number)=>db.prepare('SELECT * FROM local_stops WHERE timer_id=?').get(timer) as Stop|undefined;
  const pendingOperation=(operationId:string)=>db.prepare('SELECT * FROM local_stops WHERE operation_id=?').get(operationId) as Stop|undefined;
  function metadata(timer:number):Row {
    const saved=store.getEventMetadata('timers',String(timer)),meta=object(saved?.metadata);
    if(!saved||!meta||!kinds.includes(meta.kind))throw new HttpError(409,'This timer has no saved app metadata.');
    return meta;
  }
  function rows():Row[] {
    return db.prepare("SELECT body FROM local_records WHERE resource='timers' AND child=? ORDER BY id").all(childId(store)).map(row=>JSON.parse(String(row.body)));
  }
  function timerFor(actor:LocalActor,timerId:string,action:string,p:Row):Row {
    actorChecked(actor);need(store,actor,'timers','view');need(store,actor,'timers',action);
    const timer=data.get('timers',id(timerId));
    if(!timer||Number(timer.child)!==childId(store))throw new HttpError(404,'Timer not found.');
    const owner=store.getEventMetadata('timers',String(timer.id));
    if((Number(timer.user)!==actor.id||owner?.adult!==actor.adult)&&p.confirmOther!==true)throw new HttpError(409,'Confirm that you want to change the other adult’s timer.');
    return timer;
  }
  function assertFree(timer:number) {
    if(pending(timer))throw new HttpError(409,'This timer is already stopping. Check its status.');
  }
  function time(value:unknown,startOnly=false,futureSlack=0):string {
    const at=instant(value).getTime(),nowMs=current();
    if(startOnly&&(at<nowMs-43200000||at>nowMs+60000))throw new HttpError(400,'Choose a start time in the last 12 hours.');
    if(!startOnly&&at>nowMs+futureSlack)throw new HttpError(400,'Choose an end before now.');
    return new Date(Math.min(at,nowMs)).toISOString();
  }
  function eventFor(timer:Row,meta:Row,end:string,p:Row):Row {
    const base={start:timer.start,end,note:note(p.note,meta.note??'')};
    if(meta.kind==='sleep')return {type:'sleep',nap:meta.nap,...base};
    if(meta.kind==='feed') {
      const sid=meta.sessionId??`timer:${timer.id}`;
      if(meta.side!=='bottle')return {type:'feed',side:meta.side,sid,...base};
      const amounts=object(p.amounts);
      if(typeof amounts?.ml!=='number'||!Number.isFinite(amounts.ml)||amounts.ml<=0||!['breast','formula'].includes(amounts.milk))throw new HttpError(400,'Choose a milk type and enter an amount.');
      return {type:'bottle',ml:amounts.ml,milk:amounts.milk,sid,...base};
    }
    if(meta.kind==='pump') {
      const amounts=object(p.amounts),left=amounts?.leftMl,right=amounts?.rightMl;
      if(typeof left!=='number'||typeof right!=='number'||!Number.isFinite(left)||!Number.isFinite(right)||left<0||right<0||left+right<=0)throw new HttpError(400,'Enter a positive pumping amount for at least one side.');
      return {type:'pump',leftMl:left,rightMl:right,...base};
    }
    return {type:'other',what:meta.kind,completed:true,...base};
  }
  function mapped(actor:LocalActor,event:Row,ownTimer=0):MappedWrite|Row {
    const config=childId(store),value=mapEvent(event,config,now(),store.getSetting('app','unitContract') as UnitContract);
    const write=value.writes[0];
    const type=write?.resource??'tummy-times';
    need(store,actor,type,'view');need(store,actor,type,'add');
    if(write?.resource==='sleep')checkSleep(db,config,String(write.body.start),String(write.body.end),undefined,ownTimer);
    return write??{local:value.local};
  }
  function saveEvent(actor:LocalActor,event:Row,ownTimer=0):string {
    const write=mapped(actor,event,ownTimer);
    if(write.local) {
      const key=opId(event._operationId),local=write.local;
      store.putAppEvent({id:key,adult:actor.adult,kind:local.kind,occurredAt:local.occurredAt,details:local.details});
      return `app:${key}`;
    }
    return putMapped(store,data,actor,write as MappedWrite);
  }
  function deleteTimer(timer:number) {data.remove('timers',timer);store.deleteEventMetadata('timers',String(timer));}
  function createTimer(actor:LocalActor,meta:Row,at:string):Row {
    need(store,actor,'timers','add');need(store,actor,'timers','view');
    need(store,actor,resource(meta.kind),'view');need(store,actor,resource(meta.kind),'add');
    if(rows().some(row=>metadata(row.id).kind===meta.kind))throw new HttpError(409,'A timer of this type is already active.');
    const row=data.insert('timers',{child:childId(store),user:actor.id,start:at,name:'Little Days activity'});
    store.putEventMetadata({resource:'timers',babyBuddyId:String(row.id),adult:actor.adult,metadata:meta});
    return row;
  }
  function normalize(p:Row):Row {
    if(!kinds.includes(p.kind))throw new HttpError(400,'Choose a supported timer type.');
    const meta:Row={kind:p.kind,note:note(p.note)};
    if(p.side!==undefined) {
      const side=p.side==='left'?'L':p.side==='right'?'R':p.side;
      if(p.kind!=='feed'||!sides.includes(side))throw new HttpError(400,'Choose a valid feeding side.');
      meta.side=side;
    }
    if(p.kind==='feed'&&!meta.side)throw new HttpError(400,'Choose a feeding side.');
    if(p.nap!==undefined&&(p.kind!=='sleep'||typeof p.nap!=='boolean'))throw new HttpError(400,'Choose a valid nap value.');
    if(p.kind==='sleep'&&typeof p.nap!=='boolean')throw new HttpError(400,'Choose a nap or overnight sleep.');
    if(p.kind==='sleep')meta.nap=p.nap;
    if(p.kind==='feed')meta.sessionId=opId(p.operationId);
    return meta;
  }
  function start(actor:LocalActor,p:Row):Row {
    actorChecked(actor);opId(p.operationId);
    if(p.pauseId!==undefined)throw new HttpError(400,'Use Resume nap to continue a paused nap.');
    const meta=normalize(p),at=p.start===undefined?now().toISOString():time(p.start,true);
    if(meta.kind==='sleep') {
      if(pausedSleep())throw new HttpError(409,'Resume or end the paused nap before starting another sleep timer.');
      if(Date.parse(at)<current())checkSleep(db,childId(store),at,now().toISOString());
    }
    const timer=createTimer(actor,meta,at);
    const interruption=['feed','tummy','bath'].includes(meta.kind)?interrupt(actor,at,p.operationId,p.confirmOther===true):{};
    return {status:'saved',timerId:String(timer.id),...interruption};
  }
  function existingResult(operationId:string):Row {
    const op=store.getOperation(operationId);
    return object(object(op?.metadata)?.result)??{};
  }
  function settledResult(operationId:string):Row {
    const {undoUntil,correctionRequired,needsConfirmation,warning,pendingOperation,sleepOperationId,sleepPending,...result}=existingResult(operationId);
    return result;
  }
  function stopResult(stop:Stop):Row {
    const event=JSON.parse(stop.event_json),correction=stop.deadline===null&&Date.parse(event.end)-Date.parse(event.start)>MAX_PERIOD;
    return {...settledResult(stop.operation_id),status:'pending',operationId:stop.operation_id,correctionRequired:correction,
      ...(stop.deadline!==null?{undoUntil:new Date(stop.deadline).toISOString()}:{}),
      ...(correction?{correctionRequired:true,timerId:String(stop.timer_id),start:event.start,maxEnd:new Date(Date.parse(event.start)+MAX_PERIOD).toISOString()}:{}),
      ...(event._interruption ? {eventSaved:true,sleepOperationId:stop.operation_id,sleepPending:true,
        ...(!event._confirmed || correction ? {status:'saved',needsConfirmation:!event._confirmed,warning:'The event saved. Sleep still needs attention.'} : {})} : {})};
  }
  function reserve(actor:LocalActor,timer:Row,meta:Row,event:Row,p:Row,nextSide:string|null,pause:boolean):Row {
    const span=Date.parse(event.end)-Date.parse(event.start);
    if(!(span>0))throw new HttpError(400,'Choose an end after the start.');
    const correction=span>MAX_PERIOD;
    if(!correction)mapped(actor,event,timer.id);
    const deadline=correction?null:current()+UNDO;
    db.prepare('INSERT INTO local_stops VALUES(?,?,?,?,?,?,?,?)').run(timer.id,opId(p.operationId),actor.id,deadline,JSON.stringify(event),nextSide,Number(pause),meta.kind);
    return stopResult(pending(timer.id)!);
  }
  function change(actor:LocalActor,timerId:string,action:string,p:Row):Row {
    const timer=timerFor(actor,timerId,action==='side'||action==='start-time'?'change':'delete',p),meta=metadata(timer.id);
    const waiting=pending(timer.id),waitingEvent=waiting&&JSON.parse(waiting.event_json);
    if(waiting&&waitingEvent._interruption&&waitingEvent._confirmed!==true) {
      db.prepare('DELETE FROM local_stops WHERE operation_id=?').run(waiting.operation_id);
      updateResult(db,waiting.operation_id,{...settledResult(waiting.operation_id),status:'saved',eventSaved:true,sleepEnded:false,sleepCancelled:true,...(action==='discard'?{sleepDiscarded:true}:{}),needsConfirmation:false});
    }
    assertFree(timer.id);opId(p.operationId);
    if(action==='discard') {deleteTimer(timer.id);return {status:'saved',sleepDiscarded:meta.kind==='sleep'};}
    if(action==='start-time') {
      const at=time(p.start,true);
      if(meta.kind==='sleep'&&Date.parse(at)<current())checkSleep(db,childId(store),at,now().toISOString(),undefined,timer.id);
      data.replace('timers',timer.id,{...timer,start:at});return {status:'saved',timerId:String(timer.id)};
    }
    const side=p.side==='left'?'L':p.side==='right'?'R':p.side;
    if(action==='side') {
      if(meta.kind!=='feed'||meta.side==='bottle'||!['L','R','B'].includes(side))throw new HttpError(400,'Choose a valid breast side.');
      store.putEventMetadata({resource:'timers',babyBuddyId:String(timer.id),adult:store.getEventMetadata('timers',String(timer.id))!.adult,metadata:{...meta,side}});
      return {status:'saved',timerId:String(timer.id)};
    }
    if(!['stop','pause','switch'].includes(action))throw new HttpError(400,'Unknown timer action.');
    if(action==='pause'&&meta.kind!=='sleep')throw new HttpError(400,'Choose a sleep timer.');
    if(action==='switch'&&(meta.kind!=='feed'||!['L','R','bottle'].includes(side)||side===meta.side))throw new HttpError(400,'Choose a different feeding side.');
    if(meta.kind!=='pump'&&meta.side!=='bottle'&&p.amounts!==undefined)throw new HttpError(400,'Amounts are only valid for a pump or bottle timer.');
    if(action==='switch')need(store,actor,'timers','add');
    const at=p.at===undefined?now().toISOString():time(p.at,false,action==='switch'?60000:0);
    const event=eventFor(timer,meta,at,p);
    return reserve(actor,timer,meta,event,p,action==='switch'?side:null,action==='pause');
  }
  function paused(actor:LocalActor,action:string,p:Row):Row {
    actorChecked(actor);const pause=pausedSleep();
    if(!pause||pause.id!==p.pauseId)throw new HttpError(409,'This nap is no longer paused. Refresh its status.');
    if(action==='end') {
      need(store,actor,'timers','delete');
      if(pause.by!==actor.adult&&p.confirmOther!==true)throw new HttpError(409,'Confirm that you want to end the other adult’s nap.');
      store.putSetting('app','sleepPaused',null);return {status:'saved'};
    }
    if(action!=='resume')throw new HttpError(400,'Unknown paused-sleep action.');
    const timer=createTimer(actor,{kind:'sleep',nap:pause.nap,note:pause.note??''},now().toISOString());
    store.putSetting('app','sleepPaused',null);return {status:'saved',timerId:String(timer.id)};
  }
  function interrupt(actor:LocalActor,cutoff:string,operationId:string,confirmOther=false):Row {
    actorChecked(actor);const end=time(cutoff);
    const timer=rows().find(row=>metadata(row.id).kind==='sleep'&&Date.parse(row.start)<Date.parse(end)&&!pending(row.id));
    if(!timer)return {};
    const meta=metadata(timer.id),event={...eventFor(timer,meta,end,{}),_interruption:true,_confirmed:confirmOther||Number(timer.user)===actor.id};
    if(!grant(store,actor,'timers','delete')||!grant(store,actor,'sleep','view')||!grant(store,actor,'sleep','add'))return {eventSaved:true,sleepEnded:false,sleepNeedsAttention:true,warning:'The event saved. This adult cannot end sleep.'};
    if(Date.parse(event.end)-Date.parse(event.start)>MAX_PERIOD) {
      const result=reserve(actor,timer,meta,event,{operationId},null,false);
      return {...result,eventSaved:true,correctionRequired:true,start:event.start,maxEnd:new Date(Date.parse(event.start)+MAX_PERIOD).toISOString()};
    }
    try {mapped(actor,event,timer.id);}
    catch(error) {if(error instanceof HttpError&&[400,409].includes(error.status))return {eventSaved:true,sleepEnded:false,sleepNeedsAttention:true,warning:'The event saved. Correct sleep before ending it.'};throw error;}
    if(!event._confirmed) {
      db.prepare('INSERT INTO local_stops VALUES(?,?,?,?,?,?,?,?)').run(timer.id,opId(operationId),actor.id,null,JSON.stringify(event),null,0,'sleep');
      return stopResult(pending(timer.id)!);
    }
    const sleepId=saveEvent(actor,event,timer.id);deleteTimer(timer.id);
    return {eventSaved:true,sleepEnded:true,sleepId};
  }
  function finish(stop:Stop,actor:LocalActor):Row {
    const timer=data.get('timers',stop.timer_id);
    if(!timer||Number(timer.child)!==childId(store))throw new HttpError(409,'The timer no longer exists.');
    need(store,actor,'timers','delete');
    if(stop.next_side)need(store,actor,'timers','add');
    const event=JSON.parse(stop.event_json),id=saveEvent(actor,{...event,_operationId:stop.operation_id},stop.timer_id);
    const previous=settledResult(stop.operation_id),meta=metadata(stop.timer_id);
    deleteTimer(stop.timer_id);
    db.prepare('DELETE FROM local_stops WHERE operation_id=?').run(stop.operation_id);
    let extra:Row={};
    if(stop.pause)store.putSetting('app','sleepPaused',{id:stop.operation_id,childId:childId(store),by:actor.adult,nap:meta.nap,note:event.note,pausedAt:event.end});
    if(stop.next_side) {
      const next=createTimer(actor,{kind:'feed',side:stop.next_side,sessionId:meta.sessionId??event.sid,note:event.note},event.end);
      extra.timerId=String(next.id);
    }
    return {...previous,status:'saved',operationId:stop.operation_id,...(event._interruption?{eventSaved:true,sleepEnded:true,sleepId:id,needsConfirmation:false}: {id}),...extra};
  }
  function finishDue():string[] {
    const due=db.prepare('SELECT operation_id FROM local_stops ORDER BY deadline,timer_id').all(),done:string[]=[];
    for(const row of due)transaction(db,()=>{
      const stop=pendingOperation(String(row.operation_id));
      if(!stop)return;
      const event=JSON.parse(stop.event_json);
      let result;
      db.exec('SAVEPOINT local_due');
      try {
        const actor=localActor(db,store,stop.user_id);
        need(store,actor,'timers','view');need(store,actor,'timers','delete');need(store,actor,resource(stop.kind),'view');need(store,actor,resource(stop.kind),'add');
        if(stop.next_side)need(store,actor,'timers','add');
        if(stop.deadline===null||stop.deadline>current()||event._interruption&&event._confirmed!==true){db.exec('RELEASE local_due');return;}
        result=finish(stop,actor);db.exec('RELEASE local_due');
      }
      catch(error) {
        if(!(error instanceof HttpError)||error.status>=500)throw error;
        db.exec('ROLLBACK TO local_due');db.exec('RELEASE local_due');
        db.prepare('DELETE FROM local_stops WHERE operation_id=?').run(stop.operation_id);
        result={...settledResult(stop.operation_id),operationId:stop.operation_id,
          ...(event._interruption ? {status:'saved',eventSaved:true,sleepEnded:false,sleepNeedsAttention:true} : {status:'failed',error:error.message})};
      }
      updateResult(db,stop.operation_id,result);done.push(stop.operation_id);
    });
    return done;
  }
  function undo(actor:LocalActor,operationId:string):Row {
    actorChecked(actor);const stop=pendingOperation(operationId),op=store.getOperation(operationId);
    if(!op||op.adult!==actor.adult)throw new HttpError(404,'Operation not found.');
    if(!stop&&(op.state==='cancelled'||existingResult(operationId).sleepCancelled))return {...existingResult(operationId),operationId};
    if(!stop||stop.user_id!==actor.id||stop.deadline!==null&&current()>=stop.deadline)throw new HttpError(409,'The Undo period has ended. Edit the saved entry instead.');
    const event=JSON.parse(stop.event_json);
    db.prepare('DELETE FROM local_stops WHERE operation_id=?').run(operationId);
    const result={...settledResult(operationId),operationId,...(event._interruption?{status:'saved',eventSaved:true,sleepEnded:false,sleepCancelled:true}: {status:'cancelled'})};
    updateResult(db,operationId,result);return result;
  }
  function correct(actor:LocalActor,operationId:string,p:Row):Row {
    actorChecked(actor);const stop=pendingOperation(operationId);
    if(!stop||stop.user_id!==actor.id)throw new HttpError(404,'Operation not found.');
    const event=JSON.parse(stop.event_json);
    if(stop.deadline!==null||Date.parse(event.end)-Date.parse(event.start)<=MAX_PERIOD)throw new HttpError(409,'This timer does not need a corrected end time.');
    const end=time(p.end),span=Date.parse(end)-Date.parse(event.start);
    if(!(span>0&&span<=MAX_PERIOD))throw new HttpError(400,'Choose an end after the start, within 24 hours, and before now.');
    need(store,actor,'timers','delete');mapped(actor,{...event,end},stop.timer_id);
    db.prepare('UPDATE local_stops SET event_json=?,deadline=? WHERE operation_id=?').run(JSON.stringify({...event,end}),current()+UNDO,operationId);
    const result=stopResult(pendingOperation(operationId)!);updateResult(db,operationId,result);return result;
  }
  function confirmInterruption(actor:LocalActor,operationId:string):Row {
    actorChecked(actor);const stop=pendingOperation(operationId);
    if(!stop) {
      const op=store.getOperation(operationId);
      if(op?.adult!==actor.adult)throw new HttpError(404,'Operation not found.');
      return existingResult(operationId);
    }
    const event=JSON.parse(stop.event_json);
    if(stop.user_id!==actor.id||!event._interruption)throw new HttpError(404,'Operation not found.');
    if(Date.parse(event.end)-Date.parse(event.start)>MAX_PERIOD)throw new HttpError(409,'Correct the sleep end before confirming.');
    event._confirmed=true;
    db.prepare('UPDATE local_stops SET event_json=? WHERE operation_id=?').run(JSON.stringify(event),operationId);
    if(stop.deadline!==null&&current()<stop.deadline) {
      const result=stopResult({...stop,event_json:JSON.stringify(event)});updateResult(db,operationId,result);return result;
    }
    const result=finish({...stop,event_json:JSON.stringify(event)},actor);updateResult(db,operationId,result);return result;
  }
  function active(session:Session):Row {
    const saved=store.getSession(session.sessionId);
    if(!saved||saved.adult!==session.adult)throw new HttpError(401,'Sign in again.');
    const actor=localActor(db,store,saved.babyBuddyUserId,saved.adult),all:Row[]=[],others:Row[]=[],own:Row[]=[];
    if(grant(store,actor,'timers','view'))for(const row of rows()) {
      const meta=metadata(row.id);
      if(!grant(store,actor,resource(meta.kind),'view'))continue;
      const stop=pending(row.id);
      if(stop) {
        if(stop.user_id===actor.id)own.push(stopResult(stop));
        else others.push({kind:meta.kind,by:store.getOperation(stop.operation_id)?.adult??'Unknown',...(stop.deadline!==null?{undoUntil:new Date(stop.deadline).toISOString()}:{}),pending:true});
      }
      const frozen=stop&&JSON.parse(stop.event_json);
      if(!stop||frozen._interruption&&frozen._confirmed!==true)all.push({id:String(row.id),kind:meta.kind,side:meta.side,nap:meta.nap,...(meta.kind==='feed'?{sid:meta.sessionId??`timer:${row.id}`} : {}),t0:relativeMinutes(row.start,now()),startedAt:row.start,by:store.getEventMetadata('timers',String(row.id))!.adult});
    }
    const of=(kind:string)=>all.find(timer=>timer.kind===kind)??null;
    return {timers:all,run:of('feed'),sleepRun:of('sleep'),pumpRun:of('pump'),sleepPaused:!grant(store,actor,'timers','view')||!grant(store,actor,'sleep','view')||rows().some(row=>metadata(row.id).kind==='sleep')?null:pausedSleep(),pendingOperations:own,pendingStops:others};
  }
  return {start,change,paused,interrupt,confirmInterruption,active,undo,correct,finishDue};
}
