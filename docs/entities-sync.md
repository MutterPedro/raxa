# Entities sync — design

Status: **reviewed 2026-11-28 — open questions resolved (§14), ready for M1.**
Unblocks: multi-device sync, the agent headless API (phase 2 of
`Make it Agent Friendly`), and the friends concept.
Companion ticket: `Integrate Firebase → Implement entities sync`.

## 1. Goal

The same logged-in user, on two (or more) devices, offline-first: every write lands
in IndexedDB synchronously and is replicated to Firestore in the background; remote
changes flow back without a reload. Raxa's domain is small (bills, expenses, users),
writes are low-frequency, and conflict _correctness_ matters more than conflict
_richness_ — the user explicitly wants the classic optimistic-locking case: each
device holds the last version it saw and tries to CAS its new version into the
server row; if the remote version is greater or equal, the write fails and the row
is declared out of sync (pull → merge → retry).

### Non-goals (v1)

- Real-time co-editing of one bill by two people (friends phase).
- Fine-grained field-level merge beyond the one exception in §7.
- End-to-end encryption (Firestore is the only server; data at rest is Google-side).
- Syncing rows belonging to _other_ accounts beyond shared-bill membership (friends).

## 2. Shape of the system

Local-first: **IndexedDB stays the single source of truth for the UI** — components
never read Firestore. Firestore is a replica maintained by a sync worker.

```
services (BillService/UserService)          UI (unchanged)
      │ write + stamp dirty                    ▲ read
      ▼                                        │
  Dexie (source of truth)  ◄── apply ──  SyncService (core)
                                           │ port: SyncTransport
                                           ▼
                                     Firestore (infra adapter)
```

- `SyncService` lives in `src/core/services/` against a `SyncTransport` **port**
  (Firestore implementation in `src/infra/`), so the whole algorithm is unit-testable
  with a `SyncTransportFake` and stays inside the 95% coverage gate.
- Triggers: after `restoreSession()` at boot, on login, on `online` events, and every
  60s while online. One cycle in flight at a time (a mutex); each local write also
  schedules a debounced (5s) cycle so the common "edit → phone buzzes on the other
  device" path is fast.
- After a successful cycle the worker emits an event (`window` CustomEvent
  `raxa:synced`, mirroring `theme.ts`/SessionManager patterns); visible screens
  refetch — same refetch machinery the pending-form flows already use. The existing
  logged-out `sync-hint` stays as the "sign in to sync" affordance.

## 3. Identity: the hard part

Local rows are keyed by device-local auto-increment ints — two devices invent
_different_ ids for the same logical row, and expenses reference people by those
ints. Mapping rules:

- **Every synced row gets a `uuid`** (schema v5, `crypto.randomUUID()`, backfilled in
  the Dexie `populate` step for pre-existing rows). `uuid` is the _remote document
  id_; the integer id keeps serving all existing UI/service code untouched.
- **People are referenced remotely by uuid, never by int.** A local expense stores
  `payerId`/`participantIds` (ints) as today; the transport maps int ⇄ uuid on
  push/pull via the `uuid` column on `user`. A pull that finds an expense referring
  to an unknown user uuid lazily fetches that user doc before materializing the row.
- **Users come in two classes:**
  - _account users_ (have `firebase_uid`) — global, shared profiles;
  - _contact users_ (typed participants, empty email/uid) — private to the owner who
    typed them; they replicate as the owner's contacts, not as global entities.
    This also answers "we cannot sync all users locally": friends will sync only the
    account-user profiles referenced by shared bills.
- **Contact identity is the email** (decided in review): email is unique per owner.
  Two devices creating "Ana" with the _same_ email produce one contact (dedup below);
  with _different_ emails they are genuinely two people and stay two rows. Contacts
  without email are never deduped — duplicates there are accepted (v1), a manual
  merge UX is a later concern.
  Dedup is structural, not a merge: contacts **with** email replicate under a
  deterministic doc id (the normalized email, §4), so both devices write the same
  document and the CAS naturally serializes them.

## 4. Firestore layout

```
users/{firebaseUid}                          → public-ish profile
  { name, photoUrl, updatedAt }              (written only by its owner)

users/{ownerUid}/contacts/{uuid | emailKey}   → private typed participants
  { name, email, rev, deleted, updatedAt }    → emailKey = normalized email when set
                                                (dedup by construction, §3; a local
                                                uuid always exists too — the local
                                                id space never depends on email)

bills/{uuid}
  { name, date, ownerUid,
    memberUids: [ownerUid],                  → friends phase grows this array
    rev, deleted, updatedAt }                → updatedAt = serverTimestamp()

bills/{uuid}/expenses/{uuid}
  { name, kind, amount, date,
    ownerUid,                                → denormalized from the parent bill:
                                               the since-cursor pull queries the
                                               collection group, so it cannot ask
                                               the parent who owns the row
    payerUuid, participantUuids: [...],      → people by uuid (§3)
    rev, deleted, updatedAt }
```

- Security rules v1: `ownerUid == request.auth.uid` on bills/expenses/contacts
  (subcollection rules inherit from the parent bill); profile readable by any signed-in
  user, writable only by its owner. `memberUids` + `request.auth.uid in
resource.data.memberUids` becomes the rule when friends land — the layout already
  supports it, the rule does not change the client.
- Expenses inherit bill scope → deleting a bill deletes its expenses server-side
  (cascade), matching the local "bills exist to hold expenses" invariant.

## 5. Data model changes (Dexie schema v5)

New decorated fields (new version number — never edit v4 in place, see AGENTS.md):

| table   | new fields                                             |
| ------- | ------------------------------------------------------ |
| bill    | `uuid?`, `rev?`, `updated_at?`, `deleted_at?`          |
| expense | `uuid?`, `rev?`, `updated_at?`, `deleted_at?`, `kind?` |
| user    | `uuid?`, `rev?`, `updated_at?`, `deleted_at?`          |

- `rev` — the **last remote revision this device saw** (0/absent = never synced).
- `updated_at` — local wall clock ms set on every write (repository `save`/`create`
  stamps it alongside resetting `synced_at`); the LWW tie-breaker and the pull cursor
  operand. Overwritten with the server timestamp on push ack (§6), so synced rows
  carry server-clock values.
- `deleted_at` — tombstone (see §8).
- `kind` — `'expense' | 'payment'`, absent = `'expense'`: the Quitar ticket's schema
  question is settled here, one migration for both. Payments reuse
  `payerId` = debtor and `participantIds = [creditor]` — no new columns, so paging,
  search and this sync all replicate payments for free (division/balance semantics
  stay the Quitar ticket's job).
- Populate step backfills `uuid` for every existing row (existing data starts
  "unsynced" and flows up on the first cycle — desired).

## 6. Concurrency — optimistic locking with CAS (the spine)

Per row, each device remembers `rev` (the remote revision it last saw). Pushing a
dirty row is a compare-and-swap inside a Firestore **transaction**:

```
txn:
  remote = get(doc)
  if remote exists and remote.rev != local.rev:
      abort → OUT OF SYNC (§7 merge)
  else:
      set(doc, payload, rev = (remote.rev ?? 0) + 1, updatedAt = serverTimestamp())
on commit (ack = { rev, serverDate }):
  local.rev = ack.rev
  local.synced_at = ack.serverDate
  local.updated_at = ack.serverDate   # rewrite-after-ack (decided in review)
```

Notes on the chosen semantics:

- **Rewrite-after-ack:** the row's `updated_at` is overwritten with the server's
  timestamp on ack (an ack write that, unlike normal repository writes, does _not_
  clear `synced_at`). Stored values therefore become server-clock values for every
  ever-synced row, so LWW comparisons between devices are effectively skew-free;
  only rows never pushed anywhere carry a local clock.
- `remote.rev != local.rev` (not `<`) is the honest lock: any drift since we last saw
  the row means our base is stale, even if our own counter raced ahead.
- A row we created and no one else touched always succeeds (remote absent → create).
- Two devices offline-editing the same row: first push wins, second is rejected
  exactly as specified ("remote version ≥ our lock → out of sync").
- Clock skew can therefore only misorder two _never-pushed_ same-row edits; once a
  device acks, the server clock owns `updated_at`.

## 7. Merge policy on a rejected CAS (and on pull)

Applied row-wise, in order:

1. **Deleted wins.** `deleted_at` on either side kills the row locally.
2. **Set-merge exception:** `participantUuids` is the add-wins union of both sides —
   cheap insurance for the field where losing a contribution is least acceptable.
3. **Scalars: last-writer-wins** by `updated_at` — server-clock values for any row
   that ever acked a push (§6 rewrite-after-ack), local clock only for never-pushed
   rows. The loser's scalar changes are gone — documented failure mode: two devices
   editing the same bill name offline → newest timestamp wins.
4. Take the survivor's `rev` as the new base; the merged row becomes dirty (cleared
   `synced_at`) so the next cycle pushes it with a fresh CAS attempt.

Row-level LWW + add-wins participants is deliberately boring; a field-level
per-column LWW (or CRDT sets) can replace step 3 later without touching the CAS
spine, since merge is one function behind the port.

## 8. Deletes

- `deleteBill`/`deleteExpense`/user deletes stamp `deleted_at` (dirty write) instead
  of hard-deleting; reads filter tombstones out (one predicate in the repositories'
  paths, invisible to services).
- **Never-pushed tombstone shortcut:** dirty + `deleted_at` + `rev` absent → the row
  never existed remotely → hard-delete locally, no push (keeps the bill-create
  rollback flows cost-free).
- Pushing a tombstone is the same CAS with `deleted = true`. **v1 never purges
  server tombstones** (rows are tiny; and keeping them forever is what makes a
  cursor-lost full re-pull safe — no device can promise it pulled every delete,
  so no purge window is safe). The upgrade path when storage or privacy demands
  it is a Firestore **TTL policy** (GA, no Cloud Functions or billing change):
  tombstones would also stamp a `deletedAt` timestamp — the TTL field must be a
  timestamp, and `deleted` is a boolean — plus a 30d-offset policy on the
  `bills`/`expenses` collection groups; accepted cost: a device offline longer
  than the window can resurrect ghosts. Pulling a tombstone hard-deletes the
  local row (the tombstone itself only needs to live remotely).

## 9. Sync cycle

```
1. PULL contacts changed since `cursor.contacts`   (users/{uid}/contacts)
2. PULL bills changed since `cursor.bills`         (bills where ownerUid == uid)
3. PULL expenses: for each member bill, subcollection changed since per-bill cursor
   (+ profile lazy fetch, §3)
4. PUSH all dirty rows (contacts → bills → expenses) in CAS per §6
5. cursor = latest serverTimestamp seen; emit raxa:synced
```

- Pull before push so we merge against the freshest base and lose fewer CAS retries.
- Cursors (last successful pull per collection) persist in localStorage — a Dexie
  table would need a schema bump, and a lost cursor only costs one idempotent
  re-pull from 0 (implementation: `LocalStorageSyncMetaStore`).
- Failure is per-row: a row that errors keeps `synced_at` unset and retries next
  cycle; ≥3 consecutive failures for the same row surface one toast (non-blocking).
- **Login policies** (decided in review):
  - _First login on this device_ (logged out → uid X): adopt — cursors start at 0,
    pull everything, and unsynced local rows flow up after; the existing
    claim/adopt flows keep mapping identities.
  - _Account switch_ (logged in as uid Y ≠ the last synced uid): **nuke all local
    entity tables** (bills, expenses, users), reset cursors, and pull Y's data from
    Firestore. Unsynced changes of X are discarded on purpose — switching accounts
    is explicitly "this device now mirrors Y".
  - _Logout_: stops the worker and leaves local rows (today's logged-out browsing
    stays untouched); the wipe only happens when a _different_ account logs in.
- **Worker dependency shape:** `SyncService` reads through services but writes
  through the repositories' bookkeeping API (`applyRemote`/`markSynced`/`setBaseRev`)
  — deliberately _not_ exposed on domain services, since every component talks to
  services and `save()`-based writes dirty rows (which pull applies and acks must
  never do).

## 10. Cache strategy — local-first, refresh in background (decided in review)

Dexie _is_ the cache: the app renders exclusively from it and the network never sits
in a render path. Formalized as three invariants:

1. **Reads never block on the network.** Boot, route changes and bill-detail opens
   render from local rows immediately — even when the rows are a day stale or empty.
   There is no "loading spinner because Firestore is thinking" state; `LoadingGauge`
   only covers local async (IndexedDB queries).
2. **Every remote refresh flows through `SyncService`** (single writer for remote →
   local). No component, screen or lazy fetch reads Firestore directly; the lazy
   profile fetch (§3) is a `SyncService` method that caches the profile as a local
   user row and is itself fire-and-forget — the UI shows the row when it lands.
3. **`raxa:synced` is the only invalidation signal.** Visible screens subscribe to it
   and refetch from Dexie (stale-while-revalidate: show cached, silently refresh,
   re-render on change). The event carries nothing; refetch is cheap because reads
   are local.

Refresh triggers, in one place (the worker's scheduler):

- boot right after `restoreSession()` (render first, cycle behind it);
- login / account switch (above);
- `online` event, and `visibilitychange` → visible when the last cycle is older than
  30s (coming back to a backgrounded tab refreshes in the background);
- 60s ticker while online;
- debounced 5s after any local write (push-focused cycle).

Deliberately **no** staleness badge or pull-to-refresh in v1 — the background
refresh makes the data "eventually current" and the existing offline banner covers
the only case the user can perceive. A manual "Sincronizar" affordance and an
"última sincronização às …" line are easy follow-ups, not prerequisites.

## 11. App Check + security

- Turn on App Check (reCAPTCHA Enterprise for web) and enforce it on Firestore —
  the "agent friendly" headless API phase 2 will need an explicit bypass story
  (debug token per user token), design it with that ticket.
- Rules v1 are owner-only (§4); no anonymous access. Reads of profiles require auth.
- **Rules/indexes deploy:** `test/emulator/firestore.rules` and
  `test/emulator/firestore.indexes.json` are the single source of truth — the
  emulator loads them and production runs the very same files: deployed once
  (Dec 8) to the `(default)` Firestore database in `southamerica-east1`
  (`firebase deploy --only firestore:rules,firestore:indexes --project raxa-d199e`
  from `test/emulator/`), and every future rules/index change goes out through
  that same command. The composite `ownerUid + updatedAt` indexes must exist
  before a pull runs against the project, or every since-query fails with
  Firestore's "missing index" error.

## 12. Testing strategy

- **Unit (core gate, 95%+):** `SyncService` against `SyncTransportFake` — CAS
  success/reject, merge order (tombstone > set-merge > LWW), tombstone shortcut,
  cursor advance, lazy user fetch, cycle mutex, ack rewrite of `updated_at`,
  account-switch wipe (different uid → tables empty → pull applied). This is where
  the distributed-systems invariants live; they do not need Firebase.
- **Integration (Playwright):** Firestore emulator against real Dexie — create on
  device A, see it on device B; concurrent same-row edits converge after two cycles.
- **BDD:** one `SyncAcrossDevices` feature (login → add bill → "other device" sees it),
  mirroring `SessionRestore.feature`.
- **Visual:** unaffected (no UI changes until the hint/toast work).

## 13. Milestones

- **M1 — skeleton:** schema v5 (`uuid`/`rev`/`updated_at`/`deleted_at`/`kind`),
  `SyncTransport` port + fake, `SyncService` with pull+push for bills only.
- **M2 — full push:** expenses + contacts, tombstones, bill-create rollback flows green.
- **M3 — full pull + merge:** cursors, lazy profile fetch, `raxa:synced` refetch wiring.
- **M4 — convergence:** emulator integration + BDD suites, retry/failure toast.
- **M5 — hardening:** App Check enforcement, account-switch wipe (§9), purge story,
  rules review.

Friends, in-feed agent API, and Quitar's division math each build on top without
revisiting this design; the one thing to remember when friends start is that
`memberUids` must grow and expenses must become queryable per member (denormalize
`memberUids` onto expense docs at that point, not before).

## 14. Decisions (resolved in the 2026-11-28 review)

- **Contact dedupe:** email is the unique constraint — different emails are different
  Anas and stay separate rows; same email is one contact by construction
  (deterministic doc id, §3/§4). No-email duplicates are accepted for v1.
- **LWW clock policy:** rewrite-after-ack — `updated_at` is overwritten with the
  server timestamp on every push ack (§6), so synced rows compare on the server clock.
- **Tombstone undo window:** none — deleted means gone, keep it simple. (A future
  "archive" feature is a separate concern to design when it comes up.)
- **Multi-account on one device:** changing account nukes all local entities and pulls
  the logged-in user's rows from Firebase (§9). First login still adopts local data.
- **Tombstone purge:** never on the server in v1 (§8 — any purge window is unsafe
  because offline duration is unbounded; local rows are already GC'd when the
  tombstone pushes or pulls). Firestore TTL is the designated upgrade path.

Both former "remaining" items are now resolved: tombstone purge (above), and
`sync_meta` cursors live in localStorage (`LocalStorageSyncMetaStore`, M3).
