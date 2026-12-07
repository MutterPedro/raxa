import { SyncMetaStore } from '../../../src/core/sync/SyncMetaStore';

export class SyncMetaStoreFake implements SyncMetaStore {
  private readonly values = new Map<string, number>();
  private boundUid: string | undefined;

  static build(): SyncMetaStoreFake {
    return new SyncMetaStoreFake();
  }

  get(key: string): Promise<number> {
    return Promise.resolve(this.values.get(key) ?? 0);
  }

  set(key: string, value: number): Promise<void> {
    this.values.set(key, value);

    return Promise.resolve();
  }

  getBoundUid(): Promise<string | undefined> {
    return Promise.resolve(this.boundUid);
  }

  setBoundUid(uid: string): Promise<void> {
    this.boundUid = uid;

    return Promise.resolve();
  }
}
