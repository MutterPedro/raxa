import {
  BillPushPayload,
  BillRecord,
  ContactPushPayload,
  ContactRecord,
  ExpensePushPayload,
  ExpenseRecord,
  PushResult,
  SyncTransport,
  UserProfileRecord,
} from '../../../src/core/sync/SyncTransport';

/**
 * In-memory "server" for sync tests: bill, expense and contact docs, account
 * profiles, and a deterministic clock. Tests mutate the `*Docs` arrays directly
 * to simulate another device having written.
 */
export class SyncTransportFake implements SyncTransport {
  public readonly docs: BillRecord[] = [];
  public readonly expenseDocs: ExpenseRecord[] = [];
  public readonly contactDocs: ContactRecord[] = [];
  public readonly profiles: UserProfileRecord[] = [];
  /** How many pull/push/profile calls the service made (assert "no-ops" with these). */
  public pulls = 0;
  public pushes = 0;
  public profileFetches = 0;
  /** Every server write takes the next value, so acks never tie by accident. */
  public serverClock = 1_000_000;

  static build(): SyncTransportFake {
    return new SyncTransportFake();
  }

  /** Places a doc exactly as another device left it (device B wrote, we pull). */
  seedBill(doc: Partial<BillRecord> & { uuid: string; ownerUid: string }): BillRecord {
    const record: BillRecord = {
      name: 'Seeded bill',
      date: '2026-01-01T00:00:00.000Z',
      rev: 1,
      updatedAt: ++this.serverClock,
      deleted: false,
      ...doc,
    };
    this.docs.push(record);

    return record;
  }

  /** Places an expense doc of a bill the owner shares (device B wrote it). */
  seedExpense(doc: Partial<ExpenseRecord> & { uuid: string; billUuid: string }): ExpenseRecord {
    const record: ExpenseRecord = {
      name: 'Seeded expense',
      amount: 100,
      ownerUid: 'seed-owner', // the fake resolves ownership through the parent bill
      date: '2026-01-01T00:00:00.000Z',
      payerUuid: 'uuid-payer',
      participantUuids: ['uuid-payer'],
      rev: 1,
      updatedAt: ++this.serverClock,
      deleted: false,
      ...doc,
    };
    this.expenseDocs.push(record);

    return record;
  }

  /** Places a contact doc of this owner (device B wrote it). */
  seedContact(doc: Partial<ContactRecord> & { uuid: string; ownerUid: string }): ContactRecord {
    const record: ContactRecord = {
      emailKey: doc.uuid,
      name: 'Seeded contact',
      email: '',
      photo_url: '',
      rev: 1,
      updatedAt: ++this.serverClock,
      deleted: false,
      ...doc,
    };
    this.contactDocs.push(record);

    return record;
  }

  /** Places an account profile the lazy people fetch can resolve (a shared friend). */
  seedProfile(uuid: string, name = 'Seeded profile'): UserProfileRecord {
    const profile: UserProfileRecord = { uuid, name, photoUrl: '' };
    this.profiles.push(profile);

    return profile;
  }

  /**
   * Simulates device B writing an existing doc: new `rev`, fresh server clock —
   * unless the change fixes its own `rev`/`updatedAt` (staging an older write).
   */
  remoteWrite<T extends { rev: number; updatedAt: number }>(doc: T, changes: Partial<T> = {}): T {
    Object.assign(doc, { rev: doc.rev + 1, updatedAt: ++this.serverClock }, changes);

    return doc;
  }

  /** Test knob: the next `count` push calls (any kind) reject with a network error. */
  failNextPushes(count: number): void {
    this.pushFailuresRemaining = count;
  }

  private pushFailuresRemaining = 0;

  /** Honors `failNextPushes` with one rejected-Promise push attempt. */
  private maybeFailPush(): Promise<never> | undefined {
    if (this.pushFailuresRemaining > 0) {
      this.pushFailuresRemaining--;

      return Promise.reject(new Error('simulated network failure'));
    }

    return undefined;
  }

  pullBills(ownerUid: string, since: number): Promise<BillRecord[]> {
    this.pulls++;

    return Promise.resolve(
      this.docs.filter((doc) => doc.ownerUid === ownerUid && doc.updatedAt > since).map((doc) => ({ ...doc })),
    );
  }

  pullExpenses(ownerUid: string, since: number): Promise<ExpenseRecord[]> {
    this.pulls++;
    const ownedBills = new Set(this.docs.filter((bill) => bill.ownerUid === ownerUid).map((bill) => bill.uuid));

    return Promise.resolve(
      this.expenseDocs
        .filter((doc) => ownedBills.has(doc.billUuid) && doc.updatedAt > since)
        .map((doc) => ({ ...doc })),
    );
  }

  pullContacts(ownerUid: string, since: number): Promise<ContactRecord[]> {
    this.pulls++;

    return Promise.resolve(
      this.contactDocs.filter((doc) => doc.ownerUid === ownerUid && doc.updatedAt > since).map((doc) => ({ ...doc })),
    );
  }

  fetchUserProfiles(uuids: string[]): Promise<UserProfileRecord[]> {
    this.profileFetches++;
    const wanted = new Set(uuids);

    return Promise.resolve(this.profiles.filter((profile) => wanted.has(profile.uuid)).map((p) => ({ ...p })));
  }

  pushBill(payload: BillPushPayload, baseRev: number | undefined): Promise<PushResult> {
    this.pushes++;
    const failed = this.maybeFailPush();
    if (failed) return failed;
    const doc = this.docs.find((d) => d.uuid === payload.uuid);

    if (doc && doc.rev !== baseRev) {
      return Promise.resolve({ ok: false, remote: { ...doc } });
    }

    const rev = (doc?.rev ?? 0) + 1;
    const serverDate = ++this.serverClock;
    const record: BillRecord = { ...payload, rev, updatedAt: serverDate };
    this.upsert(doc, this.docs, record);

    return Promise.resolve({ ok: true, rev, serverDate });
  }

  pushExpense(payload: ExpensePushPayload, baseRev: number | undefined): Promise<PushResult<ExpenseRecord>> {
    this.pushes++;
    const failed = this.maybeFailPush();
    if (failed) return failed;
    const doc = this.expenseDocs.find((d) => d.uuid === payload.uuid);

    if (doc && doc.rev !== baseRev) {
      return Promise.resolve({ ok: false, remote: { ...doc } });
    }

    const rev = (doc?.rev ?? 0) + 1;
    const serverDate = ++this.serverClock;
    const record: ExpenseRecord = { ...payload, rev, updatedAt: serverDate };
    this.upsert(doc, this.expenseDocs, record);

    return Promise.resolve({ ok: true, rev, serverDate });
  }

  pushContact(payload: ContactPushPayload, baseRev: number | undefined): Promise<PushResult<ContactRecord>> {
    this.pushes++;
    const failed = this.maybeFailPush();
    if (failed) return failed;
    const doc = this.contactDocs.find((d) => d.emailKey === payload.emailKey);

    if (doc && doc.rev !== baseRev) {
      return Promise.resolve({ ok: false, remote: { ...doc } });
    }

    const rev = (doc?.rev ?? 0) + 1;
    const serverDate = ++this.serverClock;
    const record: ContactRecord = { ...payload, rev, updatedAt: serverDate };
    this.upsert(doc, this.contactDocs, record);

    return Promise.resolve({ ok: true, rev, serverDate });
  }

  private upsert<T extends { uuid: string }>(found: T | undefined, store: T[], record: T): void {
    if (found) {
      Object.assign(found, record);
    } else {
      store.push(record);
    }
  }
}
