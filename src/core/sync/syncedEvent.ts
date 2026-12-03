/**
 * The window event name that announces "the local rows may have changed under
 * you" after a sync cycle wrote something (design §10 invariant 3): visible
 * screens subscribe and refetch from Dexie. The event carries nothing — reads
 * are local and cheap.
 */
export const SYNCED_EVENT = 'raxa:synced';
