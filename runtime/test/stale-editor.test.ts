import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const section = (start: string, end: string) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

test('a stale swipe clears its hidden row and does not refer to a draft',()=>{
  const id='notes:9', S:any={entries:[],pendingOps:{},swipeDel:{id},swipeHidden:new Map([[id,{}]])};
  const context:any={S,t:(key:string)=>key,render:()=>{},setEntries:(e:any)=>{S.entries=e;},clearOperation:()=>{},clearOwnToast:()=>{}};
  vm.createContext(context);
  vm.runInContext(section('function recoverStaleEntry(', 'async function recoverWrite('),context);
  context.recoverStaleEntry({id,current:{id,t:22,version:'changed'}},{});
  assert.equal(S.entries[0].version,'changed');
  assert.equal(S.swipeHidden.size,0);
  assert.equal(S.message,'staleSwipe');
});

test('JSON and photo conflicts retain the current record and frozen version', async () => {
  const current = {id:'notes:1', version:'new', type:'note', text:'Newer text'};
  const body = {error:'Changed', code:'stale_entry', id:'notes:1', current, deleted:false};
  const calls: any[] = [];
  const context: any = {window:{}, AbortSignal, crypto: {randomUUID:()=> 'same-id'}, FormData, Blob,
    fetch:async (path: string, init: any) => {calls.push({path,init});return Response.json(body,{status:409});}};
  vm.createContext(context);
  vm.runInContext(readFileSync(new URL('../web/transport.js', import.meta.url), 'utf8'), context);
  const api = context.window.LittleDaysAPI;
  for (const call of [()=>api.writes.deleteEntry('notes:1','op',false,'old'), ()=>api.writes.savePhoto({id:'notes:1',version:'old'},new Blob(['x'],{type:'image/png'}),'op')]) {
    await assert.rejects(call, (error: any) => error.code==='stale_entry' && error.current.version==='new' && error.id==='notes:1' && error.deleted===false);
  }
  assert.equal(JSON.parse(calls[0].init.body).version, 'old');
});

test('a stale edit preserves its draft, unlocks the form and refreshes an older entry', () => {
  const draft = {kind:'edit', id:'notes:1', editNote:'Unsaved draft', _operationId:'old', _preparedBody:{text:'Unsaved draft'}};
  const S: any = {sheet:draft, entries:[{id:'notes:1',t:-5000,text:'Old'}], upcomingAppointments:[], pendingOps:{old:{}}, pendingSheetOperation:draft, retrySame:draft, retryAction:()=>{}, swipeHidden:new Map([['notes:1',{}]])};
  const context: any = {S, t:(key: string)=>key, render:()=>{}, setEntries:(entries:any)=>{S.entries=entries;}, clearOperation:(o:any)=>{delete o._operationId;delete o._preparedBody;}, clearOwnToast:()=>{}};
  vm.createContext(context);
  const code = section('function recoverStaleEntry(', 'async function recoverWrite(');
  assert.ok(code, 'stale conflicts have a dedicated recovery path');
  vm.runInContext(code, context);
  context.recoverStaleEntry({id:'notes:1',current:{id:'notes:1',t:-5000,text:'Current',version:'new'},deleted:false},{sheet:draft,operationOwner:draft});
  assert.equal(S.entries[0].text, 'Current');
  assert.equal(draft.editNote, 'Unsaved draft');
  assert.equal(draft._operationId, undefined);
  assert.equal(S.pendingSheetOperation, null);
  assert.equal(S.retryAction, null);
  context.recoverStaleEntry({id:'notes:1',current:null,deleted:true},{sheet:draft,operationOwner:draft});
  assert.equal(S.entries.length, 0);
  assert.equal(S.sheet, draft);
});
