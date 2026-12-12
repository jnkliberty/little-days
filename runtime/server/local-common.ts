import type {DatabaseSync} from 'node:sqlite';
import type {Store} from './store.ts';
import type {MappedWrite} from './mapping.ts';
import type {createLocalData} from './local-data.ts';
import {childConfig, permissionCode} from './records.ts';
import {HttpError} from './http.ts';
import {overlapError, type Conflict} from './sleep-overlap.ts';

export type LocalActor = {id:number; adult:string};

export function localActor(db: DatabaseSync, store: Store, id: number, adult?: string): LocalActor {
  const row = db.prepare('SELECT username FROM local_accounts WHERE user_id=?').get(id);
  const people = store.getSetting('app', 'people');
  if (typeof row?.username !== 'string' || (adult !== undefined && adult !== row.username)
      || !Array.isArray(people) || !people.includes(row.username)) throw new HttpError(403, 'This account is unavailable.');
  return {id, adult:row.username};
}

export function grant(store: Store, actor: LocalActor, resource: string, action: string): boolean {
  const permissions = store.getSetting(`user:${actor.id}`, 'permissions');
  return Array.isArray(permissions) && permissions.includes(permissionCode(resource, action));
}

export function need(store: Store, actor: LocalActor, resource: string, action: string): void {
  if (!grant(store, actor, resource, action)) throw new HttpError(403, `Your account cannot ${action} ${resource}.`);
}

export function childId(store: Store): number {
  const config = childConfig(store);
  if (!config) throw new HttpError(409, 'Set up the child before saving events.');
  return config.id;
}

export {transaction} from './store.ts';

export function putMapped(store: Store, data: ReturnType<typeof createLocalData>, actor: LocalActor, write: MappedWrite, by = actor.adult): string {
  need(store, actor, write.resource, 'view');
  need(store, actor, write.resource, 'add');
  const row = data.insert(write.resource, write.body);
  store.putEventMetadata({resource:write.resource, babyBuddyId:String(row.id), adult:by, metadata:write.metadata});
  return `${write.resource}:${row.id}`;
}

export function checkSleep(db: DatabaseSync, child: number, start: string, end: string, ignoreId?: number, ownTimer?: number): void {
  const from = Date.parse(start), to = Date.parse(end);
  if (!(from < to)) throw new HttpError(400, 'Choose a sleep end after the start.');
  const conflicts = db.prepare(`SELECT 'sleep:' || id AS id, json_extract(body,'$.start') AS start, json_extract(body,'$.end') AS end
    FROM local_records WHERE resource='sleep' AND child=? AND id<>?
    AND unixepoch(json_extract(body,'$.start'),'subsec') < ?
    AND unixepoch(json_extract(body,'$.end'),'subsec') > ?`).all(child, ignoreId ?? -1, to/1000, from/1000) as Conflict[];
  if (conflicts.length) throw overlapError(conflicts);
  const stops = db.prepare("SELECT event_json FROM local_stops WHERE kind='sleep' AND timer_id<>?").all(ownTimer ?? -1);
  for (const row of stops) {
    const pending = JSON.parse(String(row.event_json));
    if (Date.parse(pending.start) < to && Date.parse(pending.end) > from) throw new HttpError(400, 'This overlaps a sleep that is still being saved.');
  }
}

export function updateResult(db: DatabaseSync, operationId: string, result: Record<string, unknown>): void {
  const ids = Array.isArray(result.ids) ? result.ids : typeof result.id === 'string' ? [result.id] : [];
  const updated = db.prepare(`UPDATE operations SET state=?, babybuddy_id=?, babybuddy_ids_json=?,
    metadata_json=json_set(metadata_json,'$.result',json(?)), updated_at=?
    WHERE id=? AND json_extract(metadata_json,'$.local')=1`)
    .run(String(result.status), ids[0] ?? null, JSON.stringify(ids), JSON.stringify(result), Date.now(), operationId);
  if (updated.changes !== 1) throw new HttpError(409, 'This save cannot be changed.');
}
