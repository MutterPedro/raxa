import { BillPushPayload, BillRecord, PushResult, SyncTransport } from '../../../src/core/sync/SyncTransport';

/**
 * In-memory "server" for sync tests: bill docs plus a deterministic clock.
 * Tests mutate `docs` directly to simulate another device having written.
 */
export class SyncTransportFake implements SyncTransport {
  public readonly docs: BillRecord[] = [];
  /** How many pull/push calls the service made (assert "no-ops" with these). */
  public pulls = 0;
  public pushes = 0;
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

  pullBills(ownerUid: string, since: number): Promise<BillRecord[]> {
    this.pulls++;

    return Promise.resolve(
      this.docs.filter((doc) => doc.ownerUid === ownerUid && doc.updatedAt > since).map((doc) => ({ ...doc })),
    );
  }

  pushBill(payload: BillPushPayload, baseRev: number | undefined): Promise<PushResult> {
    this.pushes++;
    const doc = this.docs.find((d) => d.uuid === payload.uuid);

    if (doc && doc.rev !== baseRev) {
      return Promise.resolve({ ok: false, remote: { ...doc } });
    }

    const rev = (doc?.rev ?? 0) + 1;
    const serverDate = ++this.serverClock;
    const record: BillRecord = { ...payload, rev, updatedAt: serverDate };
    if (doc) {
      Object.assign(doc, record);
    } else {
      this.docs.push(record);
    }

    return Promise.resolve({ ok: true, rev, serverDate });
  }
}
