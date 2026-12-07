/**
 * Tiny key/value store for sync bookkeeping (per-collection pull cursors).
 * Backed by a Dexie meta table in production and by a Map in unit tests.
 */
export interface SyncMetaStore {
  /** The stored value, or 0 when the key was never written (full pull). */
  get(key: string): Promise<number>;
  set(key: string, value: number): Promise<void>;
  /** The uid whose data this device's tables currently mirror, or undefined when no account has logged in here yet. */
  getBoundUid(): Promise<string | undefined>;
  setBoundUid(uid: string): Promise<void>;
}
