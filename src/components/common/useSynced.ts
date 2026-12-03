import { useEffect } from 'react';

import { SYNCED_EVENT } from '../../core/sync/syncedEvent';

/**
 * Re-run `callback` after every sync cycle that changed local rows (§10
 * invariant 3: `raxa:synced` is the only invalidation signal). The refetch is
 * a Dexie read, so screens keep their cached render and silently refresh.
 * Pass a stable callback (useCallback) or the listener rebinds each render.
 */
export function useSynced(callback: () => void): void {
  useEffect(
    function () {
      window.addEventListener(SYNCED_EVENT, callback);

      return () => window.removeEventListener(SYNCED_EVENT, callback);
    },
    [callback],
  );
}
