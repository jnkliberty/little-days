import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync,existsSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';

test('the container snapshot sees the latest commit in an open write-ahead log and never replaces a prior file',t=>{
  const root=mkdtempSync(join(tmpdir(),'little-days-backup-')),source=join(root,'app.sqlite');
  const db=new DatabaseSync(source);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  db.exec("PRAGMA journal_mode=WAL;CREATE TABLE local_records(id INTEGER);INSERT INTO local_records VALUES(1)");
  const script=fileURLToPath(new URL('../server/snapshot.ts',import.meta.url));
  const run=(mode:string,name:string)=>spawnSync(process.execPath,[script,mode,name],{env:{LITTLE_DAYS_DB:source},encoding:'utf8'});
  const folder='.snapshot-test', target=join(root,folder,'little-days.sqlite');
  assert.equal(run('--dry-run',folder).status,0);
  assert.equal(existsSync(target),false);
  mkdirSync(join(root,folder),{mode:0o700});
  db.exec("INSERT INTO local_records VALUES(2)");
  assert.ok(statSync(source+'-wal').size>0);
  const backup=run('--apply',folder);
  assert.equal(backup.status,0,backup.stderr);
  assert.equal(statSync(target).mode & 0o777,0o600);
  db.exec("INSERT INTO local_records VALUES(3)");
  assert.notEqual(run('--apply',folder).status,0);
  assert.notEqual(run('--apply','../other').status,0);
  const copy=new DatabaseSync(target,{readOnly:true});
  try {
    assert.equal(copy.prepare('SELECT count(*) n FROM local_records').get()!.n,2);
    assert.equal(copy.prepare('PRAGMA journal_mode').get()?.journal_mode,'delete');
  } finally {copy.close();}
});
