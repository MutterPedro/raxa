/** A bill as stored on the server; `uuid` is also the remote document id. */
export interface BillRecord {
  uuid: string;
  name: string;
  /** ISO string, mirroring the local props shape. */
  date: string;
  ownerUid: string;
  /** Server revision counter — the CAS token for pushes. */
  rev: number;
  /** Server-clock ms of the last remote write. */
  updatedAt: number;
  /** Tombstone flag: the doc is kept only to replicate the delete. */
  deleted: boolean;
}

/** What a device sends when pushing a bill; the server adds `rev`/`updatedAt`. */
export interface BillPushPayload {
  uuid: string;
  name: string;
  date: string;
  ownerUid: string;
  deleted: boolean;
}

export interface PushAck {
  ok: true;
  rev: number;
  /** Server-clock ms written into local `synced_at` and `updated_at` (§6 rewrite-after-ack). */
  serverDate: number;
}

export interface PushConflict {
  ok: false;
  /** The remote row that rejected the CAS, as it is right now. */
  remote: BillRecord;
}

export type PushResult = PushAck | PushConflict;

/**
 * Remote storage port (Firestore in production, a fake in unit tests). Calls must
 * be safe to retry: a cycle that dies halfway re-runs from the last cursor.
 */
export interface SyncTransport {
  /** Every bill doc of this owner changed after `since`, tombstones included. */
  pullBills(ownerUid: string, since: number): Promise<BillRecord[]>;
  /**
   * Compare-and-swap write: commits when no doc exists or its `rev` equals
   * `baseRev`; otherwise rejects with the current remote record.
   */
  pushBill(payload: BillPushPayload, baseRev: number | undefined): Promise<PushResult>;
}
