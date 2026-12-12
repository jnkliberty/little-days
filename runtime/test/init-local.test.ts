import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {existsSync,mkdtempSync,readFileSync,rmSync,statSync,writeFileSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {initializeLocal} from '../server/init-local.ts';
import {createStore} from '../server/store.ts';
import {createLocalServices} from '../server/local.ts';
import {savePasscode} from '../server/passcode.ts';

const household={adults:[{username:'parent',role:'owner',label:{en:'Parent',es:'Madre'}},{username:'helper',role:'caregiver',label:'Caregiver'}]};
const temporary=()=>mkdtempSync(join(tmpdir(),'init-local-'));
const isForbidden=(error:any)=>error.status===403;

test('dry-run validates the household and path without creating a directory or database',()=>{
  const dir=temporary(),path=join(dir,'new','care.sqlite');
  try {
    assert.deepEqual(initializeLocal(path,household),{adults:2});
    assert.equal(existsSync(join(dir,'new')),false);
    assert.throws(()=>initializeLocal(path,{adults:[{username:'helper',role:'caregiver'}]},true),/owner/);
    assert.throws(()=>initializeLocal(path,{adults:[household.adults[0],household.adults[0]]},true),/twice/);
    assert.equal(existsSync(join(dir,'new')),false);
    assert.throws(()=>initializeLocal(':memory:',household,true),/new database file/);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('fresh initialization produces private complete SQLite storage and the owner/caregiver policy',async()=>{
  const dir=temporary(),path=join(dir,'private','care.sqlite');
  try {
    assert.deepEqual(initializeLocal(path,household,true),{adults:2});
    assert.equal(statSync(path).mode&0o777,0o600);
    assert.equal(statSync(join(dir,'private')).mode&0o777,0o700);
    const db=new DatabaseSync(path),store=createStore(db);
    try {
      assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok');
      assert.equal(store.getSetting('app','storageMode'),'sqlite-v1');
      assert.deepEqual(store.getSetting('app','people'),['parent','helper']);
      assert.deepEqual(store.getSetting('app','labels'),{parent:{en:'Parent',es:'Madre'},helper:'Caregiver'});
      assert.deepEqual(store.getSetting('app','unitContract'),{verified:true,volume:'ml',temperature:'C',weight:'kg',length:'cm'});
      const grants=store.getSetting('user:1','permissions') as string[],restricted=store.getSetting('user:2','permissions') as string[];
      assert.ok(grants.includes('core.add_child')&&grants.includes('core.delete_timer')&&!grants.includes('core.delete_child'));
      assert.ok(grants.includes('core.view_pumping')&&grants.includes('core.change_headcircumference'));
      assert.ok(restricted.includes('core.view_child')&&restricted.includes('core.add_weight')&&restricted.includes('core.change_medication'));
      assert.ok(restricted.every(grant=>!grant.startsWith('core.delete_')&&!/(pumping|height|headcircumference)$/.test(grant)));
      assert.ok(!restricted.includes('core.add_child')&&!restricted.includes('core.change_child'));
      assert.equal(store.getSetting('user:1','timerDeletePermission'),true);
      assert.equal(store.getSetting('user:2','timerDeletePermission'),false);
      assert.equal(store.getSetting('app','passcode'),null);
      const local=createLocalServices(db,store);
      assert.equal(local.sessions.passcodeSet(),false);
      await savePasscode(store,randomUUID(),{N:1024,r:8,p:1});
      const owner=await local.sessions.select('parent',local.sessions.issueLoginCsrf());
      const caregiver=await local.sessions.select('helper',local.sessions.issueLoginCsrf());
      assert.equal(owner.adult,'parent');assert.equal(caregiver.adult,'helper');
      const child={operationId:randomUUID(),firstName:'Sample',birthDate:'2026-12-01'};
      assert.throws(()=>local.records.createChild(caregiver,child),isForbidden);
      assert.equal(local.records.createChild(owner,child).status,'saved');
      const state=await local.records.state(owner);
      assert.equal(state.child!.name,'Sample');
      const caregiverState=await local.records.state(caregiver);
      assert.equal(caregiverState.permissions.resources.pumping.view,false);
      assert.equal(caregiverState.permissions.resources.weight.add,true);
      assert.equal(caregiverState.permissions.resources.height.view,false);
      assert.throws(()=>local.records.createEvent(caregiver,{operationId:randomUUID(),event:{type:'pump',leftMl:10,rightMl:10,start:'2026-12-11T12:00:00Z',end:'2026-12-11T12:10:00Z'}}),isForbidden);
      assert.throws(()=>local.records.createEvent(caregiver,{operationId:randomUUID(),event:{type:'growth',date:'2026-12-01',cm:50}}),isForbidden);
      const diaper=local.records.createEvent(owner,{operationId:randomUUID(),event:{type:'diaper',kind:'W',time:'2026-12-11T12:00:00Z'}});
      assert.throws(()=>local.records.deleteEvent(caregiver,diaper.id,{operationId:randomUUID(),version:'unused'}),isForbidden);
    } finally {db.close();}
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('existing files and symlinks are refused without changing their contents',()=>{
  const dir=temporary(),path=join(dir,'existing.sqlite'),link=join(dir,'linked.sqlite');
  try {
    writeFileSync(path,'untouched');symlinkSync(path,link);
    for(const target of [path,link])for(const apply of [false,true])assert.throws(()=>initializeLocal(target,household,apply),/already exists/);
    assert.equal(readFileSync(path,'utf8'),'untouched');
    const fresh=join(dir,'fresh.sqlite');initializeLocal(fresh,household,true);
    const before=readFileSync(fresh);
    assert.throws(()=>initializeLocal(fresh,household,true),/already exists/);
    assert.deepEqual(readFileSync(fresh),before);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('CLI consumes stdin, previews without writes, applies once and rejects invalid input',()=>{
  const dir=temporary(),path=join(dir,'cli.sqlite'),cli=fileURLToPath(new URL('../server/init-local.ts',import.meta.url));
  const run=(mode:string,input=JSON.stringify(household))=>spawnSync(process.execPath,[cli,mode],{env:{...process.env,LITTLE_DAYS_DB:path},input,encoding:'utf8'});
  try {
    const preview=run('--dry-run');assert.equal(preview.status,0,preview.stderr);assert.match(preview.stdout,/preview passed.*2 adults/);assert.equal(existsSync(path),false);
    const invalid=run('--apply','{broken');assert.equal(invalid.status,1);assert.match(invalid.stderr,/not valid JSON/);assert.equal(existsSync(path),false);
    const applied=run('--apply');assert.equal(applied.status,0,applied.stderr);assert.match(applied.stdout,/Initialized SQLite for 2 adults/);
    const again=run('--apply');assert.equal(again.status,1);assert.match(again.stderr,/already exists/);
    assert.equal(run('--unknown').status,1);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
