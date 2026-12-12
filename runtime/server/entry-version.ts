import {createHash} from 'node:crypto';
import {canonical, type Store} from './store.ts';
import {HttpError} from './http.ts';

export const entryVersion = (row: unknown, metadata: unknown = null): string => createHash('sha256').update(canonical({row, metadata})).digest('hex');
const locks = new WeakMap<Store, Map<string, Promise<unknown>>>();

export async function withEntryLock<T>(store: Store, id: string, action: () => Promise<T>): Promise<T> {
  let map = locks.get(store);
  if (!map) { map = new Map(); locks.set(store, map); }
  const previous = map.get(id) ?? Promise.resolve();
  const running = previous.catch(() => {}).then(action);
  map.set(id, running);
  try { return await running; }
  finally { if (map.get(id) === running) map.delete(id); }
}

export function staleEntry(id: string, current: Record<string, unknown> | null): never {
  throw new HttpError(409, 'This entry changed. Review the current record before saving again.', {code: 'stale_entry', id, current, deleted: current === null});
}

export function requireEntryVersion(id: string, version: unknown, current: Record<string, unknown> | null, required: boolean): void {
  if (version === undefined && !required) return;
  if (typeof version !== 'string' || !current || version !== current.version) staleEntry(id, current);
}

export function requireSettledEntry(store: Store, id: string, operationId: string): void {
  if (store.pendingOperations().some(op => op.id !== operationId && typeof op.intent === 'object' && op.intent !== null && ((op.intent as Record<string, unknown>).target === id || (op.resource === 'photo' && `notes:${(op.intent as Record<string, unknown>).target}` === id)))) {
    throw new HttpError(409, 'Another save for this entry is still being checked. Check its status before editing.');
  }
}
