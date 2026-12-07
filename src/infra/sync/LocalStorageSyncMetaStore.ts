import type { SyncMetaStore } from '../../core/sync/SyncMetaStore';

/**
 * Per-collection pull cursors in localStorage (chosen over a Dexie
 * table: no schema version bump needed, and a lost cursor is harmless —
 * the next cycle re-pulls from 0 and the merge is idempotent).
 */
export class LocalStorageSyncMetaStore implements SyncMetaStore {
  private static readonly PREFIX = 'raxa:sync:cursor:';
  private static readonly BOUND_UID_KEY = 'raxa:sync:bound-uid';

  get(key: string): Promise<number> {
    const raw = window.localStorage.getItem(LocalStorageSyncMetaStore.PREFIX + key);
    const value = raw === null ? 0 : Number(raw);

    return Promise.resolve(Number.isFinite(value) ? value : 0);
  }

  set(key: string, value: number): Promise<void> {
    window.localStorage.setItem(LocalStorageSyncMetaStore.PREFIX + key, String(value));

    return Promise.resolve();
  }

  getBoundUid(): Promise<string | undefined> {
    return Promise.resolve(window.localStorage.getItem(LocalStorageSyncMetaStore.BOUND_UID_KEY) ?? undefined);
  }

  setBoundUid(uid: string): Promise<void> {
    window.localStorage.setItem(LocalStorageSyncMetaStore.BOUND_UID_KEY, uid);

    return Promise.resolve();
  }
}
