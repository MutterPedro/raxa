import { UserProps } from '../../src/core/entities';
import { SyncService } from '../../src/core/services/SyncService';
import { SYNCED_EVENT } from '../../src/core/sync/syncedEvent';
import { SYNC_FAILED_EVENT, SyncStalledRow } from '../../src/core/sync/syncFailedEvent';
import { UserService } from '../../src/core/services/UserService';
import { MemoryDBConnection } from '../core/fakes/DBConnection.fake';
import { ExpenseRepositoryFake } from '../core/fakes/ExpenseRepository.fake';
import { UserRepositoryFake } from '../core/fakes/UserRepository.fake';
import { publishProfile } from '../../src/infra/sync/FirestoreSyncTransport';
import { SyncScheduler } from '../../src/infra/sync/SyncScheduler';

jest.mock('../../src/infra/sync/FirestoreSyncTransport', () => ({
  publishProfile: jest.fn(() => Promise.resolve()),
}));

interface World {
  scheduler: SyncScheduler;
  syncNow: jest.Mock;
  userService: UserService;
  syncedSpy: jest.Mock;
}

let currentSyncedSpy: jest.Mock | undefined;

/** Real UserService (login events are the point), stubbed sync service counting cycles. */
async function arrange(): Promise<World> {
  const userConn = MemoryDBConnection.build<UserProps>();
  const userService = new UserService(
    UserRepositoryFake.build(userConn),
    ExpenseRepositoryFake.build(MemoryDBConnection.build()),
  );
  const syncNow = jest.fn(() => Promise.resolve({ pulled: 0, pushed: 0, conflicts: 0, stalled: [], wiped: false }));
  const scheduler = new SyncScheduler({ syncNow } as unknown as SyncService, userService);
  currentSyncedSpy = jest.fn();
  window.addEventListener(SYNCED_EVENT, currentSyncedSpy);

  return { scheduler, syncNow, userService, syncedSpy: currentSyncedSpy };
}

function disarrange(): void {
  window.removeEventListener(SYNCED_EVENT, currentSyncedSpy);
  currentSyncedSpy = undefined;
  jest.useRealTimers();
}

const setOnline = (online: boolean): void => {
  Object.defineProperty(window.navigator, 'onLine', { value: online, configurable: true });
};

const setVisible = (state: 'visible' | 'hidden'): void => {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
};

/** Let trigger()'s fire-and-forget cycle settle before asserting. */
const flush = (): Promise<void> => Promise.resolve().then(() => undefined);

beforeEach(() => {
  jest.useFakeTimers();
  setOnline(true);
  setVisible('visible');
});

afterEach(() => {
  disarrange();
});

describe('SyncScheduler #unit', () => {
  it('should run a cycle right after start (boot-after-restore) #unit', async () => {
    const { scheduler, syncNow } = await arrange();

    scheduler.start();
    await flush();

    expect(syncNow).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('should run a cycle when the browser comes online and skip it while offline #unit', async () => {
    const { scheduler, syncNow } = await arrange();
    setOnline(false);

    scheduler.start();
    window.dispatchEvent(new Event('online'));
    await flush();
    expect(syncNow).not.toHaveBeenCalled();

    setOnline(true);
    window.dispatchEvent(new Event('online'));
    await flush();
    expect(syncNow).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('should tick every 60 seconds while online #unit', async () => {
    const { scheduler, syncNow } = await arrange();
    scheduler.start();
    await flush();

    jest.advanceTimersByTime(60_000);
    await flush();
    expect(syncNow).toHaveBeenCalledTimes(2);

    jest.advanceTimersByTime(59_999);
    await flush();
    expect(syncNow).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  it('should refresh on becoming visible only once the last cycle is 30s old #unit', async () => {
    const { scheduler, syncNow } = await arrange();
    scheduler.start();
    await flush();

    setVisible('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    setVisible('visible');
    document.dispatchEvent(new Event('visibilitychange')); // seconds later: too fresh
    await flush();
    expect(syncNow).toHaveBeenCalledTimes(1);

    jest.setSystemTime(Date.now() + 31_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(syncNow).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  it('should coalesce a burst of local writes into one debounced cycle #unit', async () => {
    const { scheduler, syncNow } = await arrange();
    scheduler.start();
    await flush();

    scheduler.notifyLocalWrite();
    scheduler.notifyLocalWrite();
    scheduler.notifyLocalWrite();
    jest.advanceTimersByTime(4_999);
    await flush();
    expect(syncNow).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1);
    await flush();
    expect(syncNow).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  it('should emit raxa:synced only for cycles that moved data #unit', async () => {
    const { scheduler, syncNow, syncedSpy } = await arrange();

    scheduler.start();
    await flush();
    expect(syncedSpy).not.toHaveBeenCalled();

    syncNow.mockResolvedValue({ pulled: 1, pushed: 0, conflicts: 0, stalled: [], wiped: false });
    window.dispatchEvent(new Event('online'));
    await flush();
    expect(syncedSpy).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('should emit raxa:synced when a cycle wiped the tables on an account switch #unit', async () => {
    const { scheduler, syncNow, syncedSpy } = await arrange();
    syncNow.mockResolvedValue({ pulled: 0, pushed: 0, conflicts: 0, stalled: [], wiped: true });

    scheduler.start();
    await flush();
    expect(syncedSpy).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('should announce stalled rows on raxa:sync-failed with their detail #unit', async () => {
    const { scheduler, syncNow } = await arrange();
    const stalled: SyncStalledRow[] = [{ kind: 'bill', id: 3 }];
    const failedSpy = jest.fn();
    window.addEventListener(SYNC_FAILED_EVENT, failedSpy);

    syncNow.mockResolvedValue({ pulled: 0, pushed: 0, conflicts: 0, stalled, wiped: false });
    scheduler.start();
    await flush();
    scheduler.stop();
    window.removeEventListener(SYNC_FAILED_EVENT, failedSpy);

    expect(failedSpy).toHaveBeenCalledTimes(1);
    expect((failedSpy.mock.calls[0][0] as CustomEvent).detail).toEqual(stalled);
  });

  it('should stay quiet on raxa:sync-failed when no row stalled #unit', async () => {
    const { scheduler } = await arrange();
    const failedSpy = jest.fn();
    window.addEventListener(SYNC_FAILED_EVENT, failedSpy);

    scheduler.start();
    await flush();
    scheduler.stop();
    window.removeEventListener(SYNC_FAILED_EVENT, failedSpy);

    expect(failedSpy).not.toHaveBeenCalled();
  });

  it('should publish the profile and cycle when a login lands #unit', async () => {
    const { scheduler, syncNow, userService } = await arrange();
    scheduler.start();
    await flush();

    await userService.signUp('eu@x.com', 'some-password', 'Eu');
    await flush();

    expect(publishProfile).toHaveBeenCalledWith(expect.any(String), 'Eu', expect.anything());
    expect(syncNow).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  it('should stop every trigger after stop #unit', async () => {
    const { scheduler, syncNow } = await arrange();
    scheduler.start();
    await flush();
    scheduler.stop();

    jest.advanceTimersByTime(300_000);
    window.dispatchEvent(new Event('online'));
    scheduler.notifyLocalWrite();
    jest.advanceTimersByTime(10_000);
    await flush();

    expect(syncNow).toHaveBeenCalledTimes(1);
  });
});
