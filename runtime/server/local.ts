import type {DatabaseSync} from 'node:sqlite';
import type {Session} from './app.ts';
import type {photoForm} from './photos.ts';
import {canonical, hashSecret, type Store} from './store.ts';
import {HttpError} from './http.ts';
import {createSessionService} from './session.ts';
import {createRecords, isRecord, operationResult, requireOperationId} from './records.ts';
import {eventTimestamp} from './mapping.ts';
import {createLocalData} from './local-data.ts';
import {createLocalEvents} from './local-events.ts';
import {createLocalTimers} from './local-timers.ts';
import {localActor, transaction, updateResult, type LocalActor} from './local-common.ts';

type Payload = Record<string, any>;
type Change = {resource:string; result:Payload};

export function createLocalServices(db: DatabaseSync, store: Store, now = () => new Date()) {
  if (store.getSetting('app','storageMode') !== 'sqlite-v1') throw new Error('Initialize or import the local database before starting the app.');
  const data = createLocalData(db,store);
  function accounts() {
    const people = store.getSetting('app','people');
    if (!Array.isArray(people) || !people.length || new Set(people).size !== people.length) throw new Error('Check the local household.');
    return people.map(username => {
      const id = db.prepare('SELECT user_id FROM local_accounts WHERE username=?').get(username)?.user_id;
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || !Array.isArray(store.getSetting('user:' + id,'permissions'))) throw new Error('Check the local household account and permissions.');
      return {id,username};
    });
  }
  const sessions = createSessionService({store,local:{accounts,read:data.read},now:() => now().getTime()});
  const reader = createRecords({store,sessions,now,requireVersions:true});
  const events = createLocalEvents({db,store,data,now});
  const clock = createLocalTimers({db,store,data,now});

  function actor(session: Session) {
    const saved = sessions.get(session.sessionId) && store.getSession(session.sessionId);
    if (!saved || saved.adult !== session.adult) throw new HttpError(401,'Sign in again.');
    return localActor(db,store,saved.babyBuddyUserId,session.adult);
  }

  function operation(session: Session, id: string): Payload {
    const op = store.getOperation(id);
    if (!op || (op.adult !== actor(session).adult && op.resource !== 'children')) throw new HttpError(404,'Save not found.');
    const result = isRecord(op.metadata) && op.metadata.local === true && isRecord(op.metadata.result) ? op.metadata.result : operationResult(op);
    return {...result,operationId:id};
  }

  // Store only a digest of the request. Event text and photo bytes already have a home.
  function write(session: Session, action: string, target: string | null, input: Payload, apply: (a:LocalActor)=>Change): Payload {
    const id = requireOperationId(input.operationId);
    const digest = hashSecret(canonical({action,target,input}));
    return transaction(db, () => {
      const user = actor(session), prior = store.getOperation(id);
      if (prior) {
        if (prior.adult !== user.adult || !isRecord(prior.metadata) || prior.metadata.local !== true || prior.metadata.digest !== digest)
          throw new HttpError(409,'This save ID already has different data.');
        return operation(session,id);
      }
      const {resource,result} = apply(user);
      store.beginOperation({id,adult:user.adult,resource,intent:{action,target},requestBody:{},metadata:{local:true,digest}});
      updateResult(db,id,result);
      return {...result,operationId:id};
    });
  }

  function createEvent(session: Session, input: Payload) {
    return write(session,'create',null,input,user => {
      const created = events.create(user,input), event = input.event;
      const wakes = ['feed','bottle','diaper'].includes(event.type) || event.type === 'other' && ['tummy','bath','solids'].includes(event.what);
      if (!wakes) return created;
      const interrupted = clock.interrupt(user,eventTimestamp(event,now()),input.operationId,input.confirmOther === true);
      return {resource:interrupted.sleepEnded || interrupted.eventSaved ? 'timers' : created.resource, result:{...created.result,...interrupted}};
    });
  }
  function edit(action: 'delete'|'change'|'split') {
    return (session:Session,id:string,input:Payload) => write(session,action,id,input,user => events.edit(user,id,action,input));
  }
  const records = {
    state:reader.state, growth:reader.growth, foods:reader.foods, operation,
    createChild:(s:Session,p:Payload) => write(s,'child',null,p,user => events.child(user,p)),
    createEvent, updateEvent:edit('change'), deleteEvent:edit('delete'), splitEvent:edit('split'),
  };
  const photos = {
    operation, list:data.listPhotos, send:data.sendPhoto,
    upload(s:Session,input:Awaited<ReturnType<typeof photoForm>>,portrait = false) {
      const {bytes,...intent} = input;
      return write(s,portrait ? 'portrait' : 'photo',input.event.id ?? null,intent,user => events.upload(user,input,portrait));
    },
  };
  function timer(session: Session, action: string, id: string | null, input: Payload, apply: (a:LocalActor)=>Payload) {
    return write(session,'timer:' + action,id,input,user => ({resource:'timers',result:apply(user)}));
  }
  function change(action: string) {
    return (s:Session,id:string,p:Payload) => timer(s,action,id,p,user => clock.change(user,id,action,p));
  }
  const timers = {
    operation, createEvent, active:clock.active,
    start:(s:Session,p:Payload) => timer(s,'start',null,p,user => clock.start(user,p)),
    pause:change('pause'), discard:change('discard'), changeStart:change('start-time'), changeSide:change('side'), stop:change('stop'), switchSide:change('switch'),
    resume:(s:Session,p:Payload) => timer(s,'resume',null,p,user => clock.paused(user,'resume',p)),
    endPaused:(s:Session,p:Payload) => timer(s,'end',null,p,user => clock.paused(user,'end',p)),
    undo:(s:Session,id:string) => transaction(db,() => clock.undo(actor(s),id)),
    correct:(s:Session,id:string,p:Payload) => transaction(db,() => clock.correct(actor(s),id,p)),
    confirmInterruption:(s:Session,id:string) => transaction(db,() => clock.confirmInterruption(actor(s),id)),
  };
  return {sessions,records,photos,timers,finishDue:clock.finishDue};
}

export type LocalServices = ReturnType<typeof createLocalServices>;
