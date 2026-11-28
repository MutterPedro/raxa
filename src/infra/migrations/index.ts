import Dexie, { Transaction } from 'dexie';
import { TABLES } from '../../core/utils/decorators/database';

import '../../core/entities';

export function applyMigrations(db: Dexie) {
  const tables = Reflect.getMetadata(TABLES, globalThis) || {};
  const versions = new Set<number>();

  for (const tableVersions of Object.values<Record<number, string[]>>(tables)) {
    Object.keys(tableVersions).forEach((version) => versions.add(Number(version)));
  }

  createStores(tables, versions, db);
}

function createStores(tables: { [s: string]: Record<number, string> }, versions: Set<number>, db: Dexie) {
  let storesVersions: { [x: number]: Record<string, string> } = {};
  for (const [table, tableVersions] of Object.entries<Record<number, string>>(tables)) {
    const biggestVersion = Math.max(...Object.keys(tableVersions).map(Number));
    for (const version of versions) {
      // if the table don´t have a version, use the latest one
      const fields = tableVersions[version] || tableVersions[biggestVersion];

      storesVersions[version] = storesVersions[version] || {};
      storesVersions = {
        ...storesVersions,
        [version]: { ...storesVersions[version], [table]: fields },
      };
    }
  }

  Object.entries(storesVersions).forEach(([version, stores]) => {
    const dbVersion = db.version(Number(version));
    dbVersion.stores(stores);
    if (Number(version) === SYNC_BACKFILL_VERSION) {
      dbVersion.upgrade(backfillSyncColumns);
    }
  });
}

// Schema v5 introduces the sync columns (uuid/rev/updated_at/deleted_at). Rows
// written before the upgrade need a uuid and an updated_at so the sync worker can
// push them on its first cycle (docs/entities-sync.md §5).
const SYNC_BACKFILL_VERSION = 5;
const SYNC_BACKFILL_TABLES = ['bill', 'expense', 'user'];

function backfillSyncColumns(tx: Transaction) {
  return Promise.all(
    SYNC_BACKFILL_TABLES.map((name) =>
      tx
        .table(name)
        .toCollection()
        .modify((row: Record<string, unknown>) => {
          if (row.uuid === undefined) {
            row.uuid = globalThis.crypto.randomUUID();
          }
          if (row.updated_at === undefined) {
            row.updated_at = Date.now();
          }
        }),
    ),
  );
}
