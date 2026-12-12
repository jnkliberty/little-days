// Read the live WAL inside the same OS as the writer. Only a closed file crosses the container boundary.
import {backup, DatabaseSync} from 'node:sqlite';
import {closeSync, lstatSync, openSync} from 'node:fs';
import {dirname, join} from 'node:path';

const source = process.env.LITTLE_DAYS_DB;
const [mode, folder] = process.argv.slice(2);
if (!source || !['--dry-run','--apply'].includes(mode) || !lstatSync(source).isFile()) throw new Error('Select a database and a backup mode.');
const db = new DatabaseSync(source,{readOnly:true});
try {
  const {records} = db.prepare('SELECT count(*) AS records FROM local_records').get()!;
  if (mode === '--apply') {
    if (!/^\.snapshot-[a-zA-Z0-9_-]+$/.test(folder)) throw new Error('Invalid backup folder.');
    const dir = join(dirname(source),folder);
    if (!lstatSync(dir).isDirectory()) throw new Error('Invalid backup folder.');
    const target = join(dir,'little-days.sqlite');
    closeSync(openSync(target,'wx',0o600));
    await backup(db,target);
    const copy = new DatabaseSync(target);
    try {
      if (copy.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete' ||
          copy.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') throw new Error('Invalid backup.');
    } finally { copy.close(); }
  }
  console.log(JSON.stringify({records,mode}));
} finally { db.close(); }
