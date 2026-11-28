# Entities sync — design (draft)

Status: **draft for review** (2026-11-28). Unblocks: multi-device sync, the agent
headless API (phase 2 of `Make it Agent Friendly`), and the friends concept.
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

## 4. Firestore layout

```
users/{firebaseUid}                          → public-ish profile
  { name, photoUrl, updatedAt }              (written only by its owner)

users/{ownerUid}/contacts/{uuid}             → private typed participants
  { name, email, rev, deleted, updatedAt }

bills/{uuid}
  { name, date, ownerUid,
    memberUids: [ownerUid],                  → friends phase grows this array
    rev, deleted, updatedAt }                → updatedAt = serverTimestamp()

bills/{uuid}/expenses/{uuid}
  { name, kind, amount, date,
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
  stamps it alongside resetting `synced_at`); it is the LWW tie-breaker and the pull
  cursor operand.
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
on commit:
  local.synced_at = now, local.rev = (remote.rev ?? 0) + 1
```

Notes on the chosen semantics:

- `remote.rev != local.rev` (not `<`) is the honest lock: any drift since we last saw
  the row means our base is stale, even if our own counter raced ahead.
- A row we created and no one else touched always succeeds (remote absent → create).
- Two devices offline-editing the same row: first push wins, second is rejected
  exactly as specified ("remote version ≥ our lock → out of sync").
- Clock skew can only misorder genuinely concurrent same-row edits (LWW below);
  Firestore's server timestamp is the record's `updatedAt`, so the _cursor_ is
  skew-free even if the tie-break isn't.

## 7. Merge policy on a rejected CAS (and on pull)

Applied row-wise, in order:

1. **Deleted wins.** `deleted_at` on either side kills the row locally.
2. **Set-merge exception:** `participantUuids` is the add-wins union of both sides —
   cheap insurance for the field where losing a contribution is least acceptable.
3. **Scalars: last-writer-wins** by `updated_at` (local clocks; accepted trade-off).
   The loser's scalar changes are gone — documented failure mode: two devices editing
   the same bill name offline → newest clock wins.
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
- Pushing a tombstone is the same CAS with `deleted = deleted_at`; Firestore purge of
  old tombstones (30 days) is a scheduled function — or, v1, just leave them (rows
  are tiny). Pulling a tombstone hard-deletes the local row (the tombstone itself
  only needs to live remotely).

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
- Cursors (last successful pull per collection) persist in a tiny `sync_meta`
  Dexie table (or localStorage; pick in implementation).
- Failure is per-row: a row that errors keeps `synced_at` unset and retries next
  cycle; ≥3 consecutive failures for the same row surface one toast (non-blocking).
- Login is just a full cursor reset (pull everything fresh); logout stops the worker
  and clears only synced state, never local rows.

## 10. App Check + security

- Turn on App Check (reCAPTCHA Enterprise for web) and enforce it on Firestore —
  the "agent friendly" headless API phase 2 will need an explicit bypass story
  (debug token per user token), design it with that ticket.
- Rules v1 are owner-only (§4); no anonymous access. Reads of profiles require auth.

## 11. Testing strategy

- **Unit (core gate, 95%+):** `SyncService` against `SyncTransportFake` — CAS
  success/reject, merge order (tombstone > set-merge > LWW), tombstone shortcut,
  cursor advance, lazy user fetch, cycle mutex. This is where the distributed-systems
  invariants live; they do not need Firebase.
- **Integration (Playwright):** Firestore emulator against real Dexie — create on
  device A, see it on device B; concurrent same-row edits converge after two cycles.
- **BDD:** one `SyncAcrossDevices` feature (login → add bill → "other device" sees it),
  mirroring `SessionRestore.feature`.
- **Visual:** unaffected (no UI changes until the hint/toast work).

## 12. Milestones

- **M1 — skeleton:** schema v5 (`uuid`/`rev`/`updated_at`/`deleted_at`/`kind`),
  `SyncTransport` port + fake, `SyncService` with pull+push for bills only.
- **M2 — full push:** expenses + contacts, tombstones, bill-create rollback flows green.
- **M3 — full pull + merge:** cursors, lazy profile fetch, `raxa:synced` refetch wiring.
- **M4 — convergence:** emulator integration + BDD suites, retry/failure toast.
- **M5 — hardening:** App Check enforcement, purge story, rules review.

Friends, in-feed agent API, and Quitar's division math each build on top without
revisiting this design; the one thing to remember when friends start is that
`memberUids` must grow and expenses must become queryable per member (denormalize
`memberUids` onto expense docs at that point, not before).

## 13. Open questions

- Contact dedupe: two devices independently create "Ana" (no email) → two uuids →
  two contacts that sync as distinct. Merge by email when present; manual merge UX
  later. Acceptable for v1?
- LWW clock policy: keep wall-clock `updated_at`, or stamp pushes with a server-seen
  order and re-write `updated_at` from `updatedAt` after ack (kills most skew)?
- Should tombstoned bills keep appearing in a "recently deleted" undo for a while
  after sync (undo UX vs tombstone invisibility)?
- Multi-account on one device (two uids in one IndexedDB): out of scope until
  login supports switching.
