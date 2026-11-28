import { auto_increment_field, field, list_field, table } from '../utils/decorators/database';

export interface ExpenseProps {
  name: string;
  billId: number;
  participantIds: number[];
  payerId: number;
  amount: number;
  date: string;
  /** When the row last matched the server; absent means local changes not yet synced. */
  synced_at?: number;
  /** Global row id (the remote document id); stamped at creation, stable across devices. */
  uuid?: string;
  /** Last remote revision this device saw (absent = never pushed). */
  rev?: number;
  /** Ms of the last local write (server clock once a push acked); LWW tie-breaker. */
  updated_at?: number;
  /** Tombstone: set instead of hard-deleting so the delete can replicate. */
  deleted_at?: number;
  /** 'payment' is a Quitar settlement (payer=debtor, single participant=creditor). */
  kind?: 'expense' | 'payment';
}

@table('expense')
export default class Expense {
  // Versions 1-4 are history; v5 adds the sync columns plus the expense/payment kind
  // (settled in docs/entities-sync.md §5). Dexie *replaces* (never merges) the schema
  // of a table listed in a new version, so every field is re-declared under v5.
  @auto_increment_field(1, 'id')
  @auto_increment_field(4, 'id')
  @auto_increment_field(5, 'id')
  id: number = 0;

  @field(1, 'name')
  @field(4, 'name')
  @field(5, 'name')
  name: string = '';

  @field(1, 'billId')
  @field(4, 'billId')
  @field(5, 'billId')
  billId: number = 0;

  @list_field(1, 'participantIds')
  @list_field(4, 'participantIds')
  @list_field(5, 'participantIds')
  participantIds: number[] = [];

  @field(1, 'payerId')
  @field(4, 'payerId')
  @field(5, 'payerId')
  payerId: number = 0;

  @field(1, 'amount')
  @field(4, 'amount')
  @field(5, 'amount')
  amount: number = 0;

  @field(1, 'date')
  @field(4, 'date')
  @field(5, 'date')
  date: Date = new Date();

  @field(4, 'synced_at')
  @field(5, 'synced_at')
  synced_at?: number;

  @field(5, 'uuid')
  uuid?: string;

  @field(5, 'rev')
  rev?: number;

  @field(5, 'updated_at')
  updated_at?: number;

  @field(5, 'deleted_at')
  deleted_at?: number;

  @field(5, 'kind')
  kind?: 'expense' | 'payment';
}
