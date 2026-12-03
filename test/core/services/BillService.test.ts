import casual from 'casual';
import { BillProps, ExpenseProps } from '../../../src/core/entities';
import { BillService } from '../../../src/core/services/BillService';
import { UserService } from '../../../src/core/services/UserService';
import { BillRepositoryFake } from '../fakes/BillRepository.fake';
import { MemoryDBConnection } from '../fakes/DBConnection.fake';
import { ExpenseRepositoryFake } from '../fakes/ExpenseRepository.fake';
import { UserRepositoryFake } from '../fakes/UserRepository.fake';

// Every case builds the same service over fakes; only the stores a test inspects and the
// user store it shares with its own UserService differ. Keeps constructor changes from
// touching every case.
function buildBillService(
  options: {
    billConn?: MemoryDBConnection<BillProps>;
    expenseConn?: MemoryDBConnection<ExpenseProps>;
    userService?: UserService;
  } = {},
): BillService {
  return new BillService(
    BillRepositoryFake.build(options.billConn),
    ExpenseRepositoryFake.build(options.expenseConn),
    options.userService ?? buildUserService(),
  );
}

/** The real UserService over a fresh in-memory world (each call is a new device). */
function buildUserService(): UserService {
  return new UserService(UserRepositoryFake.build(), ExpenseRepositoryFake.build());
}

/** arrange: add one expense per name to the bill. */
async function addExpenses(service: BillService, billId: number, names: string[]): Promise<void> {
  for (const name of names) {
    await service.addExpense(billId, {
      name,
      amount: 1,
      date: new Date().toISOString(),
      participantIds: [1],
      payerId: 1,
    });
  }
}

describe('BillService.ts', function () {
  describe('Unit tests', function () {
    it('should add a new bill anonymously #unit', async function () {
      const conn = MemoryDBConnection.build<BillProps>();
      const service = buildBillService({ billConn: conn });

      const name = 'test';
      const date = new Date();
      const bill = await service.createBill({ name, date });

      expect(bill).toBeDefined();
      expect(bill.name).toBe(name);
      expect(bill.date.toISOString()).toBe(date.toISOString());
      expect(bill.ownerId).toBeFalsy();
      expect(bill.id).toBeGreaterThan(0);
      expect(conn.items).toHaveLength(1);
      expect(conn.items[0].id).toBe(bill.id);
    });

    it('should add a new bill belonging to a provided user #unit', async function () {
      const conn = MemoryDBConnection.build<BillProps>();
      const service = buildBillService({ billConn: conn });

      const name = 'test';
      const ownerId = 1337;
      const bill = await service.createBill({ name, ownerId });

      expect(bill).toBeDefined();
      expect(bill.name).toBe(name);
      expect(bill.ownerId).toBe(ownerId);
      expect(bill.id).toBeGreaterThan(0);
      expect(bill.date).toBeInstanceOf(Date);
      expect(conn.items).toHaveLength(1);
      expect(conn.items[0].id).toBe(bill.id);
    });

    it('should delete a bill #unit', async function () {
      const conn = MemoryDBConnection.build<BillProps>();
      const service = buildBillService({ billConn: conn });

      const bill = await service.createBill({ name: 'to be undone' });
      expect(conn.items).toHaveLength(1);

      await service.deleteBill(bill.id);

      expect(conn.items).toHaveLength(0);
      expect(await service.getById(bill.id)).toBeNull();
    });

    it('should delete a bill together with all of its expenses #unit', async function () {
      const billConn = MemoryDBConnection.build<BillProps>();
      const expenseConn = MemoryDBConnection.build<ExpenseProps>();
      const service = buildBillService({ billConn, expenseConn });

      const bill = await service.createBill({ name: 'Camping' });
      const other = await service.createBill({ name: 'Roadtrip' });
      await service.addExpense(bill.id, {
        name: 'Firewood',
        amount: 40,
        date: new Date(2026, 0, 15).toISOString(),
        participantIds: [1, 2],
        payerId: 1,
      });
      await service.addExpense(bill.id, {
        name: 'Water',
        amount: 60,
        date: new Date(2026, 0, 15).toISOString(),
        participantIds: [1],
        payerId: 1,
      });
      const survivor = await service.addExpense(other.id, {
        name: 'Fuel',
        amount: 100,
        date: new Date(2026, 0, 15).toISOString(),
        participantIds: [1],
        payerId: 1,
      });
      expect(expenseConn.items).toHaveLength(3);

      await service.deleteBill(bill.id);

      expect(billConn.items).toHaveLength(1);
      expect(billConn.items[0].id).toBe(other.id);
      expect(expenseConn.items).toHaveLength(1);
      expect(expenseConn.items[0].id).toBe(survivor.id);
    });

    it('should delete an expense #unit', async function () {
      const conn = MemoryDBConnection.build<ExpenseProps>();
      const service = buildBillService({ expenseConn: conn });

      const bill = await service.createBill({ name: 'test' });
      const expense = await service.addExpense(bill.id, {
        name: 'expense',
        amount: 40,
        date: new Date().toISOString(),
        participantIds: [1, 2],
        payerId: 1,
      });
      expect(conn.items).toHaveLength(1);

      await service.deleteExpense(expense.id);

      expect(conn.items).toHaveLength(0);
      expect(await service.getExpenses(bill.id)).toHaveLength(0);
    });

    it('should undo and re-add an expense keeping the bill data consistent #unit', async function () {
      const conn = MemoryDBConnection.build<ExpenseProps>();
      const service = buildBillService({ expenseConn: conn });

      const bill = await service.createBill({ name: 'Camping' });
      await service.addExpense(bill.id, {
        name: 'Firewood',
        amount: 40,
        date: new Date(2026, 0, 15).toISOString(),
        participantIds: [1, 2],
        payerId: 1,
      });
      const second = await service.addExpense(bill.id, {
        name: 'Water',
        amount: 60,
        date: new Date(2026, 0, 15).toISOString(),
        participantIds: [1, 2],
        payerId: 2,
      });

      // What the toast undo does: delete the just-added expense…
      await service.deleteExpense(second.id);
      expect(await service.getTotal(bill.id)).toBe(40);

      // …and what re-adding the very same expense does afterwards — it must land as a
      // fresh expense, not resurrect the deleted row.
      const reAdded = await service.addExpense(bill.id, {
        name: 'Water',
        amount: 60,
        date: new Date(2026, 0, 15).toISOString(),
        participantIds: [1, 2],
        payerId: 2,
      });

      expect(reAdded.id).not.toBe(second.id);
      expect(conn.items).toHaveLength(2);
      expect(await service.getTotal(bill.id)).toBe(100);
    });

    it('should add a new expense to a bill #unit', async function () {
      const conn = MemoryDBConnection.build<ExpenseProps>();
      const service = buildBillService({ expenseConn: conn });

      const bill = await service.createBill({ name: 'test' });
      const expense = await service.addExpense(bill.id, {
        name: 'expense',
        amount: 111,
        date: new Date().toISOString(),
        participantIds: [1, 2],
        payerId: 1,
      });

      expect(expense).toBeTruthy();
      expect(expense.billId).toBe(bill.id);
      expect(expense.amount).toBe(111);
      expect(expense.participantIds).toEqual([1, 2]);
      expect(expense.payerId).toBe(1);
      expect(expense.id).toBeGreaterThan(0);
      expect(conn.items).toHaveLength(1);
      expect(conn.items[0].id).toBe(expense.id);
    });

    it.each<number>([120, 50])('should calculate the total of a bill #unit', async function (expenseAmount) {
      const service = buildBillService();

      const bill = await service.createBill({ name: 'test' });
      await service.addExpense(bill.id, {
        name: 'expense',
        amount: expenseAmount,
        date: new Date().toISOString(),
        participantIds: [1, 2],
        payerId: 1,
      });

      await service.addExpense(bill.id, {
        name: 'expense2',
        amount: 100,
        date: new Date().toISOString(),
        participantIds: [1, 2, 3],
        payerId: 1,
      });

      expect(await service.getTotal(bill.id)).toBe(100 + expenseAmount);
    });

    it('should list all the expenses of a bill #unit', async function () {
      const service = buildBillService();

      const bill = await service.createBill({ name: 'test' });
      const expense = await service.addExpense(bill.id, {
        name: 'expense',
        amount: 111,
        date: new Date().toISOString(),
        participantIds: [1, 2],
        payerId: 1,
      });
      const expense2 = await service.addExpense(bill.id, {
        name: 'expense2',
        amount: 222,
        date: new Date().toISOString(),
        participantIds: [1, 2],
        payerId: 1,
      });

      const expenses = await service.getExpenses(bill.id);

      expect(expenses).toHaveLength(2);
      expect(expenses[0].name).toEqual(expense.name);
      expect(expenses[1].name).toEqual(expense2.name);
    });

    it('should page through a bill expenses in insertion order #unit', async function () {
      const conn = MemoryDBConnection.build<ExpenseProps>(3);
      const service = buildBillService({ expenseConn: conn });
      const bill = await service.createBill({ name: casual.name });

      await addExpenses(
        service,
        bill.id,
        Array.from({ length: 7 }, (_, i) => `expense ${i}`),
      );

      const page1 = await service.getExpensesPage(bill.id, 1);
      const page2 = await service.getExpensesPage(bill.id, 2);
      const page3 = await service.getExpensesPage(bill.id, 3);

      expect(page1.map((expense) => expense.name)).toEqual(['expense 0', 'expense 1', 'expense 2']);
      expect(page2.map((expense) => expense.name)).toEqual(['expense 3', 'expense 4', 'expense 5']);
      expect(page3.map((expense) => expense.name)).toEqual(['expense 6']);
      expect(await service.getExpensesPage(bill.id, 4)).toHaveLength(0);
    });

    it('should count only the expenses of the bill being paged #unit', async function () {
      const service = buildBillService();
      const bill = await service.createBill({ name: casual.name });
      const other = await service.createBill({ name: casual.name });

      await addExpenses(service, bill.id, ['expense 0', 'expense 1', 'expense 2']);
      await addExpenses(service, other.id, ['other expense']);

      expect(await service.countExpenses(bill.id)).toBe(3);
      expect(await service.countExpenses(other.id)).toBe(1);
    });

    it('should search the bill expenses by name ignoring case and accents #unit', async function () {
      const conn = MemoryDBConnection.build<ExpenseProps>(2);
      const service = buildBillService({ expenseConn: conn });
      const bill = await service.createBill({ name: casual.name });
      await addExpenses(service, bill.id, ['Pizza', 'Pizzaria do bairro', 'Açaí natural']);

      const matches = await service.getExpensesPage(bill.id, 1, { search: 'PIZZA' });

      expect(matches.map((expense) => expense.name)).toEqual(['Pizza', 'Pizzaria do bairro']);
      expect(await service.countExpenses(bill.id, { search: 'pIZZA' })).toBe(2);
      expect((await service.getExpensesPage(bill.id, 1, { search: '  acai  ' })).map((e) => e.name)).toEqual([
        'Açaí natural',
      ]);
      expect(await service.countExpenses(bill.id, { search: 'acai' })).toBe(1);
      // No match: empty page, zero count.
      expect(await service.getExpensesPage(bill.id, 1, { search: 'hospitaL' })).toHaveLength(0);
      expect(await service.countExpenses(bill.id, { search: 'hospital' })).toBe(0);
    });

    it('should list everything when the expense search is blank #unit', async function () {
      const service = buildBillService();
      const bill = await service.createBill({ name: casual.name });
      await addExpenses(service, bill.id, ['Pizza', 'Cinema']);

      expect(await service.getExpensesPage(bill.id, 1, { search: '   ' })).toHaveLength(2);
      expect(await service.countExpenses(bill.id, { search: '' })).toBe(2);
    });

    it.each<string[]>([
      [casual.name, casual.name, casual.name],
      [casual.name, casual.name, casual.name, casual.name],
    ])('should list all the participants of a bill #unit', async function (...userNames: string[]) {
      const userService = buildUserService();
      const service = buildBillService({ userService });

      const userIds = (
        await Promise.all(
          userNames.map(async (name) => {
            const user = await userService.createUser({ name, email: casual.email });
            return user;
          }),
        )
      ).map((u) => u.id);

      const bill = await service.createBill({ name: 'test' });
      await service.addExpense(bill.id, {
        name: 'expense',
        amount: 111,
        date: new Date().toISOString(),
        participantIds: userIds.slice(0, 2),
        payerId: 1,
      });

      await service.addExpense(bill.id, {
        name: 'expense2',
        amount: 222,
        date: new Date().toISOString(),
        participantIds: userIds,
        payerId: 1,
      });

      const participants = await service.getParticipants(bill.id);

      expect(participants.map((p) => p.name)).toEqual(userNames);
    });

    it('should list all the participants of a bill with their part of the total #unit', async function () {
      const userService = buildUserService();
      const service = buildBillService({ userService });

      const user1 = await userService.createUser({ name: casual.name, email: casual.email });
      const user2 = await userService.createUser({ name: casual.name, email: casual.email });
      const user3 = await userService.createUser({ name: casual.name, email: casual.email });

      const bill = await service.createBill({ name: 'test' });
      await service.addExpense(bill.id, {
        name: casual.title,
        amount: 500,
        date: new Date().toISOString(),
        participantIds: [user1.id, user2.id],
        payerId: user1.id,
      });
      await service.addExpense(bill.id, {
        name: casual.title,
        amount: 300,
        date: new Date().toISOString(),
        participantIds: [user1.id, user2.id, user3.id],
        payerId: user3.id,
      });
      await service.addExpense(bill.id, {
        name: casual.title,
        amount: 150,
        date: new Date().toISOString(),
        participantIds: [user1.id, user2.id, user3.id],
        payerId: user1.id,
      });

      const parts = await service.getParticipantsParts(bill.id);
      expect(parts).toHaveLength(3);

      const sorted = parts.sort((a, b) => a.user.id - b.user.id);
      expect(sorted[0].amount).toBe(-250);
      expect(sorted[1].amount).toBe(400);
      expect(sorted[2].amount).toBe(-150);
    });

    it('should list bills using the default page and an explicit one #unit', async function () {
      const conn = MemoryDBConnection.build<BillProps>();
      const service = buildBillService({ billConn: conn });

      expect(await service.getBills()).toHaveLength(0);

      await service.createBill({ name: casual.name });
      await service.createBill({ name: casual.name });

      expect(await service.getBills()).toHaveLength(2);
      expect(await service.getBills(1)).toHaveLength(2);
    });

    it('should list bills newest first #unit', async function () {
      const service = buildBillService();

      const first = await service.createBill({ name: 'first' });
      const second = await service.createBill({ name: 'second' });
      const third = await service.createBill({ name: 'third' });

      const bills = await service.getBills();

      expect(bills.map((bill) => bill.id)).toEqual([third.id, second.id, first.id]);
    });

    it('should page through bills without repeats or gaps #unit', async function () {
      const conn = MemoryDBConnection.build<BillProps>(3);
      const service = buildBillService({ billConn: conn });

      for (let i = 0; i < 7; i++) {
        await service.createBill({ name: `bill ${i}` });
      }

      const page1 = await service.getBills(1);
      const page2 = await service.getBills(2);
      const page3 = await service.getBills(3);
      const page4 = await service.getBills(4);

      expect(page1.map((bill) => bill.name)).toEqual(['bill 6', 'bill 5', 'bill 4']);
      expect(page2.map((bill) => bill.name)).toEqual(['bill 3', 'bill 2', 'bill 1']);
      expect(page3.map((bill) => bill.name)).toEqual(['bill 0']);
      expect(page4).toHaveLength(0);
    });

    it('should find bills by name ignoring case and accents #unit', async function () {
      const service = buildBillService();

      await service.createBill({ name: 'Açaí no parque' });
      await service.createBill({ name: 'Cinema em família' });
      await service.createBill({ name: 'cinema à tarde' });
      await service.createBill({ name: 'Churrasco' });

      const acai = await service.getBills(1, { search: 'acai' });
      const cinema = await service.getBills(1, { search: ' CINEMA ' });

      expect(acai.map((bill) => bill.name)).toEqual(['Açaí no parque']);
      expect(cinema.map((bill) => bill.name)).toEqual(['cinema à tarde', 'Cinema em família']);
    });

    it('should list every bill when the search term is blank #unit', async function () {
      const service = buildBillService();

      await service.createBill({ name: casual.name });
      await service.createBill({ name: casual.name });

      expect(await service.getBills(1, { search: '   ' })).toHaveLength(2);
      expect(await service.getBills(1, {})).toHaveLength(2);
    });

    it('should count bills with the same filter the listing uses #unit', async function () {
      const service = buildBillService();

      await service.createBill({ name: 'Açaí no parque' });
      await service.createBill({ name: 'Cinema' });
      await service.createBill({ name: 'Churrasco' });

      expect(await service.countBills()).toBe(3);
      expect(await service.countBills({ search: 'acai' })).toBe(1);
      expect(await service.countBills({ search: '   ' })).toBe(3);
    });

    it('should get a bill by its id #unit', async function () {
      const conn = MemoryDBConnection.build<BillProps>();
      const service = buildBillService({ billConn: conn });

      const bill = await service.createBill({ name: 'a very specific bill' });

      const found = await service.getById(bill.id);
      expect(found).toBeDefined();
      expect(found?.id).toBe(bill.id);
      expect(found?.name).toBe('a very specific bill');

      expect(await service.getById(99999)).toBeNull();
    });

    it('should ignore participants that no longer exist when listing them #unit', async function () {
      const conn = MemoryDBConnection.build<BillProps>();
      const userService = buildUserService();
      const service = buildBillService({ billConn: conn, userService });

      const user = await userService.createUser({ name: casual.name, email: casual.email });
      const bill = await service.createBill({ name: casual.name });
      await service.addExpense(bill.id, {
        name: casual.title,
        amount: 100,
        date: new Date().toISOString(),
        participantIds: [user.id, 999999],
        payerId: user.id,
      });

      const participants = await service.getParticipants(bill.id);
      expect(participants).toHaveLength(1);
      expect(participants[0].id).toBe(user.id);
    });

    it('should quick add an amount-only expense split with every current bill participant #unit', async function () {
      const userService = buildUserService();
      const service = buildBillService({ userService });

      const self = await userService.createSelf();
      const friend = await userService.createUser({ name: casual.name, email: casual.email });

      const bill = await service.createBill({ name: 'Camping' });
      await service.addExpense(bill.id, {
        name: casual.title,
        amount: 40,
        date: new Date(2026, 0, 15).toISOString(),
        participantIds: [self.id, friend.id],
        payerId: self.id,
      });

      const before = Date.now();
      const expense = await service.quickAddExpense(bill.id, { amount: 60 });
      const after = Date.now();

      expect(expense.amount).toBe(60);
      expect(expense.participantIds).toEqual([self.id, friend.id]);
      expect(expense.payerId).toBe(self.id);
      expect(expense.name).toBe('Camping');
      expect(expense.date.getTime()).toBeGreaterThanOrEqual(before);
      expect(expense.date.getTime()).toBeLessThanOrEqual(after);
    });

    it('should quick add an amount-only expense to just self when the bill has no expenses #unit', async function () {
      const service = buildBillService();

      const bill = await service.createBill({ name: 'Trip' });
      const expense = await service.quickAddExpense(bill.id, { amount: 25 });

      expect(expense.participantIds).toEqual([1337]);
      expect(expense.payerId).toBe(1337);
      expect(expense.name).toBe('Trip');
    });

    it('should keep a quick added expense paid by an outsider out of the bill participants #unit', async function () {
      const userService = buildUserService();
      const service = buildBillService({ userService });

      const self = await userService.createSelf();
      const friend = await userService.createUser({ name: casual.name, email: casual.email });
      const outsider = await userService.createUser({ name: casual.name, email: casual.email });

      const bill = await service.createBill({ name: 'Road trip' });
      await service.addExpense(bill.id, {
        name: casual.title,
        amount: 40,
        date: new Date(2026, 0, 15).toISOString(),
        participantIds: [self.id, friend.id],
        payerId: self.id,
      });

      const expense = await service.quickAddExpense(bill.id, { amount: 30, payerId: outsider.id });

      // The outsider paid on behalf of the bill participants: they share the 30 and
      // owe it back, the payer shares in nothing.
      expect(expense.payerId).toBe(outsider.id);
      expect(expense.participantIds).toEqual([self.id, friend.id]);

      const parts = await service.getParticipantsParts(bill.id);
      const byId = new Map(parts.map((part) => [part.user.id, part.amount]));
      // self: 20 share − 40 paid + 15 share = −5; friend: 20 + 15 = 35; outsider: −30.
      expect(byId.get(self.id)).toBeCloseTo(-5);
      expect(byId.get(friend.id)).toBeCloseTo(35);
      expect(byId.get(outsider.id)).toBeCloseTo(-30);
      expect(parts.reduce((acc, part) => acc + part.amount, 0)).toBeCloseTo(0);
    });

    it('should keep every explicitly provided value of a quick added expense #unit', async function () {
      const userService = buildUserService();
      const service = buildBillService({ userService });

      const friend = await userService.createUser({ name: casual.name, email: casual.email });
      const bill = await service.createBill({ name: 'Concert' });

      const date = new Date(2025, 4, 4, 10, 30);
      const expense = await service.quickAddExpense(bill.id, {
        amount: 12.5,
        name: '  Train tickets  ',
        date,
        participantIds: [friend.id],
        payerId: friend.id,
      });

      expect(expense.amount).toBe(12.5);
      expect(expense.name).toBe('Train tickets');
      expect(expense.date.toISOString()).toBe(date.toISOString());
      expect(expense.participantIds).toEqual([friend.id]);
      expect(expense.payerId).toBe(friend.id);
    });

    it('should quick add an amount-only expense with a blank name when the bill does not exist #unit', async function () {
      const service = buildBillService();

      const expense = await service.quickAddExpense(99999, { amount: 5 });

      expect(expense.name).toBe('');
      expect(expense.participantIds).toEqual([1337]);
      expect(expense.payerId).toBe(1337);
    });

    it('should update the name and date of a bill #unit', async function () {
      const conn = MemoryDBConnection.build<BillProps>();
      const service = buildBillService({ billConn: conn });

      const bill = await service.createBill({ name: 'old name' });
      const newDate = new Date(2026, 5, 21);

      const updated = await service.updateBill(bill.id, { name: 'new name', date: newDate });

      expect(updated!.name).toBe('new name');
      expect(updated!.date.toISOString()).toBe(newDate.toISOString());
      expect(conn.items).toHaveLength(1);
      expect(conn.items[0].name).toBe('new name');
    });

    it('should keep the untouched values when partially updating a bill #unit', async function () {
      const service = buildBillService();

      const bill = await service.createBill({ name: 'old name', ownerId: 1337 });
      const updated = await service.updateBill(bill.id, { name: 'new name' });

      expect(updated!.name).toBe('new name');
      expect(updated!.ownerId).toBe(1337);
      expect(updated!.date.toISOString()).toBe(bill.date.toISOString());

      const newDate = new Date(2026, 8, 1);
      const dateOnly = await service.updateBill(bill.id, { date: newDate });

      expect(dateOnly!.name).toBe('new name');
      expect(dateOnly!.date.toISOString()).toBe(newDate.toISOString());
    });

    it('should return null when updating a bill that does not exist #unit', async function () {
      const service = buildBillService();

      expect(await service.updateBill(99999, { name: 'ghost' })).toBeNull();
    });

    it('should update an expense #unit', async function () {
      const conn = MemoryDBConnection.build<ExpenseProps>();
      const service = buildBillService({ expenseConn: conn });

      const bill = await service.createBill({ name: 'test' });
      const expense = await service.addExpense(bill.id, {
        name: 'expense',
        amount: 40,
        date: new Date(2026, 0, 10).toISOString(),
        participantIds: [1, 2],
        payerId: 1,
      });
      const newDate = new Date(2026, 0, 20);

      const updated = await service.updateExpense(expense.id, {
        name: 'renamed',
        amount: 60,
        date: newDate,
        participantIds: [1, 2, 3],
        payerId: 2,
      });

      expect(updated!.name).toBe('renamed');
      expect(updated!.amount).toBe(60);
      expect(updated!.date.toISOString()).toBe(newDate.toISOString());
      expect(updated!.participantIds).toEqual([1, 2, 3]);
      expect(updated!.payerId).toBe(2);
      expect(conn.items).toHaveLength(1);
      expect(conn.items[0].amount).toBe(60);
    });

    it('should keep the payer out of the participants when updating an expense that way #unit', async function () {
      const service = buildBillService();

      const bill = await service.createBill({ name: 'test' });
      const expense = await service.addExpense(bill.id, {
        name: 'expense',
        amount: 40,
        date: new Date().toISOString(),
        participantIds: [1, 2],
        payerId: 1,
      });

      const updated = await service.updateExpense(expense.id, { participantIds: [2, 3], payerId: 1 });

      // Paying on behalf of the participants is legitimate: the payer stays outside
      // the split, and the division math owes the full amount back to them.
      expect(updated!.participantIds).toEqual([2, 3]);
      expect(updated!.payerId).toBe(1);
    });

    it('should return null when updating an expense that does not exist #unit', async function () {
      const service = buildBillService();

      expect(await service.updateExpense(99999, { amount: 5 })).toBeNull();
    });

    it('should keep every other value when updating only the amount of an expense #unit', async function () {
      const service = buildBillService();

      const bill = await service.createBill({ name: 'test' });
      const expense = await service.addExpense(bill.id, {
        name: 'expense',
        amount: 40,
        date: new Date(2026, 0, 10).toISOString(),
        participantIds: [1, 2],
        payerId: 1,
      });

      const updated = await service.updateExpense(expense.id, { amount: 80 });

      expect(updated!.amount).toBe(80);
      expect(updated!.name).toBe('expense');
      expect(updated!.date.toISOString()).toBe(expense.date.toISOString());
      expect(updated!.participantIds).toEqual([1, 2]);
      expect(updated!.payerId).toBe(1);
    });
  });

  describe('tombstone deletes', function () {
    /** A one-expense bill whose rows the fake server already knows (revs stamped). */
    async function arrangeSyncedBill() {
      const billConn = MemoryDBConnection.build<BillProps>();
      const expenseConn = MemoryDBConnection.build<ExpenseProps>();
      const service = buildBillService({ billConn, expenseConn });
      const bill = await service.createBill({ name: 'Jantar' });
      const expense = await service.addExpense(bill.id, {
        name: 'Pizza',
        amount: 50,
        date: new Date().toISOString(),
        participantIds: [1],
        payerId: 1,
      });
      billConn.markRev(bill);
      expenseConn.markRev(expense);

      return { billConn, expenseConn, service, bill, expense };
    }

    it('should tombstone a synced bill and its expenses instead of dropping the rows #unit', async function () {
      const { billConn, expenseConn, service, bill, expense } = await arrangeSyncedBill();

      await service.deleteBill(bill.id);

      expect(billConn.items.find((b) => b.id === bill.id)!.deleted_at).toBeDefined();
      expect(expenseConn.items.find((e) => e.id === expense.id)!.deleted_at).toBeDefined();
    });

    it('should hide a tombstoned bill and its expenses from every read #unit', async function () {
      const { service, bill } = await arrangeSyncedBill();

      await service.deleteBill(bill.id);

      await expect(
        Promise.all([
          service.getBills(),
          service.getBills(1, { search: 'Jantar' }),
          service.getExpenses(bill.id),
          service.getExpensesPage(bill.id, 1),
        ]),
      ).resolves.toEqual([[], [], [], []]);
      await expect(
        Promise.all([
          service.countBills(),
          service.countBills({ search: 'Jantar' }),
          service.countExpenses(bill.id),
          service.getTotal(bill.id),
        ]),
      ).resolves.toEqual([0, 0, 0, 0]);
      expect(await service.getById(bill.id)).toBeNull();
    });

    it('should ignore deletes of unknown bills and re-deletes of a tombstone #unit', async function () {
      const { billConn, service, bill } = await arrangeSyncedBill();

      await service.deleteBill(99_999);
      await service.deleteBill(bill.id);
      const firstTombstone = billConn.items.find((b) => b.id === bill.id)!.deleted_at;
      await service.deleteBill(bill.id); // already gone for readers: no re-write

      expect(billConn.items.find((b) => b.id === bill.id)!.deleted_at).toBe(firstTombstone);
    });

    it('should tombstone a synced expense without touching its siblings #unit', async function () {
      const expenseConn = MemoryDBConnection.build<ExpenseProps>();
      const service = buildBillService({ expenseConn });
      const doomed = await service.addExpense(1, {
        name: 'Errada',
        amount: 10,
        date: new Date().toISOString(),
        participantIds: [1],
        payerId: 1,
      });
      const sibling = await service.addExpense(1, {
        name: 'Certa',
        amount: 20,
        date: new Date().toISOString(),
        participantIds: [1],
        payerId: 1,
      });
      expenseConn.markRev(doomed);

      await service.deleteExpense(doomed.id);
      await service.deleteExpense(doomed.id); // already a tombstone: no re-write
      await service.deleteExpense(99_999); // unknown id: resolves quietly

      expect(expenseConn.items.find((e) => e.id === doomed.id)!.deleted_at).toBeDefined();
      expect(expenseConn.items.find((e) => e.id === sibling.id)!.deleted_at).toBeUndefined();
      expect(await service.getExpenses(1)).toHaveLength(1);
      expect(await service.getTotal(1)).toBe(20);
    });
  });
});
