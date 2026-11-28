import { auto_increment_field, field, table } from '../utils/decorators/database';

export interface UserProps {
  id: number;
  name: string;
  email: string;
  /** Firebase account the local row is bound to; absent until the first login. */
  firebase_uid?: string;
  /** Profile picture URL (Google sign-in); absent for password-only accounts. */
  photo_url?: string;
  /** When the row last matched the server; absent means local changes not yet synced. */
  synced_at?: number;
  /** Global row id (the remote document id); stamped at creation, stable across devices. */
  uuid?: string;
  /** Last remote revision this device saw (absent = never pushed). */
  rev?: number;
  /** Ms of the last local write (server clock once a push acked); LWW tie-breaker. */
  updated_at?: number;
  /** Tombstone: set instead of hard-deleting so the delete can replicate. */
  deleted_at?: number;
}

@table('user')
export default class User {
  // Version 2 adds firebase_uid, v3 photo_url, v4 synced_at and v5 the sync columns.
  // Dexie *replaces* (never merges) the schema of a table listed in a new version —
  // indexes not re-declared are deleted — so every field must be re-decorated on
  // every version.
  @auto_increment_field(1, 'id')
  @auto_increment_field(2, 'id')
  @auto_increment_field(3, 'id')
  @auto_increment_field(4, 'id')
  @auto_increment_field(5, 'id')
  id: number = 0;

  @field(1, 'name')
  @field(2, 'name')
  @field(3, 'name')
  @field(4, 'name')
  @field(5, 'name')
  name: string = '';

  @field(1, 'email')
  @field(2, 'email')
  @field(3, 'email')
  @field(4, 'email')
  @field(5, 'email')
  email: string = '';

  @field(2, 'firebase_uid')
  @field(3, 'firebase_uid')
  @field(4, 'firebase_uid')
  @field(5, 'firebase_uid')
  firebase_uid: string = '';

  @field(3, 'photo_url')
  @field(4, 'photo_url')
  @field(5, 'photo_url')
  photo_url: string = '';

  @field(4, 'synced_at')
  @field(5, 'synced_at')
  synced_at?: number;

  @field(5, 'uuid')
  uuid?: string;

  @field(5, 'rev')
  rev?: number;

  @field(5, 'updated_at')
  updated_at?: number;

  @field(5, 'deleted_at')
  deleted_at?: number;

  logged_in: boolean = false;
}
