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

export interface PushConflict<T = BillRecord> {
  ok: false;
  /** The remote row that rejected the CAS, as it is right now. */
  remote: T;
}

export type PushResult<T = BillRecord> = PushAck | PushConflict<T>;

/**
 * An expense as stored on the server (design §4: `bills/{billUuid}/expenses/{uuid}`).
 * People travel as uuids, never as the device-local ints.
 */
export interface ExpenseRecord {
  uuid: string;
  billUuid: string;
  /**
   * Denormalized from the parent bill: Firestore cannot filter a subcollection
   * across parents by owner, so the since-cursor pull (§9) reads it from here.
   */
  ownerUid: string;
  name: string;
  amount: number;
  /** ISO string, mirroring the local props shape. */
  date: string;
  payerUuid: string;
  participantUuids: string[];
  kind?: 'expense' | 'payment';
  rev: number;
  updatedAt: number;
  deleted: boolean;
}

/** What a device sends when pushing an expense. */
export type ExpensePushPayload = Omit<ExpenseRecord, 'rev' | 'updatedAt'>;

/**
 * A contact as stored on the server (`users/{ownerUid}/contacts/{emailKey}`).
 * `emailKey` is the normalized email when set — the deterministic identity that
 * makes two devices converge on one row — and the uuid otherwise (§14).
 */
export interface ContactRecord {
  uuid: string;
  ownerUid: string;
  emailKey: string;
  name: string;
  email: string;
  photo_url: string;
  rev: number;
  updatedAt: number;
  deleted: boolean;
}

/** What a device sends when pushing a contact. */
export type ContactPushPayload = Omit<ContactRecord, 'rev' | 'updatedAt'>;

/**
 * A public account profile (`users/{firebaseUid}`, §4): readable by any signed-in
 * user, and the only thing the server knows about people who are not our contacts.
 */
export interface UserProfileRecord {
  uuid: string;
  name: string;
  photoUrl: string;
}

/**
 * Remote storage port (Firestore in production, a fake in unit tests). Calls must
 * be safe to retry: a cycle that dies halfway re-runs from the last cursor.
 */
export interface SyncTransport {
  /** Every bill doc of this owner changed after `since`, tombstones included. */
  pullBills(ownerUid: string, since: number): Promise<BillRecord[]>;
  /** Every expense doc of this owner's bills changed after `since`, tombstones included. */
  pullExpenses(ownerUid: string, since: number): Promise<ExpenseRecord[]>;
  /** Every contact doc of this owner changed after `since`, tombstones included. */
  pullContacts(ownerUid: string, since: number): Promise<ContactRecord[]>;
  /**
   * Profiles for the account-user uuids a pulled expense references (§3 lazy
   * fetch). Ids the server does not know simply come back missing.
   */
  fetchUserProfiles(uuids: string[]): Promise<UserProfileRecord[]>;
  /**
   * Compare-and-swap write: commits when no doc exists or its `rev` equals
   * `baseRev`; otherwise rejects with the current remote record.
   */
  pushBill(payload: BillPushPayload, baseRev: number | undefined): Promise<PushResult>;
  pushExpense(payload: ExpensePushPayload, baseRev: number | undefined): Promise<PushResult<ExpenseRecord>>;
  pushContact(payload: ContactPushPayload, baseRev: number | undefined): Promise<PushResult<ContactRecord>>;
}
