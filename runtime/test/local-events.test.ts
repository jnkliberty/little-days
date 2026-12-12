import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createStore} from '../server/store.ts';
import {createLocalData} from '../server/local-data.ts';
import {transaction} from '../server/local-common.ts';
import {createLocalEvents} from '../server/local-events.ts';
import {entryVersion} from '../server/entry-version.ts';

const actor = {id:1, adult:'Owner'};
const now = () => new Date('2026-11-03T22:00:00Z');
const start = '2026-11-03T12:00:00Z', end = '2026-11-03T13:00:00Z';
const period = {start,end,nap:true,type:'sleep',note:'original'};

function fixture(t: test.TestContext) {
  const db = new DatabaseSync(':memory:'), store = createStore(db);
  t.after(() => store.close());
  db.exec(readFileSync(new URL('../server/local.sql', import.meta.url), 'utf8'));
  db.exec("INSERT INTO local_accounts VALUES (1,'Owner'),(2,'Other')");
  store.putSetting('app','people',['Owner','Other']);
  store.putSetting('app','unitContract',{verified:true,volume:'ml',weight:'kg',length:'cm',temperature:'C'});
  const permissions = ['child','feeding','note','sleep','weight','height','tummytime','medication'].flatMap(
    model => ['add','view','change','delete'].map(action => `core.${action}_${model}`));
  store.putSetting('user:1','permissions',permissions);
  store.putSetting('user:2','permissions',permissions);
  const data = createLocalData(db,store);
  const events = createLocalEvents({db,store,data,now});
  events.child(actor,{operationId:randomUUID(),firstName:'Child',birthDate:'2026-11-01'});
  const add = (event:object) => transaction(db,()=>events.create(actor,{operationId:randomUUID(),event}));
  const version = (resource:string, id=1) => entryVersion(data.get(resource,id),store.getEventMetadata(resource,String(id)));
  return {db,store,data,events,add,version,permissions};
}

test('one invalid measurement grant rolls back its paired growth row and IDs', t => {
  const {data,store,add,permissions} = fixture(t);
  store.putSetting('user:1','permissions',permissions.filter(p => p !== 'core.add_height'));
  const growth = {type:'growth',kg:4.5,cm:55,recumbent:true,date:'2026-11-02'};
  assert.throws(() => add(growth),{status:403});
  assert.equal(data.get('weight',1),null);
  store.putSetting('user:1','permissions',permissions);
  add(growth);
  const pair = (store.getEventMetadata('weight','1')?.metadata as any).growthPair;
  assert.ok(pair);
  assert.equal((store.getEventMetadata('height','1')?.metadata as any).growthPair,pair);
});

test('splitting a sleep preserves the original note, refuses a stale delete and checks overlap', t => {
  const {data,events,add,version} = fixture(t);
  add(period);
  const original = version('sleep');
  const split = {version:original,expected:{start,end},wokeAt:'2026-11-03T12:15:00Z',sleptAt:'2026-11-03T12:25:00Z'};
  events.edit(actor,'sleep:1','split',{operationId:randomUUID(),split});
  assert.equal(data.get('sleep',1)?.notes,'original');
  assert.equal(Date.parse(data.get('sleep',2)?.start), Date.parse(split.sleptAt));
  assert.throws(() => events.edit(actor,'sleep:1','delete',{operationId:randomUUID(),version:original}),{status:409});
  assert.throws(() => add(period),{status:400});
  events.edit(actor,'sleep:1','delete',{operationId:randomUUID(),version:version('sleep')});
  assert.equal(data.get('sleep',1),null);
});

test('overlapping feed parts keep their session through ordinary and imported app edits', t => {
  const {data,store,add,events,version} = fixture(t);
  const feed = {type:'feed',side:'L',start,end,sid:'one'};
  add(feed);
  add({type:'bottle',start,end,milk:'formula',ml:30,sid:'one'});
  const event = {...feed,side:'R',sid:'unexpected',version:version('feedings')};
  events.edit(actor,'feedings:1','change',{event});
  assert.equal((store.getEventMetadata('feedings','1')?.metadata as any).sessionId,'one');
  assert.equal(data.get('feedings',2)?.amount,30);
  const id = randomUUID();
  store.putAppEvent({id,adult:'Other',occurredAt:start,kind:'feeding-overlap',details:{childId:1,entry:{...feed}}});
  const old = store.getAppEvent(id);
  events.edit(actor,'app:'+id,'change',{event:{...event,version:entryVersion(old)}});
  const edited = store.getAppEvent(id)!;
  assert.equal(edited.adult,'Other');
  assert.equal((edited.details as any).entry.sid,'one');
  assert.throws(()=>events.edit(actor,'app:'+id,'delete',{version:entryVersion(old)}),{status:409});
  events.edit(actor,'app:'+id,'delete',{version:entryVersion(edited)});
  assert.equal(store.getAppEvent(id),null);
});

test('only the owner can change a photo, and photo removal deletes the stored bytes', t => {
  const {db,store,data,events,add,version} = fixture(t);
  const note = {type:'note',text:'caption',time:start};
  add(note);
  data.replace('notes',1,{...data.get('notes',1),image:'test'});
  db.exec("INSERT INTO local_media VALUES('notes',1,'image/png','test',X'01')");
  const event = {...note,version:version('notes'),removePhoto:true};
  assert.throws(()=>events.edit({id:2,adult:'Other'},'notes:1','change',{event}),{status:403});
  events.edit(actor,'notes:1','change',{event});
  assert.equal(db.prepare('SELECT count(*) n FROM local_media').get()?.n,0);
  assert.equal(store.getEventMetadata('notes','1')?.adult,'Owner');
});

test('deleting an imported appointment scrubs the earlier gateway receipt', t => {
  const {store,events} = fixture(t);
  const id = randomUUID(), key='app:'+id;
  store.beginOperation({id,adult:'Owner',resource:'app:appointment',intent:{action:'create-event'},
    requestBody:{event:{note:'private note'}},metadata:{}});
  store.putAppEvent({id,adult:'Owner',kind:'appointment',occurredAt:start,details:{childId:1,entry:{type:'other',what:'appointment'}}});
  store.finishOperation(id,'saved',key);
  events.edit(actor,key,'delete',{version:entryVersion(store.getAppEvent(id))});
  assert.equal(JSON.stringify(store.getOperation(id)).includes('private note'),false);
});
