import { inject, injectable } from 'inversify';

import { TYPES } from '../../infra/di';
import type { BillPushPayload, BillRecord, SyncTransport } from '../sync/SyncTransport';
import type { SyncMetaStore } from '../sync/SyncMetaStore';
import { BillRepository } from '../repositories/BillRepository';
import { WithId } from '../../@types/utils';
import Bill from '../entities/Bill';
import User from '../entities/User';
import { UserService } from './UserService';

/** Cursor key of the bills pull; expenses and contacts get their own in M2. */
const BILLS_CURSOR = 'bills';

export interface SyncCycleResult {
  /** Local rows created or overwritten from remote data. */
  pulled: number;
  /** Local rows the server accepted this cycle. */
  pushed: number;
  /** CAS rejections resolved locally (kept, overwritten or deleted). */
  conflicts: number;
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
    @inject(TYPES.UserService) private readonly userService: UserService,
    @inject(TYPES.SyncTransport) private readonly transport: SyncTransport,
    @inject(TYPES.SyncMetaStore) private readonly meta: SyncMetaStore,
  ) {}

  async syncNow(): Promise<SyncCycleResult> {
    const result: SyncCycleResult = { pulled: 0, pushed: 0, conflicts: 0 };
    const logged = await this.userService.getLoggedUser();
    if (!logged || !logged.firebase_uid) {
      // No account bound: logged-out browsing keeps working, nothing to replicate.
      return result;
    }

    await this.pullBills(logged, result);
    await this.pushBills(logged.firebase_uid, result);
    return result;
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
      // Deleted wins (§7): the tombstone only needs to live remotely, drop our row.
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

  private async pushBills(ownerUid: string, result: SyncCycleResult): Promise<void> {
    const dirty = await this.billRepo.find((b) => b.synced_at === undefined);

    for (const row of dirty) {
      const deleted = row.deleted_at !== undefined;
      if (deleted && row.rev === undefined) {
        // Never existed remotely, so nothing to tombstone (§8): drop it for good.
        await this.billRepo.delete(row.id);
        continue;
      }

      const outcome = await this.transport.pushBill(this.billPayload(row, ownerUid), row.rev);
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
    // We are the newer side: stay dirty, take the new base, retry next cycle (§7.4).
    await this.billRepo.setBaseRev(row.id, remote.rev);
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
  private localClock(row: Bill): number {
    return row.updated_at ?? 0;
  }
}
