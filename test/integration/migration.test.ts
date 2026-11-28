import { test, expect } from '@playwright/test';

// Real IndexedDB upgrade: seed a raw v4 "raxa" database before the app bundle
// ever opens it, then load the app and assert Dexie v5 upgraded and backfilled
// the legacy rows (docs/entities-sync.md §5).
const APP = 'http://127.0.0.1:5173/';

test.describe('Schema migration', function () {
  test('upgrades a v4 database and backfills uuid and updated_at #integration', async ({ page }) => {
    // Stub page: same origin, but no app scripts, so nothing opens the database.
    await page.route(APP, (route) => route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' }));
    await page.goto(APP);

    await page.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const open = indexedDB.open('raxa', 4);
          open.onupgradeneeded = () => {
            for (const name of ['bill', 'expense', 'user']) {
              open.result.createObjectStore(name, { keyPath: 'id', autoIncrement: true });
            }
          };
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction(['bill', 'expense', 'user'], 'readwrite');
            tx.objectStore('bill').add({ name: 'Legacy bill', date: '2025-01-01T00:00:00.000Z', ownerId: 1 });
            tx.objectStore('expense').add({
              name: 'Legacy expense',
              billId: 1,
              participantIds: [1],
              payerId: 1,
              amount: 10,
              date: '2025-01-01T00:00:00.000Z',
            });
            tx.objectStore('user').add({ name: 'Legacy user', email: 'legacy@raxa.app' });
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
            tx.onerror = () => reject(tx.error);
          };
          open.onerror = () => reject(open.error);
        }),
    );

    await page.unroute(APP);
    await page.goto(APP);

    const legacy = await page.evaluate(
      () =>
        new Promise<{ table: string; row: Record<string, unknown> | undefined; version: number }[]>((resolve) => {
          const open = indexedDB.open('raxa');
          open.onsuccess = () => {
            const db = open.result;
            const tables = ['bill', 'expense', 'user'];
            Promise.all(
              tables.map(
                (table) =>
                  new Promise<{ table: string; row: Record<string, unknown> | undefined }>((done) => {
                    const get = db.transaction(table).objectStore(table).get(1);
                    get.onsuccess = () => done({ table, row: get.result });
                  }),
              ),
            ).then((rows) => {
              const result = rows.map((r) => ({ ...r, version: db.version }));
              db.close();
              resolve(result);
            });
          };
        }),
    );

    expect(legacy).toHaveLength(3);
    for (const { table, row, version } of legacy) {
      expect(version, `${table} database`).toBeGreaterThanOrEqual(5);
      expect(row?.uuid, `${table} uuid`).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-/);
      expect(row?.updated_at, `${table} updated_at`).toBeGreaterThan(0);
    }
    // Payload survives the upgrade untouched.
    expect(legacy[0].row?.name).toBe('Legacy bill');
  });
});
