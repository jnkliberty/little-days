import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createStore} from '../server/store.ts';
import {checkSleep, localActor, need, transaction, updateResult} from '../server/local-common.ts';

function fixture(t: test.TestContext) {
  const db = new DatabaseSync(':memory:'), store = createStore(db);
  t.after(() => store.close());
  db.exec(readFileSync(new URL('../server/local.sql', import.meta.url), 'utf8'));
  db.exec("INSERT INTO local_accounts VALUES (3, 'Parent')");
  store.putSetting('app', 'people', ['Parent']);
  store.putSetting('user:3', 'permissions', ['core.view_sleep']);
  return {db, store};
}

test('identity and permissions come from the current household and the saved ID together', t => {
  const {db, store} = fixture(t);
  const actor = localActor(db, store, 3, 'Parent');
  need(store, actor, 'sleep', 'view');
  assert.throws(() => localActor(db, store, 4, 'Parent'), {status:403});
  assert.throws(() => localActor(db, store, 3, 'Other'), {status:403});
  assert.throws(() => need(store, actor, 'sleep', 'add'), {status:403});
  store.putSetting('app', 'people', []);
  assert.throws(() => localActor(db, store, 3), {status:403});
});

test('uncommitted and saved sleep intervals reject intersections but allow adjacent periods', t => {
  const {db} = fixture(t);
  const times = [10,11,12,13].map(h => `2026-09-01T${h}:00:00.000Z`);
  const body = JSON.stringify({start:times[1],end:times[2]});
  db.prepare("INSERT INTO local_stops VALUES(20,'op',3,100,?,null,0,'sleep')").run(body);
  assert.throws(() => checkSleep(db, 1, times[0], times[2]), {status:400});
  checkSleep(db, 1, times[0], times[2], undefined, 20);
  db.exec('DELETE FROM local_stops');
  db.prepare("INSERT INTO local_records VALUES('sleep',42,1,?,?)").run(times[1],body);
  assert.throws(() => checkSleep(db, 1, times[1], times[3]), {status:400});
  checkSleep(db, 1, times[1], times[2], 42);
  checkSleep(db, 1, times[0], times[1]);
  checkSleep(db, 1, times[2], times[3]);
  checkSleep(db, 2, times[1], times[2]);
});

test('a failed local write rolls back the event and the receipt together', t => {
  const {db, store} = fixture(t);
  const id = '00000000-1111-4222-8333-444444444444';
  store.beginOperation({id:id,adult:'Parent',resource:'timers',requestBody:{},intent:{},metadata:{local:true,digest:'old'}});
  assert.throws(() => transaction(db, () => {
    store.putSetting('app','test',1);
    updateResult(db, id, {status:'saved',id:'sleep:42'});
    throw new Error('abort');
  }), /abort/);
  assert.equal(store.getOperation(id)?.state, 'pending');
  assert.equal(store.getSetting('app','test'), null);
  transaction(db, () => updateResult(db, id, {status:'saved',id:'sleep:42'}));
  assert.equal(store.getOperation(id)?.babyBuddyId, 'sleep:42');
  assert.equal((store.getOperation(id)?.metadata as any).digest, 'old');
});
