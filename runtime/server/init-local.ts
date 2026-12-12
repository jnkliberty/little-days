import {closeSync,lstatSync,mkdirSync,openSync,readFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {parseHouseholdFile,type Adult} from './household-file.ts';
import {saveConfiguration} from './configure.ts';
import {createStore} from './store.ts';

const careModels=['diaperchange','feeding','headcircumference','height','medication','note','pumping','sleep','temperature','timer','tummytime','weight'];
const caregiverModels=['timer','feeding','diaperchange','sleep','medication','temperature','weight','note','tummytime'];

function permissions(role:Adult['role']):string[] {
  if(role==='owner')return ['core.view_child','core.add_child','core.change_child',...careModels.flatMap(model=>['view','add','change','delete'].map(action=>`core.${action}_${model}`))];
  return ['core.view_child',...caregiverModels.flatMap(model=>['view','add','change'].map(action=>`core.${action}_${model}`))];
}

export function initializeLocal(path:string,value:unknown,apply=false):{adults:number} {
  if(typeof path!=='string'||!path.trim()||path===':memory:')throw new Error('Set LITTLE_DAYS_DB to a new database file.');
  const household=parseHouseholdFile(value),target=resolve(path);
  try {lstatSync(target);throw new Error('The database already exists. Initialization requires a new file.');}
  catch(error) {if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  if(!apply)return {adults:household.length};
  const previousMask=process.umask(0o077);
  let db:DatabaseSync|undefined;
  try {
    mkdirSync(dirname(target),{recursive:true,mode:0o700});
    closeSync(openSync(target,'wx',0o600));
    db=new DatabaseSync(target);
    const store=createStore(db);
    db.exec(readFileSync(new URL('./local.sql',import.meta.url),'utf8'));
    db.exec('BEGIN IMMEDIATE');
    try {
      const accounts=household.map((adult,index)=>({id:index+1,username:adult.username,timerDeletePermission:adult.role==='owner',permissions:permissions(adult.role)}));
      for(const account of accounts)db.prepare('INSERT INTO local_accounts(user_id,username) VALUES(?,?)').run(account.id,account.username);
      saveConfiguration(store,{accounts,people:household.map(adult=>adult.username),labels:Object.fromEntries(household.filter(adult=>adult.label).map(adult=>[adult.username,adult.label])),units:{verified:true,volume:'ml',temperature:'C',weight:'kg',length:'cm'}});
      store.putSetting('app','storageMode','sqlite-v1');
      db.exec('COMMIT');
    } catch(error) {db.exec('ROLLBACK');throw error;}
    return {adults:household.length};
  } finally {db?.close();process.umask(previousMask);}
}

function run():void {
  const [mode,...extra]=process.argv.slice(2),path=process.env.LITTLE_DAYS_DB;
  if(!['--dry-run','--apply'].includes(mode)||extra.length||!path)throw new Error('Usage: LITTLE_DAYS_DB=FILE node server/init-local.ts --dry-run|--apply < household.json');
  const text=readFileSync(0,'utf8');
  if(Buffer.byteLength(text)>65536)throw new Error('The household JSON must be under 64 KB.');
  let household:unknown;
  try {household=JSON.parse(text);}catch {throw new Error('The household input is not valid JSON.');}
  const result=initializeLocal(path,household,mode==='--apply');
  console.log(`${mode==='--apply'?'Initialized SQLite':'Initialization preview passed'} for ${result.adults} ${result.adults===1?'adult':'adults'}.`);
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {run();}
  catch(error) {console.error(error instanceof Error?error.message:'Initialization failed.');process.exitCode=1;}
}
