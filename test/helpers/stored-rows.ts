import type { WithId } from '../../src/@types/utils';
import type { MemoryDBConnection } from '../core/fakes/DBConnection.fake';

/**
 * Reads of what actually landed in an in-memory store, so tests assert on
 * storage without reaching through `.items`: `rowCount` for "what survived",
 * `storedIds` for "exactly these rows", `storedRow`/`onlyRow` to inspect one
 * row's fields and `rowsWhere` to find rows by a column other than the id.
 */
export function rowCount<T extends object>(conn: MemoryDBConnection<T>): number {
  return conn.items.length;
}

export function storedIds<T extends object>(conn: MemoryDBConnection<T>): number[] {
  return conn.items.map((item) => item.id);
}

/** The stored row with this id (the `!` makes a missing row a clear assertion failure). */
export function storedRow<T extends object>(conn: MemoryDBConnection<T>, id: number) {
  return conn.items.find((item) => item.id === id)!;
}

/** The single stored row, for tests whose store holds exactly one. */
export function onlyRow<T extends object>(conn: MemoryDBConnection<T>) {
  return conn.items[0];
}

/** Every stored row passing a predicate (counting or picking by a non-id column). */
export function rowsWhere<T extends object>(
  conn: MemoryDBConnection<T>,
  predicate: (row: WithId<T>) => boolean,
): WithId<T>[] {
  return conn.items.filter(predicate);
}
