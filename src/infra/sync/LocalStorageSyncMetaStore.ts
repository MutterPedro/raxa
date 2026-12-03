import type { SyncMetaStore } from '../../core/sync/SyncMetaStore';

/**
 * Per-collection pull cursors in localStorage (design §9 explicitly allows this
 * over a Dexie table: no schema version bump needed, and a lost cursor is
 * harmless — the next cycle re-pulls from 0 and the merge is idempotent).
 */
export class LocalStorageSyncMetaStore implements SyncMetaStore {
  private static readonly PREFIX = 'raxa:sync:cursor:';

  get(key: string): Promise<number> {
    const raw = window.localStorage.getItem(LocalStorageSyncMetaStore.PREFIX + key);
    const value = raw === null ? 0 : Number(raw);

    return Promise.resolve(Number.isFinite(value) ? value : 0);
  }

  set(key: string, value: number): Promise<void> {
    window.localStorage.setItem(LocalStorageSyncMetaStore.PREFIX + key, String(value));

    return Promise.resolve();
  }
}
