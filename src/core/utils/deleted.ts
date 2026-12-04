/**
 * Tombstone predicate: a row whose `deleted_at` is set is deleted
 * for every reader — only the sync worker and a future purge ever see it.
 */
export function alive<T extends { deleted_at?: number }>(row: T): boolean {
  return row.deleted_at === undefined;
}
