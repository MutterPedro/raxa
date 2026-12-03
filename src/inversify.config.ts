import Dexie from 'dexie';
import { Container, ResolutionContext } from 'inversify';

import { DBConnection, IndexedDBConnection } from './infra/DBConnection';
import { TYPES } from './infra/di';
import { TABLE_NAME } from './core/utils/decorators/database';
import { BillRepository } from './core/repositories/BillRepository';
import { BillService } from './core/services/BillService';
import { ExpenseRepository } from './core/repositories/ExpenseRepository';
import { BillProps, ExpenseProps, UserProps } from './core/entities';
import User from './core/entities/User';
import Bill from './core/entities/Bill';
import Expense from './core/entities/Expense';
import { UserRepository } from './core/repositories/UserRepository';
import { UserService } from './core/services/UserService';
import { SyncService } from './core/services/SyncService';
import type { SyncMetaStore } from './core/sync/SyncMetaStore';
import type { SyncTransport } from './core/sync/SyncTransport';
import { FirestoreSyncTransport } from './infra/sync/FirestoreSyncTransport';
import { LocalStorageSyncMetaStore } from './infra/sync/LocalStorageSyncMetaStore';
import { SyncScheduler } from './infra/sync/SyncScheduler';
import type { FirebaseApp } from 'firebase/app';
import { app } from './infra/firebase';
import { FirebaseSessionManager, SessionManager } from './infra/SessionManager';

export const myContainer = new Container();

const db = new Dexie('raxa');
myContainer.bind<Dexie>(TYPES.Dexie).toConstantValue(db);

myContainer.bind<FirebaseApp>(TYPES.FirebaseApp).toConstantValue(app);

myContainer
  .bind<DBConnection<UserProps>>(TYPES.DBConnection)
  .toDynamicValue((context: ResolutionContext) => {
    const tableName = Reflect.getMetadata(TABLE_NAME, User);
    const db = context.get<Dexie>(TYPES.Dexie);
    return new IndexedDBConnection<UserProps>(db, tableName);
  })
  .inSingletonScope()
  .whenTagged('entity', User.name);
myContainer
  .bind<DBConnection<BillProps>>(TYPES.DBConnection)
  .toDynamicValue((context: ResolutionContext) => {
    const tableName = Reflect.getMetadata(TABLE_NAME, Bill);
    const db = context.get<Dexie>(TYPES.Dexie);
    return new IndexedDBConnection<BillProps>(db, tableName);
  })
  .inSingletonScope()
  .whenTagged('entity', Bill.name);
myContainer
  .bind<DBConnection<ExpenseProps>>(TYPES.DBConnection)
  .toDynamicValue((context: ResolutionContext) => {
    const tableName = Reflect.getMetadata(TABLE_NAME, Expense);
    const db = context.get<Dexie>(TYPES.Dexie);
    return new IndexedDBConnection<ExpenseProps>(db, tableName);
  })
  .inSingletonScope()
  .whenTagged('entity', Expense.name);

myContainer.bind<SessionManager>(TYPES.SessionManager).to(FirebaseSessionManager).inSingletonScope();

// Sync stack. Nothing resolves these until the scheduler starts, and init only
// starts it when SYNC_ENABLED (design §13 M4 not yet flipped for browser suites).
myContainer.bind<SyncMetaStore>(TYPES.SyncMetaStore).toConstantValue(new LocalStorageSyncMetaStore());
myContainer.bind<SyncTransport>(TYPES.SyncTransport).to(FirestoreSyncTransport).inSingletonScope();
myContainer.bind<SyncService>(TYPES.SyncService).to(SyncService).inSingletonScope();
myContainer.bind<SyncScheduler>(TYPES.SyncScheduler).to(SyncScheduler).inSingletonScope();

myContainer.bind<BillRepository>(TYPES.BillRepository).to(BillRepository).inSingletonScope();
myContainer.bind<ExpenseRepository>(TYPES.ExpenseRepository).to(ExpenseRepository).inSingletonScope();
myContainer.bind<UserRepository>(TYPES.UserRepository).to(UserRepository).inSingletonScope();
myContainer.bind<BillService>(TYPES.BillService).to(BillService).inSingletonScope();
myContainer.bind<UserService>(TYPES.UserService).to(UserService).inSingletonScope();

export function billServiceFactory() {
  return myContainer.get<BillService>(TYPES.BillService);
}

export function userServiceFactory() {
  return myContainer.get<UserService>(TYPES.UserService);
}

export function dexieFactory() {
  return myContainer.get<Dexie>(TYPES.Dexie);
}

export function syncServiceFactory() {
  return myContainer.get<SyncService>(TYPES.SyncService);
}

export function syncSchedulerFactory(): SyncScheduler {
  return myContainer.get<SyncScheduler>(TYPES.SyncScheduler);
}
