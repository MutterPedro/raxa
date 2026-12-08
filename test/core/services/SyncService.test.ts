import casual from 'casual';
import { BillProps, ExpenseProps, UserProps } from '../../../src/core/entities';
import type { WithId } from '../../../src/@types/utils';
import { BillService } from '../../../src/core/services/BillService';
import { SyncService } from '../../../src/core/services/SyncService';
import { UserService } from '../../../src/core/services/UserService';
import { BillRepositoryFake } from '../fakes/BillRepository.fake';
import { MemoryDBConnection } from '../fakes/DBConnection.fake';
import { ExpenseRepositoryFake } from '../fakes/ExpenseRepository.fake';
import { SyncMetaStoreFake } from '../fakes/SyncMetaStore.fake';
import { SyncTransportFake } from '../fakes/SyncTransport.fake';
import { UserRepositoryFake } from '../fakes/UserRepository.fake';
import { onlyRow, rowCount, rowsWhere, storedRow } from '../../helpers/stored-rows';

interface World {
  service: SyncService;
  billService: BillService;
  userService: UserService;
  transport: SyncTransportFake;
  meta: SyncMetaStoreFake;
  billConn: MemoryDBConnection<BillProps>;
  expenseConn: MemoryDBConnection<ExpenseProps>;
  userConn: MemoryDBConnection<UserProps>;
  uid: string;
  /** Assert the stored row's `synced_at` marks it as clean (pushed/pulled). */
  expectBillSynced(billId: number): void;
  expectBillNotSynced(billId: number): void;
  expectUserSynced(userId: number): void;
  expectUserNotSynced(userId: number): void;
  expectExpenseSynced(expenseId: number): void;
  expectExpenseNotSynced(expenseId: number): void;
  /** Assert the hard-deleted row is gone from the local table. */
  expectBillGone(billId: number): void;
  expectUserGone(userId: number): void;
  expectExpenseGone(expenseId: number): void;
  /** Assert (no) contact row with this email exists. */
  expectContactWithEmail(email: string): void;
  expectNoContactWithEmail(email: string): void;
  /** How many rows the local tables hold. */
  billsRemaining(): number;
  usersRemaining(): number;
  expensesRemaining(): number;
}

/** One device: real services over fresh in-memory stores, by default logged in. */
async function arrange(options: { loggedIn?: boolean } = {}): Promise<World> {
  const billConn = MemoryDBConnection.build<BillProps>();
  const userConn = MemoryDBConnection.build<UserProps>();
  const expenseConn = MemoryDBConnection.build<ExpenseProps>();
  const billRepo = BillRepositoryFake.build(billConn);
  const expenseRepo = ExpenseRepositoryFake.build(expenseConn);
  const userService = new UserService(UserRepositoryFake.build(userConn), expenseRepo);
  const transport = SyncTransportFake.build();
  const meta = SyncMetaStoreFake.build();
  const service = new SyncService(
    billRepo,
    expenseRepo,
    UserRepositoryFake.build(userConn),
    userService,
    transport,
    meta,
  );
  const billService = new BillService(billRepo, expenseRepo, userService);

  const email = casual.email;
  if (options.loggedIn !== false) {
    await userService.signUp(email, 'some-password', 'Eu');
  }

  const world: World = {
    service,
    billService,
    userService,
    transport,
    meta,
    billConn,
    expenseConn,
    userConn,
    uid: `uid-${email}`,
    expectBillSynced: (id) => expect(storedBill(world, id).synced_at).toBeDefined(),
    expectBillNotSynced: (id) => expect(storedBill(world, id).synced_at).toBeUndefined(),
    expectUserSynced: (id) => expect(storedUser(world, id).synced_at).toBeDefined(),
    expectUserNotSynced: (id) => expect(storedUser(world, id).synced_at).toBeUndefined(),
    expectExpenseSynced: (id) => expect(storedExpense(world, id).synced_at).toBeDefined(),
    expectExpenseNotSynced: (id) => expect(storedExpense(world, id).synced_at).toBeUndefined(),
    expectBillGone: (id) => expect(world.billConn.rowWhere((b) => b.id === id)).toBeUndefined(),
    expectUserGone: (id) => expect(world.userConn.rowWhere((u) => u.id === id)).toBeUndefined(),
    expectExpenseGone: (id) => expect(world.expenseConn.rowWhere((e) => e.id === id)).toBeUndefined(),
    expectContactWithEmail: (email) => expect(rowsWhere(world.userConn, (u) => u.email === email)).toHaveLength(1),
    expectNoContactWithEmail: (email) => expect(rowsWhere(world.userConn, (u) => u.email === email)).toHaveLength(0),
    billsRemaining: () => rowCount(world.billConn),
    usersRemaining: () => rowCount(world.userConn),
    expensesRemaining: () => rowCount(world.expenseConn),
  };
  return world;
}

const storedBill = (world: World, billId: number) => storedRow(world.billConn, billId);
const storedUser = (world: World, id: number) => storedRow(world.userConn, id);
const storedExpense = (world: World, id: number) => storedRow(world.expenseConn, id);
/** The row of a test whose table holds exactly one. */
const onlyBill = (world: World) => onlyRow(world.billConn);
const onlyExpense = (world: World) => onlyRow(world.expenseConn);
const storedUserWhere = (world: World, predicate: (user: WithId<UserProps>) => boolean) =>
  rowsWhere(world.userConn, predicate)[0]!;

/** create → sync: the bill now exists on the "server" and the local row is clean. */
async function arrangeSyncedBill(world: World, name = 'Jantar'): Promise<number> {
  const bill = await world.billService.createBill({ name });
  await world.service.syncNow();

  return bill.id;
}

/** Mark the stored row as a tombstone exactly like a repository save would. */
function stampTombstone(world: World, billId: number): void {
  world.billConn.deleteEntity(storedBill(world, billId));
}

describe('SyncService', () => {
  describe('cycle guards', () => {
    it('should do nothing while nobody is logged in #unit', async () => {
      const world = await arrange({ loggedIn: false });

      const result = await world.service.syncNow();

      expect(result).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 0, stalled: [], wiped: false });
      expect(world.transport.pulls).toBe(0);
      expect(world.transport.pushes).toBe(0);
      expect(await world.meta.get('bills')).toBe(0);
    });

    it('should do nothing for a logged row without a firebase account #unit', async () => {
      const world = await arrange();
      const logged = (await world.userService.getLoggedUser())!;
      world.userConn.patch(logged.id, { firebase_uid: '' });

      const result = await world.service.syncNow();

      expect(result).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 0, stalled: [], wiped: false });
      expect(world.transport.pulls).toBe(0);
    });
  });

  describe('cycle mutex', () => {
    it('should serialize overlapping cycles instead of interleaving them #unit', async () => {
      const world = await arrange();
      world.transport.seedBill({ uuid: 'b-1', ownerUid: world.uid });
      // Hold every cycle inside its bills pull and watch the concurrency there:
      // a second syncNow must queue behind the first, not run through in parallel.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const inner = world.transport.pullBills.bind(world.transport);
      let active = 0;
      let maxActive = 0;
      world.transport.pullBills = async (uid, since) => {
        maxActive = Math.max(maxActive, ++active);
        await gate;
        const records = await inner(uid, since);
        active--;
        return records;
      };

      const first = world.service.syncNow();
      const second = world.service.syncNow();
      release();
      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect(maxActive).toBe(1);
      expect(firstResult.pulled).toBe(1);
      // The queued cycle ran against the advanced cursor: nothing left to pull.
      expect(secondResult).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 0, stalled: [], wiped: false });
    });

    it('should keep running cycles after one fails #unit', async () => {
      const world = await arrange();
      world.transport.seedBill({ uuid: 'b-1', ownerUid: world.uid });
      const pullContacts = world.transport.pullContacts.bind(world.transport);
      world.transport.pullContacts = () => Promise.reject(new Error('network blip'));

      await expect(world.service.syncNow()).rejects.toThrow('network blip');

      world.transport.pullContacts = pullContacts;
      const result = await world.service.syncNow();

      expect(result.pulled).toBe(1);
    });
  });

  describe('pull', () => {
    it('should create local rows for bills arriving from the server #unit', async () => {
      const world = await arrange();
      const record = world.transport.seedBill({
        uuid: 'remote-1',
        ownerUid: world.uid,
        name: 'Do outro celular',
        date: '2026-05-01T12:00:00.000Z',
        rev: 4,
      });

      const result = await world.service.syncNow();

      expect(result.pulled).toBe(1);
      expect(onlyBill(world)).toMatchObject({
        uuid: 'remote-1',
        name: 'Do outro celular',
        date: '2026-05-01T12:00:00.000Z',
        ownerId: (await world.userService.getLoggedUser())!.id,
        rev: 4,
        synced_at: record.updatedAt,
        updated_at: record.updatedAt,
      });
      // Cursor advanced: the same bill is not pulled twice.
      expect(await world.service.syncNow()).toStrictEqual({
        pulled: 0,
        pushed: 0,
        conflicts: 0,
        stalled: [],
        wiped: false,
      });
    });

    it('should overwrite a synced local row when the remote one moved on #unit', async () => {
      const world = await arrange();
      await arrangeSyncedBill(world, 'Jantar');
      world.transport.remoteWrite(world.transport.docs[0], {
        name: 'Renomeado de longe',
        rev: 2,
        updatedAt: world.transport.serverClock + 1_000,
      });

      const result = await world.service.syncNow();

      expect(result).toStrictEqual({ pulled: 1, pushed: 0, conflicts: 0, stalled: [], wiped: false });
      expect(onlyBill(world)).toMatchObject({
        name: 'Renomeado de longe',
        rev: 2,
        synced_at: expect.any(Number),
      });
    });

    it('should keep a newer dirty row and push it after rebasing #unit', async () => {
      const world = await arrange();
      const billId = await arrangeSyncedBill(world, 'Jantar');
      await world.billService.updateBill(billId, { name: 'Meu nome' });
      // Remote moved on long ago (older than our local edit) and our token drifted.
      world.transport.remoteWrite(world.transport.docs[0], { rev: 2, updatedAt: 12_345, name: 'Tentativa antiga' });

      const result = await world.service.syncNow();

      // Local wins LWW, the pull rebases the CAS token and the push right after wins.
      expect(result).toStrictEqual({ pulled: 0, pushed: 1, conflicts: 0, stalled: [], wiped: false });
      expect(storedBill(world, billId)).toMatchObject({ name: 'Meu nome', rev: 3 });
      world.expectBillSynced(billId);
      expect(world.transport.docs[0].name).toBe('Meu nome');
    });

    it('should let the remote win over an older dirty row #unit', async () => {
      const world = await arrange();
      const billId = await arrangeSyncedBill(world, 'Jantar');
      await world.billService.updateBill(billId, { name: 'Edição local' });
      world.transport.remoteWrite(world.transport.docs[0], {
        name: 'Edição remota',
        rev: 2,
        updatedAt: Date.now() + 60_000,
      });

      const result = await world.service.syncNow();

      // LWW: the unsynced local edit loses to the newer remote row.
      expect(result).toStrictEqual({ pulled: 1, pushed: 0, conflicts: 0, stalled: [], wiped: false });
      expect(storedBill(world, billId)).toMatchObject({ name: 'Edição remota', rev: 2 });
      world.expectBillSynced(billId);
    });

    it('should delete the local row of a pulled tombstone #unit', async () => {
      const world = await arrange();
      const billId = await arrangeSyncedBill(world);
      world.transport.remoteWrite(world.transport.docs[0], { deleted: true });

      await world.service.syncNow();

      world.expectBillGone(billId);
    });

    it('should ignore tombstones for rows it never had #unit', async () => {
      const world = await arrange();
      world.transport.seedBill({ uuid: 'ghost', ownerUid: world.uid, deleted: true, updatedAt: 123 });

      const result = await world.service.syncNow();

      expect(result.pulled).toBe(0);
      expect(world.billsRemaining()).toBe(0);
    });

    it('should treat a pre-backfill row without a clock as the older side #unit', async () => {
      const world = await arrange();
      const billId = await arrangeSyncedBill(world);
      world.billConn.patch(billId, { updated_at: undefined });
      world.transport.remoteWrite(world.transport.docs[0], {
        name: 'Remoto vence o legado',
        rev: 2,
        updatedAt: world.transport.serverClock + 1_000,
      });

      await world.service.syncNow();

      expect(storedBill(world, billId).name).toBe('Remoto vence o legado');
    });
  });

  describe('push', () => {
    it('should push a local bill and stamp the ack clock on the row #unit', async () => {
      const world = await arrange();
      await world.billService.createBill({ name: 'Jantar' });

      const result = await world.service.syncNow();

      expect(result.pushed).toBe(1);
      const doc = world.transport.docs[0];
      expect(doc).toMatchObject({ name: 'Jantar', ownerUid: world.uid, deleted: false, rev: 1 });
      expect(doc.uuid).toBe(onlyBill(world).uuid);
      // Rewrite-after-ack: synced_at and updated_at both become the server clock.
      expect(onlyBill(world)).toMatchObject({ rev: 1, synced_at: doc.updatedAt, updated_at: doc.updatedAt });
    });

    it('should drop a never-pushed deleted bill without touching the server #unit', async () => {
      const world = await arrange();
      await world.billService.createBill({ name: 'Efêmera' });
      stampTombstone(world, onlyBill(world).id);

      const result = await world.service.syncNow();

      expect(result).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 0, stalled: [], wiped: false });
      expect(world.transport.pushes).toBe(0);
      expect(world.transport.docs).toHaveLength(0);
      expect(world.billsRemaining()).toBe(0);
    });

    it('should push a tombstone for a deleted synced bill and forget it #unit', async () => {
      const world = await arrange();
      const billId = await arrangeSyncedBill(world);
      stampTombstone(world, billId);

      const result = await world.service.syncNow();

      expect(result.pushed).toBe(1);
      expect(world.transport.docs[0].deleted).toBe(true);
      expect(world.billsRemaining()).toBe(0);
    });
    it('should report a bill as stalled only on its third consecutive push failure #unit', async () => {
      const world = await arrange();
      const bill = await world.billService.createBill({ name: 'Jantar' });

      world.transport.failNextPushes(1);
      let result = await world.service.syncNow();
      expect(result.stalled).toHaveLength(0);
      world.expectBillNotSynced(bill.id);

      world.transport.failNextPushes(1);
      result = await world.service.syncNow();
      expect(result.stalled).toHaveLength(0);

      world.transport.failNextPushes(1);
      result = await world.service.syncNow();
      expect(result.stalled).toEqual([{ kind: 'bill', id: bill.id }]);

      // Once per streak: a fourth failure does not repeat the announcement.
      world.transport.failNextPushes(1);
      result = await world.service.syncNow();
      expect(result.stalled).toHaveLength(0);
    });

    it('should count the stall streak from zero after a successful push #unit', async () => {
      const world = await arrange();
      const bill = await world.billService.createBill({ name: 'Jantar' });

      world.transport.failNextPushes(2);
      await world.service.syncNow();
      await world.service.syncNow();
      let result = await world.service.syncNow(); // third try lands: streak cleared with the ack
      expect(result.pushed).toBe(1);

      await world.billService.updateBill(bill.id, { name: 'Renomeado' }); // dirty again
      world.transport.failNextPushes(2);
      await world.service.syncNow();
      result = await world.service.syncNow();
      expect(result.stalled).toHaveLength(0);
      world.transport.failNextPushes(1);
      result = await world.service.syncNow();
      expect(result.stalled).toEqual([{ kind: 'bill', id: bill.id }]);
    });

    it('should keep pushing the remaining rows when one errors in transit #unit', async () => {
      const world = await arrange();
      const doomed = await world.billService.createBill({ name: 'Falha' });
      const survivor = await world.billService.createBill({ name: 'Segue' });

      world.transport.failNextPushes(1);
      const result = await world.service.syncNow();

      expect(result.pushed).toBe(1);
      world.expectBillNotSynced(doomed.id);
      world.expectBillSynced(survivor.id);
    });
  });

  describe('push conflicts', () => {
    // A rejected CAS only surfaces when pull cannot pre-rebase the token, so these
    // tests move the remote doc behind the cursor before syncing.
    async function arrangeConflict(
      world: World,
      remoteWrite: { name?: string; deleted?: boolean; updatedAt?: number },
    ): Promise<number> {
      const billId = await arrangeSyncedBill(world, 'Local');
      await world.billService.updateBill(billId, { name: 'Edição local' });
      const updatedAt = remoteWrite.updatedAt ?? (remoteWrite.deleted ? 12_345 : Date.now() + 60_000);
      world.transport.remoteWrite(world.transport.docs[0], { rev: 2, updatedAt, ...remoteWrite });
      await world.meta.set('bills', updatedAt + 1);

      return billId;
    }

    it('should accept a remote delete over a dirty local row #unit', async () => {
      const world = await arrange();
      await arrangeConflict(world, { deleted: true });

      const result = await world.service.syncNow();

      // Deleted wins: no argument, the row is gone.
      expect(result.conflicts).toBe(1);
      expect(world.billsRemaining()).toBe(0);
    });

    it('should accept a newer remote payload on a rejected CAS #unit', async () => {
      const world = await arrange();
      const billId = await arrangeConflict(world, { name: 'Outro ganhou' });

      const result = await world.service.syncNow();

      expect(result).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 1, stalled: [], wiped: false });
      expect(storedBill(world, billId)).toMatchObject({ name: 'Outro ganhou', rev: 2 });
      world.expectBillSynced(billId);
    });

    it('should keep a newer local row dirty, rebase and win next cycle #unit', async () => {
      const world = await arrange();
      const billId = await arrangeConflict(world, { name: 'Escrita antiga do remoto', updatedAt: 12_345 });

      const first = await world.service.syncNow();

      expect(first).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 1, stalled: [], wiped: false });
      // Stayed dirty, holding the fresh base revision.
      expect(storedBill(world, billId)).toMatchObject({ name: 'Edição local', rev: 2 });
      world.expectBillNotSynced(billId);

      const second = await world.service.syncNow();

      expect(second.pushed).toBe(1);
      world.expectBillSynced(billId);
      expect(world.transport.docs[0]).toMatchObject({ name: 'Edição local', rev: 3 });
    });
  });

  describe('contacts push', () => {
    /** A contact row (no firebase account) with a messy-cased, padded email. */
    async function arrangeContact(world: World, name = 'Ana'): Promise<number> {
      const user = await world.userService.createUser({ name, email: ' Ana@Example.COM ' });
      return user.id;
    }

    it('should push contact rows keyed by the normalized email #unit', async () => {
      const world = await arrange();
      const contactId = await arrangeContact(world);

      const result = await world.service.syncNow();

      expect(result.pushed).toBe(1);
      expect(world.transport.contactDocs[0]).toMatchObject({
        uuid: storedUser(world, contactId).uuid,
        ownerUid: world.uid,
        emailKey: 'ana@example.com',
        name: 'Ana',
        deleted: false,
        rev: 1,
      });
      expect(storedUser(world, contactId)).toMatchObject({ rev: 1 });
      world.expectUserSynced(contactId);
    });

    it('should key an email-less contact by its uuid #unit', async () => {
      const world = await arrange();
      const contactId = (await world.userService.createUser({ name: 'Sem Email', email: '' })).id;

      await world.service.syncNow();

      expect(world.transport.contactDocs[0].emailKey).toBe(storedUser(world, contactId).uuid);
    });

    it('should drop a never-pushed deleted contact without touching the server #unit', async () => {
      const world = await arrange();
      const contactId = await arrangeContact(world);
      world.userConn.deleteEntity(storedUser(world, contactId));

      const result = await world.service.syncNow();

      expect(result).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 0, stalled: [], wiped: false });
      expect(world.transport.contactDocs).toHaveLength(0);
      world.expectUserGone(contactId);
    });

    it('should push a tombstone for a deleted synced contact and forget it #unit', async () => {
      const world = await arrange();
      const contactId = await arrangeContact(world);
      await world.service.syncNow();
      world.userConn.deleteEntity(storedUser(world, contactId));

      const result = await world.service.syncNow();

      expect(result.pushed).toBe(1);
      expect(world.transport.contactDocs[0].deleted).toBe(true);
      world.expectUserGone(contactId);
    });

    // CAS rejection with no pull-side rebase: bump the stored doc past the row.
    async function arrangeContactConflict(
      world: World,
      contactId: number,
      remoteWrite: { name?: string; deleted?: boolean; updatedAt?: number; photo_url?: string },
    ): Promise<void> {
      await world.service.syncNow(); // contact reaches the server at rev 1
      world.userConn.patch(contactId, { name: 'Edição local', synced_at: undefined, updated_at: Date.now() });
      world.transport.remoteWrite(world.transport.contactDocs[0], {
        rev: 2,
        updatedAt: remoteWrite.updatedAt ?? (remoteWrite.deleted ? 12_345 : Date.now() + 60_000),
        ...remoteWrite,
      });
      // Hide the remote write behind the contacts cursor: this must reach the push
      // as a CAS rejection instead of being pre-resolved by the pull.
      await world.meta.set('contacts', world.transport.contactDocs[0].updatedAt + 1);
    }

    it('should accept a remote contact delete over a dirty local row #unit', async () => {
      const world = await arrange();
      const contactId = await arrangeContact(world);
      await arrangeContactConflict(world, contactId, { deleted: true });

      const result = await world.service.syncNow();

      expect(result.conflicts).toBe(1);
      world.expectUserGone(contactId);
    });

    it('should accept a newer remote contact payload on a rejected CAS #unit', async () => {
      const world = await arrange();
      const contactId = await arrangeContact(world);
      await arrangeContactConflict(world, contactId, { name: 'Outro ganhou', photo_url: 'https://x/y.png' });

      const result = await world.service.syncNow();

      expect(result.conflicts).toBe(1);
      expect(storedUser(world, contactId)).toMatchObject({
        name: 'Outro ganhou',
        photo_url: 'https://x/y.png',
        rev: 2,
      });
      world.expectUserSynced(contactId);
    });

    it('should keep a newer local contact dirty, rebase and win next cycle #unit', async () => {
      const world = await arrange();
      const contactId = await arrangeContact(world);
      await arrangeContactConflict(world, contactId, { name: 'Escrita antiga', updatedAt: 12_345 });

      const first = await world.service.syncNow();
      expect(first).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 1, stalled: [], wiped: false });
      expect(storedUser(world, contactId)).toMatchObject({ name: 'Edição local', rev: 2 });
      world.expectUserNotSynced(contactId);

      const second = await world.service.syncNow();
      expect(second.pushed).toBe(1);
      expect(world.transport.contactDocs[0]).toMatchObject({ name: 'Edição local', rev: 3 });
    });

    it('should keep a contact dirty when its push errors in transit #unit', async () => {
      const world = await arrange();
      const contactId = await arrangeContact(world, 'Ana');

      world.transport.failNextPushes(1);
      const result = await world.service.syncNow();

      expect(result).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 0, stalled: [], wiped: false });
      world.expectUserNotSynced(contactId);
      expect(world.transport.contactDocs).toHaveLength(0);
    });
  });

  describe('contacts pull', () => {
    /** A contact of ours, synced to the server (rev 1, server-clock rows). */
    async function arrangeSyncedContact(world: World): Promise<number> {
      const contact = await world.userService.createUser({ name: 'Ana', email: 'ana@x.com' });
      await world.service.syncNow();

      return contact.id;
    }

    it('should create contact rows for docs arriving from the server #unit', async () => {
      const world = await arrange();
      world.transport.seedContact({
        uuid: 'c-1',
        ownerUid: world.uid,
        name: 'Ana',
        email: 'ana@x.com',
        emailKey: 'ana@x.com',
      });

      const result = await world.service.syncNow();

      expect(result.pulled).toBe(1);
      const row = storedUserWhere(world, (u) => u.uuid === 'c-1');
      expect(row).toMatchObject({ name: 'Ana', email: 'ana@x.com', rev: 1 });
      expect(row.synced_at).toBeDefined();
      expect(await world.meta.get('contacts')).toBeGreaterThan(0);
    });

    it('should converge on the remote row when the same email arrived from another device #unit', async () => {
      const world = await arrange();
      await arrangeSyncedContact(world);
      // The surviving doc carries a different uuid than our row: email is identity.
      world.transport.remoteWrite(world.transport.contactDocs[0], { uuid: 'doc-original', name: 'Do celular' });

      await world.service.syncNow();

      const contacts = world.userConn.rowsWhere((u) => !u.firebase_uid);
      expect(contacts).toHaveLength(1);
      expect(contacts[0]).toMatchObject({ name: 'Do celular', uuid: 'doc-original' });
    });

    it('should hard-delete the local row of a pulled contact tombstone #unit', async () => {
      const world = await arrange();
      const contactId = await arrangeSyncedContact(world);
      world.transport.remoteWrite(world.transport.contactDocs[0], { deleted: true });

      await world.service.syncNow();

      world.expectUserGone(contactId);
    });

    it('should pass a contact tombstone for a row this device never had quietly #unit', async () => {
      const world = await arrange();
      world.transport.seedContact({ uuid: 'gone-1', ownerUid: world.uid, deleted: true });

      const result = await world.service.syncNow();

      expect(result.pulled).toBe(0);
      expect(world.userConn.rowsWhere((u) => u.uuid === 'gone-1')).toHaveLength(0);
    });

    it('should keep a newer local edit and let it win the same-cycle push, pre-rebased by the pull #unit', async () => {
      const world = await arrange();
      const contactId = await arrangeSyncedContact(world);
      world.userConn.patch(contactId, { name: 'Edição local', synced_at: undefined, updated_at: Date.now() });
      world.transport.remoteWrite(world.transport.contactDocs[0], { name: 'Do celular' });

      const result = await world.service.syncNow();

      // Pull-first: no CAS rejection, the rebased push succeeds immediately.
      expect(result.conflicts).toBe(0);
      expect(storedUserWhere(world, (u) => u.id === contactId)).toMatchObject({
        name: 'Edição local',
        rev: 3,
        synced_at: expect.any(Number),
      });
      expect(world.transport.contactDocs[0].name).toBe('Edição local');
    });
  });

  describe('expenses pull', () => {
    it('should materialize bills, contacts and expenses with people mapped to local ints #unit', async () => {
      const world = await arrange();
      world.transport.seedBill({ uuid: 'b-1', ownerUid: world.uid });
      world.transport.seedContact({
        uuid: 'c-1',
        ownerUid: world.uid,
        name: 'Ana',
        email: 'ana@x.com',
        emailKey: 'ana@x.com',
      });
      world.transport.seedExpense({ uuid: 'e-1', billUuid: 'b-1', payerUuid: 'c-1', participantUuids: ['c-1'] });

      const result = await world.service.syncNow();

      expect(result).toStrictEqual({ pulled: 3, pushed: 0, conflicts: 0, stalled: [], wiped: false });
      const bill = onlyBill(world);
      const contact = storedUserWhere(world, (u) => u.uuid === 'c-1');
      expect(onlyExpense(world)).toMatchObject({
        uuid: 'e-1',
        billId: bill.id,
        payerId: contact.id,
        participantIds: [contact.id],
      });
    });

    it('should lazily fetch the profile of an unknown account user before materializing #unit', async () => {
      const world = await arrange();
      world.transport.seedBill({ uuid: 'b-1', ownerUid: world.uid });
      world.transport.seedProfile('friend-uid', 'Ana Conta');
      world.transport.seedExpense({
        uuid: 'e-1',
        billUuid: 'b-1',
        payerUuid: 'friend-uid',
        participantUuids: ['friend-uid'],
      });

      await world.service.syncNow();

      const friend = storedUserWhere(world, (u) => u.firebase_uid === 'friend-uid');
      expect(friend.name).toBe('Ana Conta');
      expect(onlyExpense(world).payerId).toBe(friend.id);
      expect(world.transport.profileFetches).toBe(1);
    });

    it('should hard-delete the local row of a pulled expense tombstone #unit', async () => {
      const world = await arrange();
      const billId = await arrangeSyncedBill(world);
      const selfId = (await world.userService.getLoggedUser())!.id;
      const expense = await world.billService.addExpense(billId, {
        name: 'Pizza',
        amount: 50,
        date: '2026-01-01T00:00:00.000Z',
        participantIds: [selfId],
        payerId: selfId,
      });
      await world.service.syncNow();

      world.transport.remoteWrite(world.transport.expenseDocs[0], { deleted: true });
      await world.service.syncNow();

      world.expectExpenseGone(expense.id);
      expect(world.transport.expenseDocs[0].deleted).toBe(true);
    });

    it('should materialize people that even the profile fetch cannot resolve as -1 #unit', async () => {
      const world = await arrange();
      world.transport.seedBill({ uuid: 'b-1', ownerUid: world.uid });
      world.transport.seedExpense({ uuid: 'e-1', billUuid: 'b-1', payerUuid: 'ghost', participantUuids: ['ghost'] });

      await world.service.syncNow();

      expect(onlyExpense(world)).toMatchObject({ payerId: -1, participantIds: [-1] });
    });

    it('should resolve account references through the firebase uid when a legacy row has no uuid #unit', async () => {
      const world = await arrange();
      const selfId = (await world.userService.getLoggedUser())!.id;
      world.userConn.patch(selfId, { uuid: undefined }); // pre-v5 shape: identity only via uid
      world.transport.seedBill({ uuid: 'b-1', ownerUid: world.uid });
      world.transport.seedExpense({
        uuid: 'e-1',
        billUuid: 'b-1',
        payerUuid: world.uid,
        participantUuids: [world.uid],
      });

      await world.service.syncNow();

      expect(onlyExpense(world)).toMatchObject({ payerId: selfId, participantIds: [selfId] });
    });

    it('should pass an expense tombstone for a row this device never had quietly #unit', async () => {
      const world = await arrange();
      world.transport.seedBill({ uuid: 'b-1', ownerUid: world.uid });
      world.transport.seedExpense({ uuid: 'gone-1', billUuid: 'b-1', deleted: true });

      await world.service.syncNow();

      expect(world.expensesRemaining()).toBe(0);
    });

    it('should overwrite a synced expense with the newer remote one, remapping people without a CAS race #unit', async () => {
      const world = await arrange();
      const billId = await arrangeSyncedBill(world);
      const contact = await world.userService.createUser({ name: 'Ana', email: 'ana@x.com' });
      const selfId = (await world.userService.getLoggedUser())!.id;
      const expense = await world.billService.addExpense(billId, {
        name: 'Local',
        amount: 100,
        date: '2026-01-01T00:00:00.000Z',
        participantIds: [selfId],
        payerId: selfId,
      });
      await world.service.syncNow();

      const contactUuid = storedUserWhere(world, (u) => u.id === contact.id).uuid;
      world.transport.remoteWrite(world.transport.expenseDocs[0], {
        payerUuid: contactUuid,
        participantUuids: [contactUuid],
        amount: 777,
        kind: 'payment',
      });
      await world.service.syncNow();

      expect(storedExpense(world, expense.id)).toMatchObject({
        name: 'Local',
        amount: 777,
        kind: 'payment',
        payerId: contact.id,
        participantIds: [contact.id],
      });
    });
    it('should leave a pulled expense absent when its parent bill is gone remotely #unit', async () => {
      const world = await arrange();
      world.transport.seedBill({ uuid: 'b-1', ownerUid: world.uid, deleted: true });
      world.transport.seedExpense({ uuid: 'e-1', billUuid: 'b-1', payerUuid: 'c-1', participantUuids: ['c-1'] });

      await world.service.syncNow();

      // The bill pull leaves no local row (tombstone), so the expense has nowhere to go.
      expect(world.expensesRemaining()).toBe(0);
    });

    it('should keep a newer local expense and rebase its token during the pull #unit', async () => {
      const world = await arrange();
      const billId = await arrangeSyncedBill(world);
      const selfId = (await world.userService.getLoggedUser())!.id;
      const expense = await world.billService.addExpense(billId, {
        name: 'Local',
        amount: 100,
        date: '2026-01-01T00:00:00.000Z',
        participantIds: [selfId],
        payerId: selfId,
      });
      await world.service.syncNow();
      world.expenseConn.patch(expense.id, { synced_at: undefined, updated_at: Date.now() });
      // Another device already wrote this doc (rev 2) — but its server clock (~1e6)
      // is older than any local edit, so we win and merely rebase the token.
      world.transport.remoteWrite(world.transport.expenseDocs[0], { name: 'Escrita antiga' });

      const result = await world.service.syncNow();

      expect(result.conflicts).toBe(0);
      expect(storedExpense(world, expense.id)).toMatchObject({ name: 'Local', synced_at: expect.any(Number) });
    });
  });

  describe('cursors', () => {
    it('should advance each collection cursor only when that pull saw writes #unit', async () => {
      const world = await arrange();
      world.transport.seedBill({ uuid: 'b-1', ownerUid: world.uid });

      await world.service.syncNow();

      expect(await world.meta.get('bills')).toBeGreaterThan(0);
      expect(await world.meta.get('contacts')).toBe(0);
      expect(await world.meta.get('expenses')).toBe(0);

      await world.service.syncNow();

      expect(world.billsRemaining()).toBe(1); // cursor held: nothing re-applied
    });
  });

  describe('expenses push', () => {
    /** Synced bill + pushed contact, so expenses have every reference they need. */
    async function arrangePeople(world: World): Promise<{ billId: number; contactId: number; selfId: number }> {
      const billId = await arrangeSyncedBill(world);
      const contactId = (await world.userService.createUser({ name: 'Ana', email: 'ana@x.com' })).id;
      await world.service.syncNow();
      const selfId = (await world.userService.getLoggedUser())!.id;
      return { billId, contactId, selfId };
    }

    it('should push an expense translating people — contacts by uuid, accounts by uid #unit', async () => {
      const world = await arrange();
      const { billId, contactId, selfId } = await arrangePeople(world);
      const expense = await world.billService.addExpense(billId, {
        name: 'Pizza',
        amount: 5000,
        date: '2026-01-01T00:00:00.000Z',
        participantIds: [contactId, selfId],
        payerId: selfId,
      });

      const result = await world.service.syncNow();

      expect(result.pushed).toBe(1);
      const uuids = new Map(world.userConn.items.map((u) => [u.id, u.uuid]));
      expect(world.transport.expenseDocs[0]).toMatchObject({
        uuid: expense.uuid,
        billUuid: world.transport.docs[0].uuid,
        name: 'Pizza',
        amount: 5000,
        date: '2026-01-01T00:00:00.000Z',
        payerUuid: world.uid,
        participantUuids: [uuids.get(contactId), world.uid],
        deleted: false,
        rev: 1,
      });
      expect(storedExpense(world, expense.id)).toMatchObject({ rev: 1 });
      world.expectExpenseSynced(expense.id);
    });

    it('should leave expenses with unresolved uuid references dirty and push them once resolved #unit', async () => {
      const world = await arrange();
      const { billId, selfId } = await arrangePeople(world);
      const extraA = await world.userService.createUser({ name: 'A', email: '' });
      const extraB = await world.userService.createUser({ name: 'B', email: '' });
      await world.service.syncNow(); // extras become clean contacts; then their uuids vanish
      world.userConn.patch(extraA.id, { uuid: undefined });
      world.userConn.patch(extraB.id, { uuid: undefined });

      const mk = () =>
        world.billService.addExpense(billId, {
          name: 'x',
          amount: 100,
          date: '2026-01-01T00:00:00.000Z',
          participantIds: [selfId],
          payerId: selfId,
        });
      const [noUuid, payerGone, participantGone] = [await mk(), await mk(), await mk()];
      world.expenseConn.patch(noUuid.id, { uuid: undefined });
      world.expenseConn.patch(payerGone.id, { payerId: extraA.id });
      world.expenseConn.patch(participantGone.id, { participantIds: [extraB.id] });

      const first = await world.service.syncNow();
      expect(first.pushed).toBe(0);
      expect(world.transport.expenseDocs).toHaveLength(0);

      world.userConn.patch(extraA.id, { uuid: 'uuid-a' });
      world.userConn.patch(extraB.id, { uuid: 'uuid-b' });
      world.expenseConn.patch(noUuid.id, { uuid: 'uuid-novo' });

      const second = await world.service.syncNow();
      expect(second.pushed).toBe(3);
      expect(world.transport.expenseDocs).toHaveLength(3);
    });

    it('should push a tombstone for a deleted synced expense and forget it #unit', async () => {
      const world = await arrange();
      const { billId, selfId } = await arrangePeople(world);
      const expense = await world.billService.addExpense(billId, {
        name: 'Errada',
        amount: 100,
        date: '2026-01-01T00:00:00.000Z',
        participantIds: [selfId],
        payerId: selfId,
      });
      await world.service.syncNow();

      await world.billService.deleteExpense(expense.id); // synced: becomes a tombstone
      const result = await world.service.syncNow();

      expect(result.pushed).toBe(1);
      expect(world.transport.expenseDocs[0].deleted).toBe(true);
      expect(world.expensesRemaining()).toBe(0);
    });

    it('should overwrite a dirty local expense with the newer remote one, mapping people #unit', async () => {
      const world = await arrange();
      const { billId, contactId } = await arrangePeople(world);
      const expense = await world.billService.addExpense(billId, {
        name: 'Local',
        amount: 100,
        date: '2026-01-01T00:00:00.000Z',
        participantIds: [contactId],
        payerId: contactId,
      });
      const contactUuid = storedUserWhere(world, (u) => u.id === contactId).uuid;
      const newer = Date.now() + 60_000;
      world.transport.seedExpense({
        uuid: expense.uuid!,
        billUuid: world.transport.docs[0].uuid,
        name: 'Remoto',
        payerUuid: contactUuid,
        participantUuids: [contactUuid],
        kind: 'payment',
        rev: 5,
        updatedAt: newer,
      });
      await world.meta.set('expenses', newer + 1);

      const result = await world.service.syncNow();

      expect(result.conflicts).toBe(1);
      expect(storedExpense(world, expense.id)).toMatchObject({
        name: 'Remoto',
        kind: 'payment',
        payerId: contactId,
        participantIds: [contactId],
        rev: 5,
      });
      world.expectExpenseSynced(expense.id);
    });

    it('should keep the local payer and drop unknown people when the remote uuids are unknown #unit', async () => {
      const world = await arrange();
      const { billId, contactId, selfId } = await arrangePeople(world);
      const expense = await world.billService.addExpense(billId, {
        name: 'Local',
        amount: 100,
        date: '2026-01-01T00:00:00.000Z',
        participantIds: [contactId],
        payerId: selfId,
      });
      world.transport.seedExpense({
        uuid: expense.uuid!,
        billUuid: world.transport.docs[0].uuid,
        payerUuid: 'uuid-desconhecido',
        participantUuids: ['uuid-desconhecido'],
        rev: 5,
        updatedAt: Date.now() + 60_000,
      });

      await world.service.syncNow();

      expect(storedExpense(world, expense.id)).toMatchObject({
        payerId: selfId, // kept: the remote payer is not one of ours (yet)
        participantIds: [-1],
        kind: 'expense', // absent remote kind defaults
      });
    });

    it('should drop a never-pushed deleted expense without touching the server #unit', async () => {
      const world = await arrange();
      const { billId, selfId } = await arrangePeople(world);
      const expense = await world.billService.addExpense(billId, {
        name: 'Efêmera',
        amount: 100,
        date: '2026-01-01T00:00:00.000Z',
        participantIds: [selfId],
        payerId: selfId,
      });
      // tombstoned before any push reached it
      world.expenseConn.deleteEntity(storedExpense(world, expense.id));

      const result = await world.service.syncNow();

      expect(result).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 0, stalled: [], wiped: false });
      expect(world.transport.expenseDocs).toHaveLength(0);
      world.expectExpenseGone(expense.id);
    });

    // CAS rejection without a pull-side rebase: the stored doc is bumped past the
    // row and hidden behind the expenses cursor.
    async function arrangeExpenseConflict(
      world: World,
      expenseUuid: string,
      remoteWrite: { deleted?: boolean; updatedAt: number },
    ): Promise<void> {
      world.transport.seedExpense({
        uuid: expenseUuid,
        billUuid: world.transport.docs[0].uuid,
        rev: 5,
        ...remoteWrite,
      });
      await world.meta.set('expenses', remoteWrite.updatedAt + 1);
    }

    it('should accept a remote expense delete over a dirty local row #unit', async () => {
      const world = await arrange();
      const { billId, selfId } = await arrangePeople(world);
      const expense = await world.billService.addExpense(billId, {
        name: 'Local',
        amount: 100,
        date: '2026-01-01T00:00:00.000Z',
        participantIds: [selfId],
        payerId: selfId,
      });
      await arrangeExpenseConflict(world, expense.uuid!, { deleted: true, updatedAt: 12_345 });

      const result = await world.service.syncNow();

      expect(result.conflicts).toBe(1);
      expect(world.expensesRemaining()).toBe(0);
    });

    it('should keep a newer local expense dirty, rebase and win next cycle #unit', async () => {
      const world = await arrange();
      const { billId, selfId } = await arrangePeople(world);
      const expense = await world.billService.addExpense(billId, {
        name: 'Local',
        amount: 100,
        date: '2026-01-01T00:00:00.000Z',
        participantIds: [selfId],
        payerId: selfId,
      });
      await arrangeExpenseConflict(world, expense.uuid!, { updatedAt: 12_345 });

      const first = await world.service.syncNow();
      expect(first).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 1, stalled: [], wiped: false });
      expect(storedExpense(world, expense.id)).toMatchObject({ name: 'Local', rev: 5 });
      world.expectExpenseNotSynced(expense.id);

      const second = await world.service.syncNow();
      expect(second.pushed).toBe(1);
      expect(world.transport.expenseDocs[0]).toMatchObject({ name: 'Local', rev: 6 });
    });

    it('should keep an expense dirty when its push errors in transit #unit', async () => {
      const world = await arrange();
      const { billId, selfId } = await arrangePeople(world);
      const expense = await world.billService.addExpense(billId, {
        name: 'Pizza',
        amount: 5000,
        date: '2026-01-01T00:00:00.000Z',
        participantIds: [selfId],
        payerId: selfId,
      });

      world.transport.failNextPushes(1);
      const result = await world.service.syncNow();

      expect(result).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 0, stalled: [], wiped: false });
      world.expectExpenseNotSynced(expense.id);
      expect(world.transport.expenseDocs).toHaveLength(0);
    });
  });

  describe('account switch', () => {
    it('should wipe the previous account rows and cursors when a different uid logs in #unit', async () => {
      const world = await arrange();
      const billId = await arrangeSyncedBill(world);
      const contact = world.transport.seedContact({ uuid: casual.uuid, ownerUid: world.uid, email: casual.email });
      await world.service.syncNow();
      world.expectContactWithEmail(contact.email);
      const aBillDoc = world.transport.docs.find((d) => d.ownerUid === world.uid)!;

      // Server copy of the new account, stamped EARLIER than the cursor the
      // first account left behind: only a reset cursor pulls it.
      const bEmail = casual.email;
      world.transport.seedBill({
        uuid: casual.uuid,
        ownerUid: `uid-${bEmail}`,
        name: 'B bill',
        updatedAt: 1,
      });

      await world.userService.login(bEmail, 'some-password');
      const result = await world.service.syncNow();

      expect(result).toMatchObject({ wiped: true, pulled: 1 });
      world.expectBillGone(billId);
      world.expectNoContactWithEmail(contact.email);
      expect(world.billsRemaining()).toBe(1); // only B's pulled bill
      const logged = (await world.userService.getLoggedUser())!;
      expect(world.usersRemaining()).toBe(1); // ...and the logged-in user's own row
      expect(storedUser(world, logged.id)).toMatchObject({ email: bEmail });
      world.expectBillSynced(onlyBill(world).id);
      expect(await world.meta.get('bills')).toBe(1); // cursor restarted from 0 and stopped at this doc

      // The wipe is local-only: the previous account's server docs survive so
      // logging back in re-pulls them.
      expect(world.transport.docs).toContainEqual(expect.objectContaining({ uuid: aBillDoc.uuid }));
      expect(aBillDoc.deleted).toBe(false);
      expect(world.transport.contactDocs).toHaveLength(1);
    });

    it('should not wipe on the first cycle of a fresh account, adopting local rows instead #unit', async () => {
      const world = await arrange({ loggedIn: false });
      const billId = (await world.billService.createBill({ name: 'Offline bill' })).id;

      await world.userService.signUp(casual.email, 'some-password', 'Eu');
      const result = await world.service.syncNow();

      expect(result).toMatchObject({ wiped: false, pushed: 1 });
      world.expectBillSynced(billId); // adopted and pushed, not wiped
    });

    it('should flag another wipe only when the account changes again #unit', async () => {
      const world = await arrange();
      await arrangeSyncedBill(world);

      await world.userService.login(casual.email, 'some-password');
      expect(await world.service.syncNow()).toMatchObject({ wiped: true });
      expect(await world.service.syncNow()).toMatchObject({ wiped: false });

      await world.userService.login(casual.email, 'some-password');
      expect(await world.service.syncNow()).toMatchObject({ wiped: true });
    });
  });
});
