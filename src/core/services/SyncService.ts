import { inject, injectable } from 'inversify';

import { TYPES } from '../../infra/di';
import type {
  BillPushPayload,
  BillRecord,
  ContactPushPayload,
  ContactRecord,
  ExpensePushPayload,
  ExpenseRecord,
  PushResult,
  SyncTransport,
} from '../sync/SyncTransport';
import type { SyncMetaStore } from '../sync/SyncMetaStore';
import type { SyncRowKind, SyncStalledRow } from '../sync/syncFailedEvent';
import { BillRepository } from '../repositories/BillRepository';
import { ExpenseRepository } from '../repositories/ExpenseRepository';
import { UserRepository } from '../repositories/UserRepository';
import { WithId } from '../../@types/utils';
import Bill from '../entities/Bill';
import Expense from '../entities/Expense';
import User from '../entities/User';
import { UserService } from './UserService';

/** Per-collection pull cursors: each pull advances only its own key. */
const CONTACTS_CURSOR = 'contacts';
const BILLS_CURSOR = 'bills';
const EXPENSES_CURSOR = 'expenses';

/** Consecutive push failures after which a row is reported as stalled (once). */
const STALLED_AFTER = 3;

export interface SyncCycleResult {
  /** Local rows created or overwritten from remote data. */
  pulled: number;
  /** Local rows the server accepted this cycle. */
  pushed: number;
  /** CAS rejections resolved locally (kept, overwritten or deleted). */
  conflicts: number;
  /** Rows whose consecutive push failures hit the stall threshold this cycle. */
  stalled: SyncStalledRow[];
  /** This cycle wiped the tables because a different account than the last one logged in. */
  wiped: boolean;
}

/**
 * The single remote ⇄ local bridge (docs/entities-sync.md): pull first so pushes
 * race against the freshest base, then push every dirty row as a CAS. Rows that
 * error mid-cycle stay dirty and simply retry on the next one.
 *
 * Note on the mixed dependencies (repository + service, by design): reads go
 * through services (`UserService`), but sync writes must bypass the domain write
 * path — `save()` dirties rows — so this worker uses the repositories' bookkeeping
 * API (`applyRemote`/`markSynced`/`setBaseRev`). That API stays off the domain
 * services on purpose: components reach services, and `markSynced` in UI code
 * would silently corrupt sync state.
 */
@injectable()
export class SyncService {
  constructor(
    @inject(TYPES.BillRepository) private readonly billRepo: BillRepository,
    @inject(TYPES.ExpenseRepository) private readonly expenseRepo: ExpenseRepository,
    @inject(TYPES.UserRepository) private readonly userRepo: UserRepository,
    @inject(TYPES.UserService) private readonly userService: UserService,
    @inject(TYPES.SyncTransport) private readonly transport: SyncTransport,
    @inject(TYPES.SyncMetaStore) private readonly meta: SyncMetaStore,
  ) {}

  /**
   * Triggers land from many places (ticker, writes, visibility); cycles
   * serialize (mutex) so two never interleave reads and bookkeeping writes.
   * A caller that arrives mid-cycle waits and then runs its own pass, which is
   * also what makes a post-write trigger during a cycle push the new row.
   */
  private cycleTail: Promise<unknown> = Promise.resolve();

  /**
   * Consecutive transport-failure counts per row (`kind:id` key), surviving
   * across cycles until a successful round trip clears them. Rows are local
   * rows, so the key never outlives them in any meaningful way.
   */
  private readonly pushStreaks = new Map<string, number>();

  syncNow(): Promise<SyncCycleResult> {
    const cycle = this.cycleTail.then(() => this.runCycle());
    // A failed cycle must not wedge the chain behind it.
    this.cycleTail = cycle.catch(() => undefined);

    return cycle;
  }

  private async runCycle(): Promise<SyncCycleResult> {
    const result: SyncCycleResult = { pulled: 0, pushed: 0, conflicts: 0, stalled: [], wiped: false };
    const logged = await this.userService.getLoggedUser();
    if (!logged || !logged.firebase_uid) {
      // No account bound: logged-out browsing keeps working, nothing to replicate.
      return result;
    }
    const ownerUid = logged.firebase_uid;

    // One local database serves one account: if a different uid just logged in,
    // wipe the previous one's rows before any pull merges or push leaks.
    result.wiped = await this.adoptAccount(ownerUid, logged.id);

    // Pull order is dependency order too: contacts before the expenses that
    // reference them, bills before the expenses nested under them.
    await this.pullContacts(logged, result);
    await this.pullBills(logged, result);
    await this.pullExpenses(logged, result);
    // Push order is dependency order: people before expenses referencing them,
    // bills before expenses nested under them.
    await this.pushContacts(ownerUid, result);
    await this.pushBills(ownerUid, result);
    await this.pushExpenses(ownerUid, result);
    return result;
  }

  /**
   * The first login adopts whatever local rows exist ("this phone's data is
   * mine, push it up"); a login under a _different_ uid means the device now
   * mirrors that account — the previous one's bills, expenses, contacts and
   * pull cursors are wiped, discarding its unsynced changes on purpose. The
   * row of the user just logged in stays: it is the new account's profile,
   * not the old account's data. Returns whether a wipe happened.
   */
  private async adoptAccount(ownerUid: string, loggedUserId: number): Promise<boolean> {
    const bound = await this.meta.getBoundUid();
    if (bound === ownerUid) {
      return false;
    }
    const switched = bound !== undefined;
    if (switched) {
      await this.billRepo.clearWhere(() => true);
      await this.expenseRepo.clearWhere(() => true);
      await this.userRepo.clearWhere((user) => user.id !== loggedUserId);
      await this.meta.set(BILLS_CURSOR, 0);
      await this.meta.set(CONTACTS_CURSOR, 0);
      await this.meta.set(EXPENSES_CURSOR, 0);
      this.pushStreaks.clear(); // keyed by rows that no longer exist
    }
    await this.meta.setBoundUid(ownerUid);

    return switched;
  }

  private async pullBills(logged: WithId<User>, result: SyncCycleResult): Promise<void> {
    const since = await this.meta.get(BILLS_CURSOR);
    const records = await this.transport.pullBills(logged.firebase_uid, since);

    let cursor = since;
    for (const record of records) {
      cursor = Math.max(cursor, record.updatedAt);
      await this.applyPulledBill(record, logged.id, result);
    }
    if (cursor > since) {
      await this.meta.set(BILLS_CURSOR, cursor);
    }
  }

  private async applyPulledBill(record: BillRecord, localOwnerId: number, result: SyncCycleResult): Promise<void> {
    const local = (await this.billRepo.find((b) => b.uuid === record.uuid))[0];

    if (record.deleted) {
      // Deleted wins: the tombstone only needs to live remotely, drop our row.
      if (local) {
        await this.billRepo.delete(local.id);
      }
      return;
    }
    if (!local) {
      await this.billRepo.applyRemote(this.billFromRecord(record, localOwnerId));
      result.pulled++;
      return;
    }
    if (this.localClock(local) < record.updatedAt) {
      // Remote is newer: LWW overwrites whatever we had, unsynced edits included.
      await this.overwriteWithRemote(local, record);
      result.pulled++;
      return;
    }
    if (local.rev !== record.rev) {
      // Local wins but our CAS token drifted; rebase so the push below succeeds.
      await this.billRepo.setBaseRev(local.id, record.rev);
    }
  }

  private async pullContacts(logged: WithId<User>, result: SyncCycleResult): Promise<void> {
    const since = await this.meta.get(CONTACTS_CURSOR);
    const records = await this.transport.pullContacts(logged.firebase_uid, since);

    let cursor = since;
    for (const record of records) {
      cursor = Math.max(cursor, record.updatedAt);
      await this.applyPulledContact(record, result);
    }
    if (cursor > since) {
      await this.meta.set(CONTACTS_CURSOR, cursor);
    }
  }

  /**
   * Contact identity is the normalized email, so a doc whose uuid we do not
   * recognize may still be *our* row written from another device: match on email
   * when there is one, on uuid otherwise. Account rows never collide here — they
   * replicate as profiles, not as contacts.
   */
  private async applyPulledContact(record: ContactRecord, result: SyncCycleResult): Promise<void> {
    const email = record.email.trim().toLowerCase();
    const local = (
      await this.userRepo.find(
        (u) => !u.firebase_uid && (email ? u.email.trim().toLowerCase() === email : u.uuid === record.uuid),
      )
    )[0];

    if (record.deleted) {
      if (local) {
        await this.userRepo.delete(local.id); // tombstones only need to live remotely
      }
      return;
    }
    if (!local) {
      await this.userRepo.applyRemote(this.contactFromRecord(record));
      result.pulled++;
      return;
    }
    if (this.localClock(local) < record.updatedAt) {
      await this.overwriteContactFromRemote(local, record);
      result.pulled++;
      return;
    }
    if (local.rev !== record.rev) {
      // Local wins but our CAS token drifted; rebase so the push below succeeds.
      await this.userRepo.setBaseRev(local.id, record.rev);
    }
  }

  /**
   * One CAS push isolated per row: a transport error leaves the row dirty,
   * counts its failure streak, and returns null so the cycle keeps going with
   * the other rows. Any completed round trip — ack or CAS conflict — clears
   * the streak: the server is reachable, the remaining disagreement is data.
   */
  private async attemptPush<T>(
    kind: SyncRowKind,
    row: { id: number },
    push: () => Promise<PushResult<T>>,
    result: SyncCycleResult,
  ): Promise<PushResult<T> | null> {
    const key = `${kind}:${row.id}`;
    let outcome: PushResult<T>;
    try {
      outcome = await push();
    } catch {
      const streak = (this.pushStreaks.get(key) ?? 0) + 1;
      this.pushStreaks.set(key, streak);
      if (streak === STALLED_AFTER) {
        result.stalled.push({ kind, id: row.id });
      }

      return null;
    }
    this.pushStreaks.delete(key);

    return outcome;
  }

  private async pushBills(ownerUid: string, result: SyncCycleResult): Promise<void> {
    const dirty = await this.billRepo.find((b) => b.synced_at === undefined);

    for (const row of dirty) {
      const deleted = row.deleted_at !== undefined;
      if (deleted && row.rev === undefined) {
        // Never existed remotely, so nothing to tombstone: drop it for good.
        await this.billRepo.delete(row.id);
        continue;
      }

      const outcome = await this.attemptPush(
        'bill',
        row,
        () => this.transport.pushBill(this.billPayload(row, ownerUid), row.rev),
        result,
      );
      if (!outcome) continue; // failed in transit: stays dirty, retries next cycle
      if (outcome.ok) {
        if (deleted) {
          await this.billRepo.delete(row.id);
        } else {
          await this.billRepo.markSynced(row.id, { rev: outcome.rev, syncedAt: outcome.serverDate });
        }
        result.pushed++;
      } else {
        result.conflicts++;
        await this.resolveBillConflict(row, outcome.remote);
      }
    }
  }

  private async resolveBillConflict(row: WithId<Bill>, remote: BillRecord): Promise<void> {
    if (remote.deleted) {
      await this.billRepo.delete(row.id);
      return;
    }
    if (this.localClock(row) < remote.updatedAt) {
      await this.overwriteWithRemote(row, remote);
      return;
    }
    // We are the newer side: stay dirty, take the new base, retry next cycle.
    await this.billRepo.setBaseRev(row.id, remote.rev);
  }

  /**
   * Contact rows (accounts excluded — those replicate through the account doc,
   * not here). Identity is the normalized email when there is one, the uuid
   * otherwise, so two devices adding "ana@x.com" converge on one doc.
   */
  private async pushContacts(ownerUid: string, result: SyncCycleResult): Promise<void> {
    const dirty = await this.userRepo.find((u) => u.synced_at === undefined && !u.firebase_uid);

    for (const row of dirty) {
      const deleted = row.deleted_at !== undefined;
      if (deleted && row.rev === undefined) {
        await this.userRepo.delete(row.id); // never existed remotely, nothing to tombstone
        continue;
      }

      const outcome = await this.attemptPush(
        'contact',
        row,
        () => this.transport.pushContact(this.contactPayload(row, ownerUid), row.rev),
        result,
      );
      if (!outcome) continue; // failed in transit: stays dirty, retries next cycle
      if (outcome.ok) {
        if (deleted) {
          await this.userRepo.delete(row.id);
        } else {
          await this.userRepo.markSynced(row.id, { rev: outcome.rev, syncedAt: outcome.serverDate });
        }
        result.pushed++;
      } else {
        result.conflicts++;
        await this.resolveContactConflict(row, outcome.remote);
      }
    }
  }

  private async resolveContactConflict(row: WithId<User>, remote: ContactRecord): Promise<void> {
    if (remote.deleted) {
      await this.userRepo.delete(row.id);
      return;
    }
    if (this.localClock(row) < remote.updatedAt) {
      await this.overwriteContactFromRemote(row, remote);
      return;
    }
    await this.userRepo.setBaseRev(row.id, remote.rev);
  }

  /** Server wins: adopt payload and bookkeeping, which also clears the dirty flag. */
  private async overwriteContactFromRemote(row: WithId<User>, record: ContactRecord): Promise<void> {
    row.name = record.name;
    row.email = record.email;
    row.photo_url = record.photo_url;
    row.uuid = record.uuid; // converge on the doc identity that survives remotely
    row.rev = record.rev;
    row.synced_at = record.updatedAt;
    row.updated_at = record.updatedAt;
    await this.userRepo.applyRemote(row);
  }

  private async pullExpenses(logged: WithId<User>, result: SyncCycleResult): Promise<void> {
    const since = await this.meta.get(EXPENSES_CURSOR);
    const records = await this.transport.pullExpenses(logged.firebase_uid, since);
    const people = await this.peopleFor(records.flatMap((record) => [record.payerUuid, ...record.participantUuids]));
    const bills = await this.billRepo.find(() => true);
    const billIds = new Map(bills.filter((bill) => !!bill.uuid).map((bill) => [bill.uuid as string, bill.id]));

    let cursor = since;
    for (const record of records) {
      cursor = Math.max(cursor, record.updatedAt);
      await this.applyPulledExpense(record, people, billIds, result);
    }
    if (cursor > since) {
      await this.meta.set(EXPENSES_CURSOR, cursor);
    }
  }

  private async applyPulledExpense(
    record: ExpenseRecord,
    people: Map<string, number>,
    billIds: Map<string, number>,
    result: SyncCycleResult,
  ): Promise<void> {
    const local = (await this.expenseRepo.find((e) => e.uuid === record.uuid))[0];

    if (record.deleted) {
      if (local) {
        await this.expenseRepo.delete(local.id); // tombstones only need to live remotely
      }
      return;
    }
    const billId = billIds.get(record.billUuid);
    if (billId === undefined) {
      // The parent bill is not here (and was pulled first, so it is not coming):
      // nowhere to hang the row, leave it absent.
      return;
    }
    if (!local) {
      await this.expenseRepo.applyRemote(this.expenseFromRecord(record, billId, people));
      result.pulled++;
      return;
    }
    if (this.localClock(local) < record.updatedAt) {
      await this.overwriteExpenseFromRemote(local, record, people);
      result.pulled++;
      return;
    }
    if (local.rev !== record.rev) {
      // Local wins but our CAS token drifted; rebase so the push below succeeds.
      await this.expenseRepo.setBaseRev(local.id, record.rev);
    }
  }

  /**
   * uuid → local id for the people an expense references, lazily fetching the
   * public profiles of account users we have never seen.
   */
  private async peopleFor(uuids: string[]): Promise<Map<string, number>> {
    const known = await this.usersByUuid(uuids);
    const missing = uuids.filter((uuid) => !known.has(uuid));
    if (!missing.length) {
      return known;
    }

    for (const profile of await this.transport.fetchUserProfiles(missing)) {
      const user = new User();
      user.uuid = profile.uuid;
      user.firebase_uid = profile.uuid; // the profile doc id *is* the firebase uid
      user.name = profile.name;
      user.photo_url = profile.photoUrl;
      const created = await this.userRepo.applyRemote(user);
      known.set(profile.uuid, created.id);
    }

    return known;
  }

  /**
   * Expenses travel with uuid references, resolved from the local ints at push
   * time. A row whose bill or people have no uuid yet (pre-v5 leftovers under
   * test, or hand-seeded fixtures) stays dirty instead of pushing a bad doc.
   */
  private async pushExpenses(ownerUid: string, result: SyncCycleResult): Promise<void> {
    const dirty = await this.expenseRepo.find((e) => e.synced_at === undefined);
    const [bills, users] = await Promise.all([this.billRepo.find(() => true), this.userRepo.find(() => true)]);
    const uuids = new Map<number, string | undefined>([
      ...bills.map((row) => [row.id, row.uuid] as [number, string | undefined]),
      // Account rows travel as their firebase uid — the profile doc id;
      // contacts travel as their uuid.
      ...users.map((row) => [row.id, row.firebase_uid || row.uuid] as [number, string | undefined]),
    ]);

    for (const row of dirty) {
      const deleted = row.deleted_at !== undefined;
      if (deleted && row.rev === undefined) {
        await this.expenseRepo.delete(row.id); // never existed remotely, nothing to tombstone
        continue;
      }

      const payload = this.expensePayload(row, uuids, ownerUid);
      if (!payload) continue; // references unresolved: retry in a later cycle

      const outcome = await this.attemptPush(
        'expense',
        row,
        () => this.transport.pushExpense(payload, row.rev),
        result,
      );
      if (!outcome) continue; // failed in transit: stays dirty, retries next cycle
      if (outcome.ok) {
        if (deleted) {
          await this.expenseRepo.delete(row.id);
        } else {
          await this.expenseRepo.markSynced(row.id, { rev: outcome.rev, syncedAt: outcome.serverDate });
        }
        result.pushed++;
      } else {
        result.conflicts++;
        await this.resolveExpenseConflict(row, outcome.remote);
      }
    }
  }

  private async resolveExpenseConflict(row: WithId<Expense>, remote: ExpenseRecord): Promise<void> {
    if (remote.deleted) {
      await this.expenseRepo.delete(row.id);
      return;
    }
    if (this.localClock(row) < remote.updatedAt) {
      const people = await this.peopleFor([remote.payerUuid, ...remote.participantUuids]);
      await this.overwriteExpenseFromRemote(row, remote, people);
      return;
    }
    await this.expenseRepo.setBaseRev(row.id, remote.rev);
  }

  /** Server wins: adopt payload and bookkeeping, remapping people to local ints. */
  private async overwriteExpenseFromRemote(
    row: WithId<Expense>,
    record: ExpenseRecord,
    people: Map<string, number>,
  ): Promise<void> {
    row.name = record.name;
    row.amount = record.amount;
    row.date = new Date(record.date);
    row.kind = record.kind ?? 'expense';
    // A person whose profile the server no longer has keeps the documented -1.
    row.payerId = people.get(record.payerUuid) ?? row.payerId;
    row.participantIds = record.participantUuids.map((uuid) => people.get(uuid) ?? -1);
    row.rev = record.rev;
    row.synced_at = record.updatedAt;
    row.updated_at = record.updatedAt;
    await this.expenseRepo.applyRemote(row);
  }

  private expensePayload(
    row: WithId<Expense>,
    uuids: Map<number, string | undefined>,
    ownerUid: string,
  ): ExpensePushPayload | undefined {
    const billUuid = row.uuid ? uuids.get(row.billId) : undefined;
    const payerUuid = uuids.get(row.payerId);
    const participantUuids = row.participantIds.map((id) => uuids.get(id));
    if (!billUuid || !payerUuid || participantUuids.some((uuid) => uuid === undefined)) return undefined;

    return {
      uuid: row.uuid as string,
      billUuid,
      ownerUid,
      name: row.name,
      amount: row.amount,
      date: row.date.toISOString(),
      payerUuid,
      participantUuids: participantUuids as string[],
      kind: row.kind,
      deleted: row.deleted_at !== undefined,
    };
  }

  private contactPayload(row: WithId<User>, ownerUid: string): ContactPushPayload {
    const email = row.email.trim().toLowerCase();
    return {
      uuid: row.uuid as string,
      ownerUid,
      emailKey: email || (row.uuid as string),
      name: row.name,
      email,
      photo_url: row.photo_url,
      deleted: row.deleted_at !== undefined,
    };
  }

  /**
   * uuid → local id for people rows. Account rows answer to their firebase uid
   * too — remotely, that uid *is* the identity; contacts answer to their uuid.
   */
  private async usersByUuid(uuids: string[]): Promise<Map<string, number>> {
    const wanted = new Set(uuids.filter(Boolean));
    const users = await this.userRepo.find(
      (u) => wanted.has(u.uuid ?? '') || (!!u.firebase_uid && wanted.has(u.firebase_uid)),
    );
    const ids = new Map<string, number>();
    for (const user of users) {
      if (user.uuid) {
        ids.set(user.uuid, user.id);
      }
      if (user.firebase_uid) {
        ids.set(user.firebase_uid, user.id);
      }
    }

    return ids;
  }

  private contactFromRecord(record: ContactRecord): User {
    const contact = new User();
    contact.uuid = record.uuid;
    contact.name = record.name;
    contact.email = record.email;
    contact.photo_url = record.photo_url;
    contact.rev = record.rev;
    contact.synced_at = record.updatedAt;
    contact.updated_at = record.updatedAt;
    return contact;
  }

  private expenseFromRecord(record: ExpenseRecord, billId: number, people: Map<string, number>): Expense {
    const expense = new Expense();
    expense.uuid = record.uuid;
    expense.billId = billId;
    expense.name = record.name;
    expense.amount = record.amount;
    expense.date = new Date(record.date);
    // A person whose profile the server no longer has gets the documented -1.
    expense.payerId = people.get(record.payerUuid) ?? -1;
    expense.participantIds = record.participantUuids.map((uuid) => people.get(uuid) ?? -1);
    expense.kind = record.kind ?? 'expense';
    expense.rev = record.rev;
    expense.synced_at = record.updatedAt;
    expense.updated_at = record.updatedAt;
    return expense;
  }

  private billFromRecord(record: BillRecord, ownerId: number): Bill {
    const bill = new Bill();
    bill.uuid = record.uuid;
    bill.name = record.name;
    bill.date = new Date(record.date);
    bill.ownerId = ownerId;
    bill.rev = record.rev;
    bill.synced_at = record.updatedAt;
    bill.updated_at = record.updatedAt;
    return bill;
  }

  /** Server wins: adopt payload and bookkeeping, which also clears the dirty flag. */
  private async overwriteWithRemote(row: WithId<Bill>, record: BillRecord): Promise<void> {
    row.name = record.name;
    row.date = new Date(record.date);
    row.rev = record.rev;
    row.synced_at = record.updatedAt;
    row.updated_at = record.updatedAt;
    await this.billRepo.applyRemote(row);
  }

  private billPayload(row: WithId<Bill>, ownerUid: string): BillPushPayload {
    return {
      uuid: row.uuid as string,
      name: row.name,
      date: row.date.toISOString(),
      ownerUid,
      deleted: row.deleted_at !== undefined,
    };
  }

  /** Rows predating the v5 backfill (or hand-seeded tests) carry no local clock. */
  private localClock(row: { updated_at?: number }): number {
    return row.updated_at ?? 0;
  }
}
