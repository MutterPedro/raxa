import { IndexedDBConnection } from './DBConnection.ts';
import { applyMigrations } from './migrations';

import {
  dexieFactory,
  userServiceFactory,
  billServiceFactory,
  syncServiceFactory,
  syncSchedulerFactory,
} from '../inversify.config';
import { FirebaseSessionManager, SessionManager } from './SessionManager.ts';
import { SYNC_ENABLED } from './env.ts';
import { watchLocalWrites } from './sync/SyncScheduler.ts';

export async function init(): Promise<void> {
  // Test-only helpers, exposed exclusively in dev builds: `test/integration/` (via
  // `page.evaluate`) and the visual suite drive them through the dev server, and the
  // static `import.meta.env.DEV` check lets production bundles drop the functions.
  // Registered first and synchronously: browser tests expect them as soon as the
  // page loads, long before the async boot below settles.
  if (import.meta.env.DEV) {
    window.createTable = createTable;
    window.doesDbExists = doesDbExists;
    window.getFirebaseSessionManager = getFirebaseSessionManager;
    window.getSyncScheduler = syncSchedulerFactory;
    window.getSyncService = syncServiceFactory;
    window.__seedVisualDemo = seedVisualDemo;
  }

  const conn = dexieFactory();

  applyMigrations(conn);

  const userService = userServiceFactory();
  // Self must exist before restore (a password login may adopt that row), and
  // restore must finish before the first render so the header and sync hint do
  // not flash the logged-out state of a session that is actually alive.
  await userService.createSelf();
  await userService.restoreSession().catch(console.error);

  // Boot trigger: the scheduler only starts after restore so its first
  // cycle sees the restored session; the cycle itself runs behind the render.
  if (SYNC_ENABLED) {
    const scheduler = syncSchedulerFactory();
    watchLocalWrites(conn, scheduler);
    scheduler.start();
  }
}

async function doesDbExists(dbName: string, version?: number): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const request = window.indexedDB.open(dbName, version);

    request.onupgradeneeded = function (info) {
      if (info?.oldVersion === 0) {
        resolve(false);
      } else {
        resolve(true);
      }
      request.transaction?.abort();
    };

    request.onerror = function () {
      reject(this.error);
    };

    request.onsuccess = function () {
      resolve(true);
      request.result.close();
    };
  });
}

function createTable<T extends object>(name: string, pageSize: number = 10): IndexedDBConnection<T> {
  const conn = dexieFactory();

  return new IndexedDBConnection<T>(conn, name, pageSize);
}

function getFirebaseSessionManager(): SessionManager {
  return new FirebaseSessionManager();
}

async function seedVisualDemo(): Promise<number[]> {
  const userService = userServiceFactory();
  const billService = billServiceFactory();

  const self = await userService.createSelf();
  const ana = await userService.createUser({ name: 'Ana', email: 'ana@example.com' });
  const beto = await userService.createUser({ name: 'Beto', email: 'beto@example.com' });

  const fixedDate = new Date('2026-01-15T12:00:00');
  const bill1 = await billService.createBill({ name: 'Show da Pizza', date: fixedDate });
  const bill2 = await billService.createBill({ name: 'Churrasco de domingo', date: fixedDate });

  await billService.addExpense(bill1.id, {
    name: 'Ingressos',
    amount: 120.5,
    payerId: self.id,
    participantIds: [self.id, ana.id],
    date: fixedDate.toISOString(),
  });
  await billService.addExpense(bill1.id, {
    name: 'Transporte',
    amount: 30,
    payerId: ana.id,
    participantIds: [self.id, ana.id, beto.id],
    date: fixedDate.toISOString(),
  });

  return [bill1.id, bill2.id];
}
