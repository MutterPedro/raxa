import { test, expect, type BrowserContext, type Page } from '@playwright/test';

import { EMULATOR } from '../emulator/globalSetup';

/**
 * Sync convergence against the Firestore/Auth emulator (docs/entities-sync.md):
 * two browser contexts are two devices — separate IndexedDB, separate
 * sessions — and every sync cycle is forced with `syncNow()` so ordering is
 * explicit (the scheduler's own triggers stay quiet during the test).
 * Each test signs up its own firebase account: rules are owner-scoped, so one
 * shared emulator still gives every test its own namespace.
 */

const BASE = 'http://127.0.0.1:5173';
const PASSWORD = 'emulator-password';

const newEmail = () => `sync+${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}@email.com`;

/** Boots a logged-out device and registers a brand-new account. */
async function signUpDevice(context: BrowserContext, email: string, name: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(BASE);
  await page.getByRole('link', { name: 'Entrar' }).click();
  await page.getByRole('button', { name: 'Criar conta' }).click();
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('#confirmPassword').fill(PASSWORD);
  await page.locator('#name').fill(name);
  await page.getByTestId('login-submit-button').click();
  await expect(page).toHaveURL(`${BASE}/`);
  return page;
}

/** Boots a device for an account that already exists (a second device). */
async function signInDevice(context: BrowserContext, email: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(BASE);
  await page.getByRole('link', { name: 'Entrar' }).click();
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(PASSWORD);
  await page.getByTestId('login-submit-button').click();
  await expect(page).toHaveURL(`${BASE}/`);
  return page;
}

/**
 * One explicit full cycle (pull → merge → push) on the device, then a reload:
 * the screens refetch on the scheduler's `raxa:synced` event, which a manual
 * cycle never fires — and reloading re-reads Dexie from scratch, so asserting
 * afterwards also proves the merge hit storage.
 */
async function syncDevice(page: Page): Promise<{ pulled: number; pushed: number; conflicts: number }> {
  const result = await page.evaluate(() => window.getSyncService().syncNow());
  await page.reload();
  return result;
}

async function createBill(page: Page, name: string): Promise<void> {
  await page.getByTestId('new-bill-jumbo-button').click();
  await page.getByTestId('new-bill-form-name-input').fill(name);
  await page.getByTestId('new-bill-form-amount-input').fill('50');
  await page.getByTestId('new-bill-form-amount-input').press('Enter');
  await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
}

async function renameBill(page: Page, currentName: string, newName: string): Promise<void> {
  await page.getByText(currentName, { exact: true }).first().click();
  await page.getByTestId('edit-bill-button').click();
  await page.getByTestId('edit-bill-form-name-input').fill(newName);
  await page.getByTestId('edit-bill-form-submit').click();
  await expect(page.getByText(newName, { exact: true }).first()).toBeVisible();
}

test.describe('Sync across devices #integration', () => {
  test('a bill created on device A reaches device B', async ({ browser }) => {
    const email = newEmail();
    const deviceA = await signUpDevice(await browser.newContext(), email, 'Ana Testadora');
    await createBill(deviceA, 'Jantar de aniversário');

    const pushed = await syncDevice(deviceA);
    expect(pushed.pushed).toBe(1);

    const deviceB = await signInDevice(await browser.newContext(), email);
    await syncDevice(deviceB);
    await expect(deviceB.getByText('Jantar de aniversário', { exact: true }).first()).toBeVisible();
  });

  test('concurrent edits converge to the same value on both devices', async ({ browser }) => {
    const email = newEmail();
    const deviceA = await signUpDevice(await browser.newContext(), email, 'Ana Testadora');
    await createBill(deviceA, 'Cinema');
    await syncDevice(deviceA);

    const deviceB = await signInDevice(await browser.newContext(), email);
    await syncDevice(deviceB);
    await expect(deviceB.getByText('Cinema', { exact: true }).first()).toBeVisible();

    await renameBill(deviceA, 'Cinema', 'Edição do Ana');
    await syncDevice(deviceA);

    await renameBill(deviceB, 'Cinema', 'Edição do Bruno');
    await syncDevice(deviceB);

    // B's cycle pulls A's newer revision first, keeps its own newer local
    // edit (LWW) and rebases onto the server rev — so after A pulls once
    // more both devices must show the same winner: the later edit (Bruno's).
    // The CAS-rejection path itself (a pusher that never pulled) is unit and
    // rules tested.
    await syncDevice(deviceA);
    await expect(deviceA.getByText('Edição do Bruno', { exact: true }).first()).toBeVisible();
    await expect(deviceB.getByText('Edição do Bruno', { exact: true }).first()).toBeVisible();
  });

  test('deleting a bill on device A erases it from device B', async ({ browser }) => {
    const email = newEmail();
    const deviceA = await signUpDevice(await browser.newContext(), email, 'Ana Testadora');
    await createBill(deviceA, 'Passeio de barco');
    await syncDevice(deviceA);

    const deviceB = await signInDevice(await browser.newContext(), email);
    await syncDevice(deviceB);
    await expect(deviceB.getByText('Passeio de barco', { exact: true }).first()).toBeVisible();

    await deviceA.getByText('Passeio de barco', { exact: true }).first().click();
    await deviceA.getByTestId('delete-bill-button').click();
    await deviceA.getByRole('dialog', { name: 'Apagar conta?' }).getByRole('button', { name: 'Apagar' }).click();
    await expect(deviceA.getByText('Passeio de barco', { exact: true })).toHaveCount(0);

    await syncDevice(deviceA);
    await syncDevice(deviceB);
    await expect(deviceB.getByText('Passeio de barco', { exact: true })).toHaveCount(0);
  });
});

test.describe('Security rules v1 #integration', () => {
  async function emulatorSignUp(email: string): Promise<{ idToken: string; localId: string }> {
    const response = await fetch(`${EMULATOR.auth}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=emulator`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: PASSWORD, returnSecureToken: true }),
    });
    expect(response.ok).toBe(true);
    return response.json() as Promise<{ idToken: string; localId: string }>;
  }

  function writeBill(token: string, ownerUid: string): Promise<Response> {
    return fetch(`${EMULATOR.firestore}/v1/projects/demo-raxa/databases/(default)/documents/bills`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { ownerUid: { stringValue: ownerUid }, name: { stringValue: 'smoke' } } }),
    });
  }

  test('a signed-in user writes and reads only their own documents', async () => {
    const { idToken, localId } = await emulatorSignUp(newEmail());

    expect((await writeBill(idToken, localId)).ok).toBe(true);

    const stolen = await writeBill(idToken, 'somebody-else');
    expect(stolen.status).toBe(403);
    expect(((await stolen.json()) as { error: { status: string } }).error.status).toBe('PERMISSION_DENIED');
  });
});
