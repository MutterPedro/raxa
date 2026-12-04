import { useEffect } from 'react';

import { SYNC_FAILED_EVENT, SyncRowKind, SyncStalledRow } from '../../core/sync/syncFailedEvent';
import { useToast } from './Toast';

/** Possessive noun per row kind, [singular, plural] — user-facing Portuguese. */
const NOUNS: Record<SyncRowKind, [string, string]> = {
  bill: ['sua fatura', 'suas faturas'],
  expense: ['sua despesa', 'suas despesas'],
  contact: ['seu contato', 'seus contatos'],
};

/**
 * Renders nothing; listens for `raxa:sync-failed` (rows that just failed their
 * third consecutive push) and surfaces one non-blocking toast per event. The
 * worker keeps retrying regardless of what the user does with this toast.
 */
export default function SyncStallToast() {
  const { notify } = useToast();

  useEffect(() => {
    const onStalled = (event: Event): void => {
      const rows = (event as CustomEvent<SyncStalledRow[]>).detail;
      const kinds = new Set(rows.map((row) => row.kind));
      const label = kinds.size > 1 ? 'alguns itens' : NOUNS[rows[0].kind][rows.length > 1 ? 1 : 0];
      notify(`Ainda não foi possível sincronizar ${label}. Vamos tentar novamente.`, { duration: 6000 });
    };

    window.addEventListener(SYNC_FAILED_EVENT, onStalled);

    return () => window.removeEventListener(SYNC_FAILED_EVENT, onStalled);
  }, [notify]);

  return null;
}
