import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHousehold } from '../server/household.ts';
import { createRecords } from '../server/records.ts';
import { createSessionService } from '../server/session.ts';
import { openStore } from '../server/store.ts';
import { HttpError } from '../server/http.ts';

const adult = { sessionId: 'A'.repeat(43), csrfToken: 'C'.repeat(43), adult: 'Sage' };
const op = (tail: string) => `00000000-0000-4000-8000-0000000000${tail}`;

function fixture() {
  const store = openStore(':memory:');
  store.createSession({ sessionId: adult.sessionId, csrfToken: adult.csrfToken, adult: adult.adult, babyBuddyUserId: 17, expiresAt: Date.now() + 60_000 });
  const sessions = { get: (id: string) => id === adult.sessionId ? adult : null };
  const records = { state: async () => ({ me: adult.adult, people: ['Sage', 'Rowan'], entries: [{ id: 'changes:1', t: 60, type: 'diaper', by: '=2+2', note: 'He said "ok"' }], today: '2026-10-25' }) };
  return { store, sessions, records };
}

test('duty is unassigned before a handoff and after the assigned adult is removed', async () => {
  const f = fixture(); f.store.putSetting('app', 'people', ['Sage', 'Rowan']);
  const other = {...adult, sessionId:'B'.repeat(43),adult:'Rowan'};
  f.store.createSession({...other,babyBuddyUserId:18,expiresAt:Date.now()+60000});
  f.sessions.get = id => id === adult.sessionId ? adult : id === other.sessionId ? other : null;
  const household = createHousehold({...f, records: f.records as never});
  try {
    const initial = await household.state(adult);
    assert.equal(initial.duty, null);
    assert.equal((await household.state(other)).duty,null);
    household.saveDuty(adult, {operationId: op('31'), who: 'Sage', note: 'Private handoff', expectedDutyVersion: initial.dutyVersion});
    assert.equal((await household.state(adult)).duty, 'Sage');
    assert.equal((await household.state(other)).duty,'Sage');
    assert.throws(() => household.saveDuty(other, {operationId: op('32'), who: 'Rowan', expectedDutyVersion: initial.dutyVersion}), {status: 409});
    f.store.putSetting('app', 'people', ['Rowan']);
    const removed = await household.state(adult);
    assert.equal(removed.duty, null);
    assert.equal(removed.dutyNote, '');
    assert.equal(removed.dutyHistory.length, 1);
  } finally { f.store.close(); }
});

test('the gateway requires a loaded duty version and replays a confirmed claim', async () => {
  const f = fixture(); f.store.putSetting('app', 'people', ['Sage', 'Rowan']);
  const household = createHousehold({...f, records: f.records as never, requireDutyVersion:true});
  try {
    const claim = {operationId:op('33'),who:'Sage'};
    assert.throws(() => household.saveDuty(adult, claim), {status:409});
    const versioned = {...claim,expectedDutyVersion:(await household.state(adult)).dutyVersion};
    assert.equal(household.saveDuty(adult,versioned).status,'saved');
    assert.equal(household.saveDuty(adult,versioned).status,'saved');
    assert.equal(f.store.listDutyHistory().length,1);
  } finally { f.store.close(); }
});

test('preferences validate web values and stay private to the authenticated adult', () => {
  const { store, sessions, records } = fixture(), household = createHousehold({ store, sessions, records: records as never });
  try {
    assert.equal(household.savePreference(adult, { operationId: op('01'), lang: 'es', units: 'us', palette: 'Sorbet', night: true }).status, 'saved');
    assert.deepEqual(store.getSetting('user:17', 'preferences'), { lang: 'es', units: 'us', palette: 'Sorbet', night: true });
    assert.throws(() => household.savePreference(adult, { operationId: op('02'), lang: 'fr', units: 'metric', palette: 'Sorbet', night: false }), (error: unknown) => error instanceof HttpError && error.status === 400);
    assert.throws(() => household.savePreference(adult, { operationId: op('03'), lang: 'en', units: 'metric', palette: 'unknown', night: false }), (error: unknown) => error instanceof HttpError && error.status === 400);
  } finally { store.close(); }
});

test('the optional growth chart retains the child and table choice and can be cleared', async () => {
  const { store, sessions, records } = fixture(), household = createHousehold({ store, sessions, records: records as never });
  const settings = { lang: 'en', units: 'metric', palette: 'Sorbet', night: false };
  try {
    const growthChart = { childId: 7, sex: 'girls' };
    assert.equal(household.savePreference(adult, { ...settings, operationId: op('11'), growthChart }).status, 'saved');
    assert.deepEqual((await household.state(adult)).preferences.growthChart, growthChart);
    assert.throws(() => household.savePreference(adult, { ...settings, operationId: op('12'), growthChart: { childId: 7, sex: 'any' } }), { status: 400 });
    assert.equal(household.savePreference(adult, { ...settings, operationId: op('13'), growthChart: null }).status, 'saved');
    assert.equal((await household.state(adult)).preferences.growthChart, undefined);
  } finally { store.close(); }
});

// Plan 2026-11-21, Group 1: each adult can turn the forecast facts off. An older client sends no `forecast` and still saves.
test('the optional forecast switch saves on or off, refuses other values, and is not required', async () => {
  const { store, sessions, records } = fixture(), household = createHousehold({ store, sessions, records: records as never });
  const settings = { lang: 'en', units: 'metric', palette: 'Sorbet', night: false };
  try {
    assert.equal(household.savePreference(adult, { ...settings, operationId: op('21'), forecast: 'off' }).status, 'saved');
    assert.equal((await household.state(adult)).preferences.forecast, 'off');
    assert.throws(() => household.savePreference(adult, { ...settings, operationId: op('22'), forecast: 'maybe' }), { status: 400 });
    assert.equal(household.savePreference(adult, { ...settings, operationId: op('23') }).status, 'saved');
    assert.equal((await household.state(adult)).preferences.forecast, undefined);
  } finally { store.close(); }
});

test('duty and reminders require known adults, deduplicate, and limit opt-in to self', async () => {
  const { store, sessions, records } = fixture();
  store.putSetting('app', 'people', ['Sage', 'Rowan']);
  const household = createHousehold({ store, sessions, records: records as never });
  const reminder = { recipient: 'Sage', what: 'feed', scheduledAt: '2026-10-25T16:30:00-06:00', enabled: true };
  try {
    const duty = { operationId: op('04'), who: 'Rowan', note: 'Home' };
    assert.equal(household.saveDuty(adult, duty).status, 'saved');
    assert.equal(household.saveDuty(adult, duty).status, 'saved');
    assert.equal((await household.state(adult)).dutyNoteBy, 'Sage');
    assert.equal((await household.state(adult)).dutyNote, 'Home');
    assert.equal(store.listDutyHistory().length, 1);
    assert.throws(() => household.saveDuty(adult, { ...duty, who: 'Unknown' }), (error: unknown) => error instanceof HttpError && error.status === 400);
    const saved = household.saveReminder(adult, { ...reminder, operationId: op('05') });
    assert.equal(saved.status, 'saved');
    assert.equal('delivery' in saved, false);
    assert.equal(household.saveReminder(adult, { ...reminder, operationId: op('05') }).status, 'saved');
    const savedId = (saved as {id: string}).id;
    assert.equal(savedId, 'reminder:00000000-0000-4000-8000-000000000005');
    assert.equal(household.saveReminder(adult, { ...reminder, enabled: false, operationId: op('08') }, savedId).status, 'saved');
    assert.throws(() => household.saveReminder(adult, { ...reminder, recipient: 'Rowan', operationId: op('06') }), (error: unknown) => error instanceof HttpError && error.status === 403);
    const state = await household.state(adult);
    assert.equal(state.duty, 'Rowan');
    assert.equal((state.dutyHistory as unknown[]).length, 1);
    assert.equal((state.people as {name: string; onDuty: boolean}[]).find(person => person.name === 'Rowan')?.onDuty, true);
    assert.equal('delivery' in (state.reminders as Record<string, unknown>[])[0], false);
    assert.equal((state.entries as {type: string}[]).filter(entry => entry.type === 'reminder').length, 1);
  } finally { store.close(); }
});

test('CSV refuses a partial measurement read', async () => {
  const {store,sessions,records}=fixture();
  const household=createHousehold({store,sessions,records:{state:async()=>({...await records.state(),unavailableResources:['height']})} as never});
  try {await assert.rejects(household.exportCsv(adult,{from:'2026-10-25',to:'2026-10-26'}),{status:503});}
  finally {store.close();}
});

test('CSV export quotes fields and prefixes formula-leading values', async () => {
  const { store, sessions, records } = fixture(), household = createHousehold({ store, sessions, records: records as never });
  try {
    const csv = await household.exportCsv(adult, { from: '2026-10-25', to: '2026-10-26' });
    assert.match(csv, /"'=2\+2"/);
    assert.match(csv, /"He said ""ok"""/);
    assert.match(csv, /"2026-10-25","1:00 AM"/);
    assert.match(csv, /\{""type"":""diaper""/);
  } finally { store.close(); }
});

test('CSV export formats records with seconds as whole clock minutes across midnight', async () => {
  const records = { state: async () => ({ today: '2026-10-25', entries: [
    { t: 60.5, type: 'diaper' },
    { t: -0.5, type: 'diaper' },
    { t: 1440.5, type: 'diaper' },
  ] }) };
  const household = createHousehold({ store: {} as never, sessions: {} as never, records: records as never });
  const csv = await household.exportCsv(adult, { from: '2026-10-24', to: '2026-10-27' });
  assert.match(csv, /"2026-10-25","1:00 AM"/);
  assert.match(csv, /"2026-10-24","11:59 PM"/);
  assert.match(csv, /"2026-10-26","12:00 AM"/);
});

test('CSV export names breast milk, formula, and nursing in the detail column', async () => {
  // Failure case: bottle rows exporting an empty detail cell so breast milk bottles read identically to formula.
  const records = { state: async () => ({ today: '2026-10-25', entries: [
    { t: 60, type: 'feed', side: 'L', dur: 15, by: 'Rowan' },
    { t: 180, type: 'bottle', milk: 'breast', ml: 120, by: 'Rowan' },
    { t: 300, type: 'bottle', milk: 'formula', ml: 90, by: 'Sage' },
  ] }) };
  const household = createHousehold({ store: {} as never, sessions: {} as never, records: records as never });
  const csv = await household.exportCsv(adult, { from: '2026-10-24', to: '2026-10-26' });
  assert.match(csv, /"feed","nursing \(L\)"/);
  assert.match(csv, /"bottle","breast milk"/);
  assert.match(csv, /"bottle","formula"/);
});

test('new duty handoffs append once and survive a store restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'little-days-duty-')), path = join(dir, 'store.sqlite');
  let store = openStore(path);
  try {
    store.appendDutyHistory({ operationId: op('11'), who: 'Rowan', note: 'Shift A', adult: 'Sage', occurredAt: '2026-10-25T12:00:00.000Z' });
    store.appendDutyHistory({ operationId: op('11'), who: 'Rowan', note: 'Shift A', adult: 'Sage', occurredAt: '2026-10-25T12:00:00.000Z' });
    store.appendDutyHistory({ operationId: op('12'), who: 'Sage', note: 'Bottle at 2 am', adult: 'Rowan', occurredAt: '2026-10-25T13:00:00.000Z' });
    assert.equal(store.listDutyHistory().length, 2);
    store.close();
    store = openStore(path);
    assert.deepEqual(store.listDutyHistory().map(item => item.who), ['Rowan', 'Sage']);
    assert.equal(store.getSetting('app', 'duty'), 'Sage');
    assert.equal(store.getSetting('app', 'dutyNote'), 'Bottle at 2 am');
    assert.equal(store.listDutyHistory()[1].note, 'Bottle at 2 am');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('records use the real three-argument SessionService request contract', async () => {
  const store = openStore(':memory:');
  const upstream = {
    login: async (username: string) => ({ cookies: new Map(), csrfToken: 'unused', userId: 17, username }),
    request: async (_session: unknown, request: {resource: string; method: string}) => {
      if (request.resource === 'changes' && request.method === 'POST') return { id: 55 };
      if (request.resource === 'changes' && request.method === 'GET') return [];
      throw new Error('Unexpected upstream request');
    },
    identity: async (session: {userId: number; username: string}) => ({ id: session.userId, username: session.username }),
    logout: async () => {},
  };
  const sessions = createSessionService({ store, babyBuddy: upstream });
  try {
    const session = await sessions.login('Sage', 'password', sessions.issueLoginCsrf());
    store.putSetting('user:17', 'permissions', ['core.add_diaperchange', 'core.view_diaperchange', 'core.view_child']);
    store.putSetting('app', 'child', { id: 7, slug: 'ada' });
    const records = createRecords({ store, sessions });
    const result = await records.createEvent(session, { operationId: op('07'), event: { type: 'diaper', kind: 'W', time: '2026-10-25T16:00:00Z' } });
    assert.equal(result.status, 'saved');
    assert.equal(result.id, 'changes:55');
  } finally { store.close(); }
});

test('a failed handoff receipt leaves no assignment, history entry or pending save', () => {
  const f = fixture();
  f.store.putSetting('app','people',['Sage','Rowan']);
  const household = createHousehold({...f,records:f.records as never});
  const input = {operationId:op('68'),who:'Rowan',note:'Bring the bag'};
  const finish = f.store.finishOperation;
  try {
    f.store.finishOperation = () => { throw new Error('Write failed'); };
    assert.throws(() => household.saveDuty(adult,input),/Write failed/);
    assert.equal(f.store.getSetting('app','duty'),null);
    assert.equal(f.store.getOperation(input.operationId),null);
    assert.deepEqual(f.store.listDutyHistory(),[]);
    f.store.finishOperation = finish;
    assert.equal(household.saveDuty(adult,input).status,'saved');
    assert.equal(f.store.listDutyHistory().length,1);
  } finally { f.store.close(); }
});
