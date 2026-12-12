import type {DatabaseSync} from 'node:sqlite';
import type {Store} from './store.ts';
import type {createLocalData} from './local-data.ts';
import type {photoForm} from './photos.ts';
import {HttpError} from './http.ts';
import {entryVersion, requireEntryVersion} from './entry-version.ts';
import {instant, mapBabyBuddyRecord, mapEvent} from './mapping.ts';
import {
  childConfig, childInput, entryForLocalEvent, isRecord, localResource, mapNewEvent, mappedResource,
  overlapEntryFromWrite, parseRecordId, retainEditLinks, samePeriod, unitContract,
} from './records.ts';
import {checkSleep, childId, need, putMapped, type LocalActor} from './local-common.ts';

type Row = Record<string, any>;
type Photo = Awaited<ReturnType<typeof photoForm>>;
type Options = {db:DatabaseSync; store:Store; data:ReturnType<typeof createLocalData>; now:()=>Date};

function saved(resource: string, id: string, ids?: string[]) {
  return {resource, result:{status:'saved', id, ...(ids && ids.length > 1 ? {ids} : {})}};
}

export function createLocalEvents({db,store,data,now}: Options) {
  function author(event: Row, fallback: string): string {
    if (!Object.hasOwn(event, 'by')) return fallback;
    const people = store.getSetting('app', 'people');
    if (typeof event.by !== 'string' || !Array.isArray(people) || !people.includes(event.by)) throw new HttpError(400, 'Choose who logged this.');
    return event.by;
  }

  function child(actor: LocalActor, payload: Row) {
    const {babyBuddyBody, requestBody} = childInput(payload, now);
    need(store, actor, 'children', 'view');
    need(store, actor, 'children', 'add');
    if (childConfig(store) || db.prepare("SELECT 1 FROM local_records WHERE resource='children'").get()) throw new HttpError(409, 'A child is already set up.');
    const row = data.insert('children', {...babyBuddyBody, slug:'child'});
    store.putSetting('app', 'child', {id:row.id,slug:row.slug,dueDate:requestBody.dueDate});
    return saved('children', `children:${row.id}`);
  }

  function create(actor: LocalActor, payload: Row) {
    const {event,operationId} = payload;
    if (!isRecord(event)) throw new HttpError(400, 'Enter an event.');
    if (event.what === 'appointment' || event.what === 'visit') need(store, actor, 'children', 'view');
    const child = childId(store), by = author(event, actor.adult);
    const mapped = mapNewEvent(store,event,child,now(),operationId);
    if (mapped.local) {
      const {kind,occurredAt,details} = mapped.local, id = 'app:' + operationId;
      need(store, actor, localResource(kind), 'view');
      need(store, actor, localResource(kind), 'add');
      const entry = {...details.entry as Row,id,by};
      store.putAppEvent({id:operationId,adult:by,kind,occurredAt,details:{...details,entry}});
      return saved(mappedResource(mapped),id);
    }
    const ids = mapped.writes.map(write => {
      if (write.resource === 'sleep') {
        need(store,actor,'sleep','view');
        checkSleep(db,child,String(write.body.start),String(write.body.end));
      }
      return putMapped(store,data,actor,write,by);
    });
    return saved(mappedResource(mapped),ids[0],ids);
  }

  function editApp(actor: LocalActor, id: string, action: string, input: Row) {
    const key = id.slice(4), row = store.getAppEvent(key), child = childId(store);
    const before = row?.details as Row;
    if (!row || before?.childId !== child || !['bath','tummy','appointment','feeding-overlap'].includes(row.kind)) throw new HttpError(404, 'Event not found.');
    const resource = localResource(row.kind);
    need(store,actor,resource,'view');
    need(store,actor,resource,action);
    if (row.kind === 'appointment') need(store,actor,'children','view');
    requireEntryVersion(id,input.version,entryForLocalEvent(row,now()),true);
    if (action === 'delete') {
      store.deleteAppEvent(key);
      return saved('delete:' + resource,id);
    }
    const by = author(input,row.adult), current = now(), mapped = mapEvent(input,child,current,unitContract(store));
    const overlap = row.kind === 'feeding-overlap' && mapped.writes.length === 1 && mapped.writes[0].resource === 'feedings'
      ? overlapEntryFromWrite(mapped.writes[0], current, by, key) : null;
    if (!overlap && mapped.local?.kind !== row.kind) throw new HttpError(409,'This event cannot be changed into that type.');
    const entry: Row = {...(overlap?.entry ?? mapped.local!.details.entry as Row),id,by};
    if (overlap && before.entry?.sid) entry.sid = before.entry.sid;
    const occurredAt = overlap?.occurredAt ?? mapped.local!.occurredAt;
    store.putAppEvent({id:key,adult:by,kind:row.kind,occurredAt,details:{...before,entry,event:input}});
    return saved('update:' + resource,id);
  }

  function existing(actor: LocalActor, id: string, action: string, version: unknown) {
    const {resource,id:key} = parseRecordId(id);
    need(store,actor,resource,'view');
    need(store,actor,resource,action);
    const row = data.get(resource,Number(key));
    if (!row || row.child !== childId(store)) requireEntryVersion(id,version,null,true);
    const metadata = store.getEventMetadata(resource,key);
    const fields = isRecord(metadata?.metadata) ? metadata.metadata : {};
    if (fields.appType === 'visit') need(store,actor,'children','view');
    const current = mapBabyBuddyRecord(resource,row!,fields,now(),metadata?.adult || 'Unknown');
    requireEntryVersion(id,version,{...current,version:entryVersion(row,metadata)},true);
    return {resource,key,row:row!,metadata,fields};
  }

  function edit(actor: LocalActor, id: string, action: 'delete'|'change'|'split', payload: Row) {
    const event = action === 'delete' ? payload : action === 'split' ? payload.split : payload.event;
    if (!isRecord(event)) throw new HttpError(400,'Enter an event.');
    if (action === 'split' && !id.startsWith('sleep:')) throw new HttpError(400,'Only a saved sleep can be split.');
    if (id.startsWith('app:')) return editApp(actor,id,action,event);
    const {resource,key,row,metadata,fields} = existing(actor,id,action === 'split' ? 'change' : action,event.version);
    const child = childId(store);
    if (action === 'delete') {
      data.remove(resource,Number(key));
      store.deleteEventMetadata(resource,key);
      return saved('delete:' + resource,id);
    }
    if (Object.hasOwn(event,'expected') && ['sleep','feedings','pumping'].includes(resource)) {
      if (!isRecord(event.expected)) throw new HttpError(400,'Enter the loaded start and end.');
      if (!samePeriod(row,event.expected)) throw new HttpError(409,'This entry changed on another phone.');
    }
    if (action === 'split') {
      need(store,actor,'sleep','add');
      const wake = instant(event.wokeAt), asleep = instant(event.sleptAt);
      if (!(Date.parse(row.start) < +wake && +wake < +asleep && +asleep < Date.parse(row.end))) throw new HttpError(400,'Choose wake and sleep times inside this sleep, in that order.');
      const second = mapEvent({type:'sleep',start:asleep.toISOString(),end:row.end,nap:row.nap,note:''},child,now(),unitContract(store)).writes[0];
      checkSleep(db,child,String(second.body.start),row.end,Number(key));
      data.replace(resource,Number(key),{...row,end:wake.toISOString(),duration:undefined});
      const other = putMapped(store,data,actor,second,metadata?.adult);
      return saved('split:sleep',id,[id,other]);
    }
    if (event.what === 'visit') need(store,actor,'children','view');
    const mapped = mapEvent(event,child,now(),unitContract(store)), write = mapped.writes[0];
    if (mapped.local || mapped.writes.length !== 1 || write.resource !== resource) throw new HttpError(409,'This event cannot be changed into that type.');
    const by = author(event,metadata?.adult ?? actor.adult);
    if (event.removePhoto === true && resource !== 'notes') throw new HttpError(400,'Only a note photo can be removed.');
    if (resource === 'notes' && (row.image || event.removePhoto === true)) {
      if (metadata?.adult !== actor.adult || by !== actor.adult) throw new HttpError(403,'Only the adult who added this photo can change it.');
      if (event.removePhoto === true) db.prepare("DELETE FROM local_media WHERE resource='notes' AND id=?").run(Number(key));
      else {
        write.body.image = row.image;
        write.metadata.photoOperationId = fields.photoOperationId;
        write.metadata.photoName ||= fields.photoName;
      }
    }
    if (resource === 'sleep') checkSleep(db,child,String(write.body.start),String(write.body.end),Number(key));
    retainEditLinks(write,event,metadata);
    data.replace(resource,Number(key),write.body);
    store.putEventMetadata({resource,babyBuddyId:key,adult:by,metadata:write.metadata});
    return saved('update:' + resource,id);
  }

  function upload(actor: LocalActor, input: Photo, portrait: boolean) {
    const child = childId(store), {event,digest,operationId} = input;
    if (portrait) {
      need(store,actor,'children','view');
      need(store,actor,'children','change');
      data.replace('children',child,{...data.get('children',child),picture:digest});
      data.saveMedia('children',child,input);
      return saved('portrait','children:'+child);
    }
    if (event.id != null && (typeof event.id !== 'string' || !/^notes:[1-9]\d*$/.test(event.id))) throw new HttpError(400,'Choose an existing photo note.');
    if (event.what === 'visit') need(store,actor,'children','view');
    need(store,actor,'notes','view');
    need(store,actor,'notes',event.id ? 'change' : 'add');
    const mapped = mapEvent({...event,photo:true},child,now(),unitContract(store));
    if (mapped.writes.length !== 1 || mapped.writes[0].resource !== 'notes') throw new HttpError(400,'Add the photo to a note or moment.');
    const write = mapped.writes[0], body = {...write.body,image:digest};
    let row;
    if (event.id) {
      const current = existing(actor,event.id,'change',event.version);
      if (current.metadata?.adult !== actor.adult) throw new HttpError(403,'Only the adult who added this photo can change it.');
      row = data.replace('notes',Number(current.key),body);
    } else row = data.insert('notes',body);
    data.saveMedia('notes',row.id,input);
    store.putEventMetadata({resource:'notes',babyBuddyId:String(row.id),adult:actor.adult,metadata:{...write.metadata,photoOperationId:operationId}});
    return saved('photo','notes:'+row.id);
  }
  return {child,create,edit,upload};
}
