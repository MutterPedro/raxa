/** Which kind of row a stalled-push report refers to. */
export type SyncRowKind = 'bill' | 'expense' | 'contact';

/** One row whose consecutive push failures just reached the stall threshold. */
export interface SyncStalledRow {
  kind: SyncRowKind;
  id: number;
}

/**
 * The window event name that announces "these rows failed to push three
 * cycles in a row": fired once per failure streak (a successful round trip
 * clears the streak) with a `SyncStalledRow[]` detail, so the UI can surface
 * one non-blocking toast while the worker keeps retrying underneath.
 */
export const SYNC_FAILED_EVENT = 'raxa:sync-failed';
