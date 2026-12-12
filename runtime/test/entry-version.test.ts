import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {createRecords} from '../server/records.ts';
import {createPhotos} from '../server/photos.ts';
import {openStore} from '../server/store.ts';
import {entryVersion} from '../server/entry-version.ts';
import {HttpError} from '../server/http.ts';

function fixture() {
  const store = openStore(':memory:');
  const session = {sessionId: 'a'.repeat(43), csrfToken: 'b'.repeat(43), adult: 'One'};
  store.createSession({...session, babyBuddyUserId: 17, expiresAt: Date.now() + 60000});
  store.putSetting('app', 'child', {id: 7, slug: 'test'});
  store.putSetting('user:17', 'permissions', ['child', 'sleep', 'note'].flatMap(model => ['view', 'add', 'change', 'delete'].map(action => `core.${action}_${model}`)));
  const period = {start: '2026-10-25T14:00:00Z', end: '2026-10-25T16:00:00Z'};
  let row: any = {id: 42, child: 7, ...period, nap: true, notes: 'original'};
  let writes = 0, failPatch = false;
  const sessions = {people: () => ['One'], request: async (_id: string, input: any) => {
    if (input.resource === 'children') return {id: 7, slug: 'test', first_name: 'Test', birth_date: '2026-01-01'};
    if (input.resource !== 'sleep') return [];
    if (input.method === 'PATCH') { writes++; if (failPatch) throw new Error('network lost'); row = {...row, ...input.body}; }
    if (input.method === 'DELETE') { writes++; row = null; return null; }
    if (!row && input.id) throw new HttpError(404, 'Missing');
    return structuredClone(input.id ? row : row ? [row] : []);
  }};
  const records = createRecords({store, sessions, requireVersions: true, now: () => new Date('2026-10-25T18:00:00Z')});
  const edit = (version: string | undefined, note: string, operationId = randomUUID()) => records.updateEvent(session, 'sleep:42', {operationId, event: {type: 'sleep', ...period, nap: true, note, ...(version ? {version} : {})}});
  return {store, session, sessions, records, period, edit, version: () => entryVersion(row, store.getEventMetadata('sleep', '42')), mutate: (change: object) => {Object.assign(row, change);}, row: () => row, writes: () => writes, fail: () => {failPatch = true;}};
}
const stale = (error: any) => error.status === 409 && error.details?.code === 'stale_entry';

test('record fingerprints protect same-time edits, stale deletes, split, missing versions and metadata changes', async () => {
  const f = fixture();
  try {
    const loaded = (await f.records.state(f.session) as any).entries[0];
    assert.equal(loaded.version, f.version());
    const id = randomUUID();
    assert.equal((await f.edit(loaded.version, 'corrected', id)).status, 'saved');
    assert.equal((await f.edit(loaded.version, 'corrected', id)).status, 'saved');
    await assert.rejects(f.edit(loaded.version, 'old'), stale);
    await assert.rejects(f.records.deleteEvent(f.session, 'sleep:42', {operationId: randomUUID(), version: loaded.version}), stale);
    await assert.rejects(f.records.splitEvent(f.session, 'sleep:42', {operationId: randomUUID(), split: {version: loaded.version, wokeAt: '2026-10-25T15:00:00Z', sleptAt: '2026-10-25T15:10:00Z', expected: f.period}}), stale);
    await assert.rejects(f.edit(undefined, 'old page'), stale);
    const before = f.version();
    f.store.putEventMetadata({resource: 'sleep', babyBuddyId: '42', adult: 'One', metadata: {annotation: 'new'}});
    await assert.rejects(f.edit(before, 'metadata stale'), stale);
    assert.equal(f.row().notes, 'corrected');
    assert.equal(f.writes(), 1);
  } finally {f.store.close();}
});

test('different request IDs cannot overwrite the same loaded version concurrently', async () => {
  const f = fixture();
  try {
    const version = f.version();
    const results = await Promise.allSettled([f.edit(version, 'first'), f.edit(version, 'second')]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    assert.ok(stale(rejected.reason));
    assert.equal(f.writes(), 1);
  } finally {f.store.close();}
});

test('simultaneous copies of the same request share one result instead of a stale-version error', async () => {
  const f = fixture();
  try {
    const version = f.version(), id = randomUUID();
    const results = await Promise.all([f.edit(version, 'first', id), f.edit(version, 'first', id)]);
    assert.ok(results.every(result => result.status === 'saved'));
    assert.equal(f.writes(), 1);
  } finally {f.store.close();}
});

test('an unresolved update blocks a second mutation and metadata drift prevents recovery from resending', async () => {
  const f = fixture();
  try {
    const operationId = randomUUID(), version = f.version();
    f.fail();
    assert.equal((await f.edit(version, 'uncertain', operationId)).status, 'pending');
    await assert.rejects(f.edit(version, 'different'), (error: any) => error.status === 409);
    f.store.putEventMetadata({resource: 'sleep', babyBuddyId: '42', adult: 'One', metadata: {annotation: 'new'}});
    const recovered = await f.records.operation(f.session, operationId);
    assert.equal(recovered.needsReview, true);
    assert.equal(f.writes(), 1);
  } finally {f.store.close();}
});

test('local appointment versions survive display-day changes and reject a stale form or deleted record', async () => {
  const f = fixture();
  try {
    const id = randomUUID(), target = `app:${id}`;
    const event = {type: 'other', what: 'appointment', time: '2026-10-26T17:00:00Z', title: 'Checkup', note: 'original'};
    await f.records.createEvent(f.session, {operationId: id, event});
    const first = (await f.records.state(f.session) as any).upcomingAppointments[0];
    const nextDay = createRecords({store: f.store, sessions: f.sessions, requireVersions: true, now: () => new Date('2026-10-26T18:00:00Z')});
    const later = (await nextDay.state(f.session) as any).entries.find((entry: any) => entry.id === target);
    assert.equal(first.version, later.version);
    await f.records.updateEvent(f.session, target, {operationId: randomUUID(), event: {...event, version: first.version, note: 'corrected'}});
    await assert.rejects(f.records.updateEvent(f.session, target, {operationId: randomUUID(), event: {...event, version: first.version, title: 'Changed'}}), stale);
    const current = (await f.records.state(f.session) as any).upcomingAppointments[0];
    await f.records.deleteEvent(f.session, target, {operationId: randomUUID(), version: current.version});
    await assert.rejects(f.records.updateEvent(f.session, target, {operationId: randomUUID(), event: {...event, version: current.version}}), (error: any) => stale(error) && error.details.deleted === true);
  } finally {f.store.close();}
});

test('photo replacement rejects a stale note before upload and shares pending-target protection', async () => {
  const f = fixture();
  try {
    const note = {id: 8, child: 7, note: 'current', time: '2026-10-25T15:00:00Z', image: null};
    f.store.putEventMetadata({resource: 'notes', babyBuddyId: '8', adult: 'One', metadata: {appType: 'note', childId: 7}});
    let uploads = 0;
    const photos = createPhotos({store: f.store, sessions: {request: async (_id, request) => {if (request.method !== 'GET') uploads++; return note;}} as any, baseUrl: 'http://unused', requireVersions: true});
    const bytes = Buffer.from([255,216,255,0]);
    const input = {operationId: randomUUID(), event: {id: 'notes:8', type: 'note', text: 'new', time: note.time, version: 'old'}, bytes, mime: 'image/jpeg', digest: 'synthetic'};
    await assert.rejects(photos.upload(f.session, input), (error: any) => stale(error) && error.details.current.version === entryVersion(note, f.store.getEventMetadata('notes', '8')));
    assert.equal(uploads, 0);
    f.store.beginOperation({id: randomUUID(), adult: 'One', resource: 'update:notes', intent: {target: 'notes:8'}, requestBody: {}, metadata: {}});
    await assert.rejects(photos.upload(f.session, {...input, operationId: randomUUID(), event: {...input.event, version: entryVersion(note, f.store.getEventMetadata('notes', '8'))}}), (error: any) => error.status === 409);
    assert.equal(uploads, 0);
  } finally {f.store.close();}
});
