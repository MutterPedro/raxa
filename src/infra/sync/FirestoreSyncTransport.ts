import { injectable } from 'inversify';
import {
  DocumentData,
  Firestore,
  Query,
  Timestamp,
  collection,
  collectionGroup,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  where,
} from 'firebase/firestore';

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
} from '../../core/sync/SyncTransport';
import { app } from '../firebase';

// Lazy: importing this module (e.g. the root DI container) must not open a
// Firestore connection until a cycle actually runs.
let INSTANCE: Firestore | undefined;

function firestore(): Firestore {
  INSTANCE ??= getFirestore(app);

  return INSTANCE;
}

/** Server timestamps are the sync clock; numeric fallbacks keep hand-seeded docs usable. */
const toMs = (value: unknown): number => (value instanceof Timestamp ? value.toMillis() : Number(value ?? 0));

/**
 * Firestore adapter for the sync worker. `updatedAt` is
 * serverTimestamp() canonically; push acks read back the local store's
 * estimate after commit (server-clock-based, and any drift is corrected by
 * the next pull re-applying the canonical value). The bills and expenses
 * since-queries need composite (ownerUid ASC, updatedAt ASC) indexes — declared
 * in `test/emulator/firestore.indexes.json`, which the emulator loads and a
 * manual `firebase deploy` (with the project's rules) rolls out to production.
 */
@injectable()
export class FirestoreSyncTransport implements SyncTransport {
  pullBills(ownerUid: string, since: number): Promise<BillRecord[]> {
    const q = query(
      collection(firestore(), 'bills'),
      where('ownerUid', '==', ownerUid),
      where('updatedAt', '>', Timestamp.fromMillis(since)),
    );

    return this.recordsOf(q, (id, d) => ({
      uuid: id,
      name: d.name,
      date: d.date,
      ownerUid: d.ownerUid,
      rev: d.rev,
      updatedAt: toMs(d.updatedAt),
      deleted: d.deleted === true,
    }));
  }

  pullExpenses(ownerUid: string, since: number): Promise<ExpenseRecord[]> {
    const q = query(
      collectionGroup(firestore(), 'expenses'),
      where('ownerUid', '==', ownerUid),
      where('updatedAt', '>', Timestamp.fromMillis(since)),
    );

    return this.recordsOf(q, (id, d) => ({
      uuid: id,
      billUuid: d.billUuid,
      ownerUid: d.ownerUid,
      name: d.name,
      amount: d.amount,
      date: d.date,
      payerUuid: d.payerUuid,
      participantUuids: d.participantUuids,
      kind: d.kind,
      rev: d.rev,
      updatedAt: toMs(d.updatedAt),
      deleted: d.deleted === true,
    }));
  }

  pullContacts(ownerUid: string, since: number): Promise<ContactRecord[]> {
    const q = query(
      collection(firestore(), 'users', ownerUid, 'contacts'),
      where('updatedAt', '>', Timestamp.fromMillis(since)),
    );

    return this.recordsOf(q, (id, d) => this.contactRecord(id, d));
  }

  fetchUserProfiles(uuids: string[]): Promise<UserProfileRecord[]> {
    return Promise.all(
      uuids.map(async (uuid) => {
        const snap = await getDoc(doc(firestore(), 'users', uuid));
        if (!snap.exists()) {
          return undefined;
        }
        const d = snap.data() as DocumentData;

        return { uuid, name: d.name ?? '', photoUrl: d.photoUrl ?? '' };
      }),
    ).then((profiles) => profiles.filter((profile): profile is UserProfileRecord => !!profile));
  }

  pushBill(payload: BillPushPayload, baseRev: number | undefined): Promise<PushResult<BillRecord>> {
    return this.cas(`bills/${payload.uuid}`, payload, baseRev, (id, d) => ({
      uuid: id,
      name: d.name,
      date: d.date,
      ownerUid: d.ownerUid,
      rev: d.rev,
      updatedAt: toMs(d.updatedAt),
      deleted: d.deleted === true,
    }));
  }

  pushExpense(payload: ExpensePushPayload, baseRev: number | undefined): Promise<PushResult<ExpenseRecord>> {
    return this.cas(`bills/${payload.billUuid}/expenses/${payload.uuid}`, payload, baseRev, (id, d) => ({
      uuid: id,
      billUuid: d.billUuid,
      ownerUid: d.ownerUid,
      name: d.name,
      amount: d.amount,
      date: d.date,
      payerUuid: d.payerUuid,
      participantUuids: d.participantUuids,
      kind: d.kind,
      rev: d.rev,
      updatedAt: toMs(d.updatedAt),
      deleted: d.deleted === true,
    }));
  }

  pushContact(payload: ContactPushPayload, baseRev: number | undefined): Promise<PushResult<ContactRecord>> {
    // Doc id is the emailKey: two devices typing the same contact converge
    // on one doc. The row's own uuid travels as a field and rides back out in
    // the record.
    return this.cas(`users/${payload.ownerUid}/contacts/${payload.emailKey}`, payload, baseRev, (id, d) =>
      this.contactRecord(id, d),
    );
  }

  /**
   * Compare-and-swap write: the transaction commits only while the stored `rev`
   * still equals `baseRev`, stamping the next rev and a serverTimestamp. The
   * ack's `serverDate` is the committed doc as our local store sees it right
   * after commit — the server estimate, canonical on the next pull.
   */
  private async cas<T extends { rev: number }>(
    path: string,
    payload: DocumentData,
    baseRev: number | undefined,
    toRecord: (id: string, data: DocumentData) => T,
  ): Promise<PushResult<T>> {
    const ref = doc(firestore(), path);
    const outcome = await runTransaction(firestore(), async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) {
        if (baseRev !== undefined) {
          // Doc purged while our row stayed dirty: a tombstone-shaped remote makes
          // the merge delete the local row, which is exactly "gone up there".
          return { ok: false as const, remote: toRecord(ref.id, { deleted: true, rev: 0, updatedAt: 0 }) };
        }
        tx.set(ref, { ...payload, rev: 1, updatedAt: serverTimestamp() });

        return { ok: true as const, rev: 1 };
      }
      const remote = toRecord(ref.id, snap.data() as DocumentData);
      if (remote.rev !== baseRev) {
        return { ok: false as const, remote };
      }
      const rev = (baseRev ?? 0) + 1;
      tx.set(ref, { ...payload, rev, updatedAt: serverTimestamp() });

      return { ok: true as const, rev };
    });
    if (!outcome.ok) {
      return outcome;
    }

    return { ok: true, rev: outcome.rev, serverDate: toMs((await getDoc(ref)).data()?.updatedAt) };
  }

  private contactRecord(id: string, d: DocumentData): ContactRecord {
    return {
      uuid: d.uuid ?? id,
      ownerUid: d.ownerUid,
      emailKey: d.emailKey ?? id,
      name: d.name,
      email: d.email,
      photo_url: d.photo_url ?? '',
      rev: d.rev,
      updatedAt: toMs(d.updatedAt),
      deleted: d.deleted === true,
    };
  }

  private async recordsOf<T>(q: Query, map: (id: string, data: DocumentData) => T): Promise<T[]> {
    const snap = await getDocs(q);

    return snap.docs.map((docSnap) => map(docSnap.id, docSnap.data() as DocumentData));
  }
}

/**
 * Publish our public profile (`users/{uid}` — written only by its owner) so
 * other devices' lazy people fetch can resolve us. Fire-and-forget from the
 * scheduler's login trigger.
 */
export async function publishProfile(uid: string, name: string, photoUrl: string): Promise<void> {
  await setDoc(doc(firestore(), 'users', uid), { name, photoUrl, updatedAt: serverTimestamp() }, { merge: true });
}
