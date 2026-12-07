import Dexie, { liveQuery } from 'dexie';
import { inject, injectable } from 'inversify';

import { SYNCED_EVENT } from '../../core/sync/syncedEvent';
import { SYNC_FAILED_EVENT } from '../../core/sync/syncFailedEvent';
import { SyncService } from '../../core/services/SyncService';
import { UserService } from '../../core/services/UserService';
import Bill from '../../core/entities/Bill';
import Expense from '../../core/entities/Expense';
import User from '../../core/entities/User';
import { TABLE_NAME } from '../../core/utils/decorators/database';
import { TYPES } from '../di';
import { publishProfile } from './FirestoreSyncTransport';

/** Refresh triggers: 60s ticker, visibility backstop, write debounce. */
const TICK_MS = 60_000;
const VISIBLE_REFRESH_MS = 30_000;
const WRITE_DEBOUNCE_MS = 5_000;

/**
 * The sync worker's single scheduler: every trigger funnels through
 * here, everything else just reports stimuli. Cycles run fire-and-forget —
 * the UI renders from Dexie and never waits on the network.
 */
@injectable()
export class SyncScheduler {
  private started = false;
  private lastCycleStartedAt = 0;
  private writeTimer?: ReturnType<typeof setTimeout>;
  private tickTimer?: ReturnType<typeof setInterval>;
  private unsubscribeSession?: () => void;

  constructor(
    @inject(TYPES.SyncService) private readonly sync: SyncService,
    @inject(TYPES.UserService) private readonly userService: UserService,
  ) {}

  /** Called once, after restoreSession: subscribe to everything and cycle behind the first render. */
  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    window.addEventListener('online', this.onOnline);
    document.addEventListener('visibilitychange', this.onVisibility);
    this.tickTimer = setInterval(() => this.trigger(), TICK_MS);
    // Login (and boot-restore, which notifies too): publish our public profile so
    // other devices' lazy people fetch can resolve us, then sync up.
    this.unsubscribeSession = this.userService.subscribeLoggedUser((user) => {
      if (!user?.firebase_uid) {
        return;
      }
      publishProfile(user.firebase_uid, user.name, user.photo_url).catch(console.error);
      this.trigger();
    });
    this.trigger();
  }

  stop(): void {
    this.started = false;
    window.removeEventListener('online', this.onOnline);
    document.removeEventListener('visibilitychange', this.onVisibility);
    clearInterval(this.tickTimer);
    clearTimeout(this.writeTimer);
    this.unsubscribeSession?.();
    this.tickTimer = undefined;
  }

  /** Debounced kick from the local-write watch; bursts coalesce into one cycle. */
  notifyLocalWrite(): void {
    if (!this.started) {
      return;
    }
    clearTimeout(this.writeTimer);
    this.writeTimer = setTimeout(() => this.trigger(), WRITE_DEBOUNCE_MS);
  }

  private onOnline = (): void => {
    this.trigger();
  };

  private onVisibility = (): void => {
    // Coming back to a backgrounded tab refreshes — but only if the last cycle
    // is older than 30s, so a tab toggled rapidly does not hammer the network.
    if (document.visibilityState === 'visible' && Date.now() - this.lastCycleStartedAt > VISIBLE_REFRESH_MS) {
      this.trigger();
    }
  };

  private trigger(): void {
    if (!window.navigator.onLine) {
      return;
    }
    this.lastCycleStartedAt = Date.now();
    this.sync
      .syncNow()
      .then((result) => {
        // Only a cycle that actually moved data (or wiped it on an account
        // switch) invalidates the screens; the 60s heartbeat with nothing to
        // do must not churn the UI.
        if (result.pulled || result.pushed || result.conflicts || result.wiped) {
          window.dispatchEvent(new Event(SYNCED_EVENT));
        }
        // Rows that just failed their third consecutive push: announce once
        // per streak; the toast subscriber decides the words.
        if (result.stalled.length) {
          window.dispatchEvent(new CustomEvent(SYNC_FAILED_EVENT, { detail: result.stalled }));
        }
      })
      .catch(console.error); // rows stay dirty and retry on the next trigger
  }
}

/**
 * Wire the debounced post-write trigger to Dexie itself: a liveQuery over the
 * dirty-row count (rows without `synced_at` — dirty by construction) notifies
 * the scheduler whenever the number of rows needing push grows. liveQuery
 * dedupes equal results, so clean writes and the worker's own acks (which
 * lower the count to 0) never wake a cycle.
 */
export function watchLocalWrites(db: Dexie, scheduler: SyncScheduler): void {
  const watched = [Bill, Expense, User].map((entity) => db.table(Reflect.getMetadata(TABLE_NAME, entity) as string));

  liveQuery(async () => {
    const counts = await Promise.all(
      watched.map((table) => table.filter((row: { synced_at?: number }) => row.synced_at === undefined).count()),
    );

    return counts.reduce((sum, count) => sum + count, 0);
  }).subscribe({
    next: (dirtyRows: number) => {
      if (dirtyRows > 0) {
        scheduler.notifyLocalWrite();
      }
    },
    error: console.error,
  });
}
