import casual from 'casual';
import { BillProps, ExpenseProps, UserProps } from '../../../src/core/entities';
import { BillService } from '../../../src/core/services/BillService';
import { SyncService } from '../../../src/core/services/SyncService';
import { UserService } from '../../../src/core/services/UserService';
import { BillRepositoryFake } from '../fakes/BillRepository.fake';
import { MemoryDBConnection } from '../fakes/DBConnection.fake';
import { ExpenseRepositoryFake } from '../fakes/ExpenseRepository.fake';
import { SyncMetaStoreFake } from '../fakes/SyncMetaStore.fake';
import { SyncTransportFake } from '../fakes/SyncTransport.fake';
import { UserRepositoryFake } from '../fakes/UserRepository.fake';

interface World {
  service: SyncService;
  billService: BillService;
  userService: UserService;
  transport: SyncTransportFake;
  meta: SyncMetaStoreFake;
  billConn: MemoryDBConnection<BillProps>;
  userConn: MemoryDBConnection<UserProps>;
  uid: string;
}

/** One device: real services over fresh in-memory stores, by default logged in. */
async function arrange(options: { loggedIn?: boolean } = {}): Promise<World> {
  const billConn = MemoryDBConnection.build<BillProps>();
  const userConn = MemoryDBConnection.build<UserProps>();
  const expenseConn = MemoryDBConnection.build<ExpenseProps>();
  const billRepo = BillRepositoryFake.build(billConn);
  const userService = new UserService(UserRepositoryFake.build(userConn), ExpenseRepositoryFake.build(expenseConn));
  const transport = SyncTransportFake.build();
  const meta = SyncMetaStoreFake.build();
  const service = new SyncService(billRepo, userService, transport, meta);
  const billService = new BillService(billRepo, ExpenseRepositoryFake.build(expenseConn), userService);

  const email = casual.email;
  if (options.loggedIn !== false) {
    await userService.signUp(email, 'some-password', 'Eu');
  }

  return { service, billService, userService, transport, meta, billConn, userConn, uid: `uid-${email}` };
}

const storedBill = (world: World, billId: number) => world.billConn.items.find((b) => b.id === billId)!;

/** create → sync: the bill now exists on the "server" and the local row is clean. */
async function arrangeSyncedBill(world: World, name = 'Jantar'): Promise<number> {
  const bill = await world.billService.createBill({ name });
  await world.service.syncNow();

  return bill.id;
}

/** Mark the stored row as a tombstone exactly like a repository save would. */
function stampTombstone(world: World, billId: number): void {
  const row = storedBill(world, billId);
  row.deleted_at = Date.now();
  row.synced_at = undefined;
}

describe('SyncService', () => {
  describe('cycle guards', () => {
    it('should do nothing while nobody is logged in #unit', async () => {
      const world = await arrange({ loggedIn: false });

      const result = await world.service.syncNow();

      expect(result).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 0 });
      expect(world.transport.pulls).toBe(0);
      expect(world.transport.pushes).toBe(0);
      expect(await world.meta.get('bills')).toBe(0);
    });

    it('should do nothing for a logged row without a firebase account #unit', async () => {
      const world = await arrange();
      const logged = (await world.userService.getLoggedUser())!;
      world.userConn.items.find((u) => u.id === logged.id)!.firebase_uid = '';

      const result = await world.service.syncNow();

      expect(result).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 0 });
      expect(world.transport.pulls).toBe(0);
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
      expect(world.billConn.items[0]).toMatchObject({
        uuid: 'remote-1',
        name: 'Do outro celular',
        date: '2026-05-01T12:00:00.000Z',
        ownerId: (await world.userService.getLoggedUser())!.id,
        rev: 4,
        synced_at: record.updatedAt,
        updated_at: record.updatedAt,
      });
      // Cursor advanced: the same bill is not pulled twice.
      expect(await world.service.syncNow()).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 0 });
    });

    it('should overwrite a synced local row when the remote one moved on #unit', async () => {
      const world = await arrange();
      await arrangeSyncedBill(world, 'Jantar');
      Object.assign(world.transport.docs[0], {
        name: 'Renomeado de longe',
        rev: 2,
        updatedAt: world.transport.serverClock + 1_000,
      });

      const result = await world.service.syncNow();

      expect(result).toStrictEqual({ pulled: 1, pushed: 0, conflicts: 0 });
      expect(world.billConn.items[0]).toMatchObject({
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
      Object.assign(world.transport.docs[0], { rev: 2, updatedAt: 12_345, name: 'Tentativa antiga' });

      const result = await world.service.syncNow();

      // Local wins LWW, the pull rebases the CAS token and the push right after wins.
      expect(result).toStrictEqual({ pulled: 0, pushed: 1, conflicts: 0 });
      expect(storedBill(world, billId)).toMatchObject({ name: 'Meu nome', rev: 3 });
      expect(storedBill(world, billId).synced_at).toBeDefined();
      expect(world.transport.docs[0].name).toBe('Meu nome');
    });

    it('should let the remote win over an older dirty row #unit', async () => {
      const world = await arrange();
      const billId = await arrangeSyncedBill(world, 'Jantar');
      await world.billService.updateBill(billId, { name: 'Edição local' });
      Object.assign(world.transport.docs[0], {
        name: 'Edição remota',
        rev: 2,
        updatedAt: Date.now() + 60_000,
      });

      const result = await world.service.syncNow();

      // LWW: the unsynced local edit loses to the newer remote row (§7.3).
      expect(result).toStrictEqual({ pulled: 1, pushed: 0, conflicts: 0 });
      expect(storedBill(world, billId)).toMatchObject({ name: 'Edição remota', rev: 2 });
      expect(storedBill(world, billId).synced_at).toBeDefined();
    });

    it('should delete the local row of a pulled tombstone #unit', async () => {
      const world = await arrange();
      const billId = await arrangeSyncedBill(world);
      world.transport.docs[0].deleted = true;

      await world.service.syncNow();

      expect(world.billConn.items.find((b) => b.id === billId)).toBeUndefined();
    });

    it('should ignore tombstones for rows it never had #unit', async () => {
      const world = await arrange();
      world.transport.seedBill({ uuid: 'ghost', ownerUid: world.uid, deleted: true, updatedAt: 123 });

      const result = await world.service.syncNow();

      expect(result.pulled).toBe(0);
      expect(world.billConn.items).toHaveLength(0);
    });

    it('should treat a pre-backfill row without a clock as the older side #unit', async () => {
      const world = await arrange();
      const billId = await arrangeSyncedBill(world);
      delete storedBill(world, billId).updated_at;
      Object.assign(world.transport.docs[0], {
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
      expect(doc.uuid).toBe(world.billConn.items[0].uuid);
      // Rewrite-after-ack: synced_at and updated_at both become the server clock.
      expect(world.billConn.items[0]).toMatchObject({ rev: 1, synced_at: doc.updatedAt, updated_at: doc.updatedAt });
    });

    it('should drop a never-pushed deleted bill without touching the server #unit', async () => {
      const world = await arrange();
      await world.billService.createBill({ name: 'Efêmera' });
      stampTombstone(world, world.billConn.items[0].id);

      const result = await world.service.syncNow();

      expect(result).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 0 });
      expect(world.transport.pushes).toBe(0);
      expect(world.transport.docs).toHaveLength(0);
      expect(world.billConn.items).toHaveLength(0);
    });

    it('should push a tombstone for a deleted synced bill and forget it #unit', async () => {
      const world = await arrange();
      const billId = await arrangeSyncedBill(world);
      stampTombstone(world, billId);

      const result = await world.service.syncNow();

      expect(result.pushed).toBe(1);
      expect(world.transport.docs[0].deleted).toBe(true);
      expect(world.billConn.items).toHaveLength(0);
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
      Object.assign(world.transport.docs[0], { rev: 2, updatedAt, ...remoteWrite });
      await world.meta.set('bills', updatedAt + 1);

      return billId;
    }

    it('should accept a remote delete over a dirty local row #unit', async () => {
      const world = await arrange();
      await arrangeConflict(world, { deleted: true });

      const result = await world.service.syncNow();

      // Deleted wins (§7.1): no argument, the row is gone.
      expect(result.conflicts).toBe(1);
      expect(world.billConn.items).toHaveLength(0);
    });

    it('should accept a newer remote payload on a rejected CAS #unit', async () => {
      const world = await arrange();
      const billId = await arrangeConflict(world, { name: 'Outro ganhou' });

      const result = await world.service.syncNow();

      expect(result).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 1 });
      expect(storedBill(world, billId)).toMatchObject({ name: 'Outro ganhou', rev: 2 });
      expect(storedBill(world, billId).synced_at).toBeDefined();
    });

    it('should keep a newer local row dirty, rebase and win next cycle #unit', async () => {
      const world = await arrange();
      const billId = await arrangeConflict(world, { name: 'Escrita antiga do remoto', updatedAt: 12_345 });

      const first = await world.service.syncNow();

      expect(first).toStrictEqual({ pulled: 0, pushed: 0, conflicts: 1 });
      // Stayed dirty, holding the fresh base revision (§7.4).
      expect(storedBill(world, billId)).toMatchObject({ name: 'Edição local', rev: 2 });
      expect(storedBill(world, billId).synced_at).toBeUndefined();

      const second = await world.service.syncNow();

      expect(second.pushed).toBe(1);
      expect(storedBill(world, billId).synced_at).toBeDefined();
      expect(world.transport.docs[0]).toMatchObject({ name: 'Edição local', rev: 3 });
    });
  });
});
