/* eslint-disable @typescript-eslint/ban-ts-comment */
import type { DBConnection, ItemPredicate, ListOptions } from '../../infra/DBConnection';

import { TABLE_FIELDS } from '../utils/decorators/database';
import { WithId } from '../../@types/utils';
import { injectable } from 'inversify';

interface BaseEntity {
  id: number;
}

/** Rows carrying sync bookkeeping: pending state, global id, version and clock. */
interface SyncedEntity extends BaseEntity {
  /** Undefined while local changes are pending; the sync worker stamps it on ack. */
  synced_at?: number;
  /** Global row id (remote document id); assigned at birth, stable across devices. */
  uuid?: string;
  /** Last remote revision this device saw (drives the CAS push). */
  rev?: number;
  /** Ms of the last write — server clock once a push acked (LWW tie-breaker). */
  updated_at?: number;
}

function isSynced(entity: BaseEntity): entity is SyncedEntity {
  return 'synced_at' in entity;
}

function randomUuid(): string {
  return globalThis.crypto.randomUUID();
}

@injectable()
export abstract class BaseRepository<T extends BaseEntity, P extends object = object> {
  constructor(protected readonly dbConnection: DBConnection<P>) {}

  toPlainObject(entity: T): P {
    const fields = Reflect.getMetadata(TABLE_FIELDS, entity.constructor);

    //@ts-expect-error
    return Array.from<string>(fields).reduce<object>((acc: object, field: string) => {
      //@ts-expect-error
      if (entity[field] instanceof Date) {
        //@ts-expect-error
        acc[field] = entity[field].toISOString();
      } else {
        //@ts-expect-error
        acc[field] = entity[field];
      }

      return acc;
    }, {});
  }

  abstract fromPlainObject(data: WithId<P>): WithId<T>;

  async create(entity: WithId<T>): Promise<WithId<T>> {
    if (isSynced(entity)) {
      // Birth stamping; values already set (rows arriving from the server) win.
      entity.uuid = entity.uuid ?? randomUuid();
      entity.updated_at = entity.updated_at ?? Date.now();
    }
    const obj = await this.dbConnection.add(this.toPlainObject(entity));

    return this.fromPlainObject(obj);
  }

  async save(entity: T): Promise<WithId<T>> {
    // A domain write puts the row back to pending sync; only the sync worker
    // ever stamps synced_at again.
    if (isSynced(entity)) {
      entity.synced_at = undefined;
      entity.updated_at = Date.now();
    }

    return this.write(entity);
  }

  /**
   * The sync worker's write path: persists the entity exactly as given — payload
   * plus bookkeeping (`synced_at`/`rev`/`updated_at`) — without dirtying it.
   */
  async applyRemote(entity: T): Promise<WithId<T>> {
    return this.write(entity);
  }

  /** Stamp the outcome of a CAS push ack without touching the row's payload. */
  async markSynced(id: number, { rev, syncedAt }: { rev: number; syncedAt: number }): Promise<void> {
    await this.dbConnection.update(id, { synced_at: syncedAt, rev, updated_at: syncedAt });
  }

  /** Rebase the CAS token after the remote row moved on, leaving the row dirty. */
  async setBaseRev(id: number, rev: number): Promise<void> {
    await this.dbConnection.update(id, { rev });
  }

  private async write(entity: T): Promise<WithId<T>> {
    if (!entity.id || entity.id <= 0) {
      //@ts-ignore
      delete entity.id;
      return this.create(entity);
    }

    await this.dbConnection.update(entity.id, this.toPlainObject(entity));
    const updated = await this.getById(entity.id);
    return updated!;
  }

  /** Unpaged scan — the sync worker must never miss rows behind a page. */
  async find(predicate: ItemPredicate<P>): Promise<WithId<T>[]> {
    const rawList = await this.dbConnection.all(predicate);
    return rawList.map((data) => this.fromPlainObject(data));
  }

  async list(page: number, options?: ListOptions): Promise<WithId<T>[]> {
    const rawList = await this.dbConnection.list(page, options);
    return rawList.map((data) => this.fromPlainObject(data));
  }

  /** Paged rows matching an arbitrary predicate, in the same order as `list`. */
  async searchPage(predicate: ItemPredicate<P>, page: number, options?: ListOptions): Promise<WithId<T>[]> {
    const rawList = await this.dbConnection.searchPage(predicate, page, options);
    return rawList.map((data) => this.fromPlainObject(data));
  }

  /** How many rows exist (optionally matching the predicate). */
  count(predicate?: ItemPredicate<P>): Promise<number> {
    return this.dbConnection.count(predicate);
  }

  async filter(filter: Partial<P>): Promise<WithId<T>[]> {
    const rawList = await this.dbConnection.filter(filter);
    return rawList.map((data) => this.fromPlainObject(data));
  }

  async getById(id: number): Promise<WithId<T> | null> {
    const data = await this.dbConnection.getById(id);
    return data ? this.fromPlainObject(data) : null;
  }

  async delete(id: number): Promise<void> {
    await this.dbConnection.delete(id);
  }

  /** Hard-delete matching rows without tombstones (account-switch wipe). */
  async clearWhere(predicate: ItemPredicate<P>): Promise<void> {
    await this.dbConnection.clearWhere(predicate);
  }
}
