# NOTES

How to read this: section 1 is the design in one page, section 2 answers the four
questions from `TASKS.md`, section 3 goes through every item on the list (why it holds
under concurrency, what would break it), section 4 is what I chose where the spec was
silent and what I know is weaker than I'd like.

Everything here refers to this branch. File names are under `apps/api/src/` unless noted.

## 1. The design in one page

Three layers keep a room from being sold twice. They are in `bookings/inventory.ts`.

1. **One SQL predicate for "is this room free"** (`roomIsFree`). The booking engine, the
   room-block check and the availability endpoint all use it, so they cannot disagree.
   It treats a stay as `daterange(check_in, check_out, '[)')`, ignores expired holds,
   and looks at `room_blocks` too.
2. **A per-room advisory lock** (`lockRoom`, `pg_advisory_xact_lock(1, roomId)`), taken by
   every code path that writes a booking or a block for that room, held until commit. Under
   the lock the room is re-checked, then written. This is what makes check-then-insert safe,
   and it is the *only* thing protecting booking-vs-block (two tables, so no single
   exclusion constraint can span them).
3. **The exclusion constraints**, untouched. If a path ever skips the lock, the database
   still refuses the row. `placeNewStay`/`moveStay` treat `23P01` as "taken, try the next
   room", and the exception filter maps any stray `23P01` to 409.

Every request that changes anything runs in one transaction via `runInTransaction`
(`common/tx.ts`), which re-runs the whole callback on a deadlock or serialization failure
(`40P01`/`40001`, nothing committed in that case).

Lock order, everywhere: idempotency key, then reservation (channel), then guest identity,
then rooms in ascending id. Row locks (`FOR UPDATE` on a booking) are only taken where the
row exists.

Business refusals that must not undo earlier work are *returned* from the transaction and
thrown after commit (`BookingService.act`), so releasing an expired hold survives the 409
that reports it.

## 2. The four questions

### 1. Why is `SELECT ... FOR UPDATE` not enough when you are choosing a free room?

`FOR UPDATE` locks rows that exist. What two requests are fighting over is the *absence*
of an overlapping booking, and there is no row for that. Request A and B both run
`SELECT` over the rooms and bookings, both see room 301 free, and neither has anything to
lock that the other will touch; both then insert. Locking the candidate `rooms` rows would
serialise them only if every writer locked the same rows, and it still would not cover the
booking-vs-block case where the competing write goes into a different table.

What I did instead (`placeNewStay`, `inventory.ts`): take a per-room advisory lock (a lock on
a *key*, not a row, so it works even though there is nothing to select), re-check
`roomIsFree` under it, and insert. `FOR UPDATE` is used only where the row is real:
`lockBooking` for state transitions and for looking up a channel reservation by
`external_ref`.

### 2. What happens if the process crashes between inserting the `bookings` row and the `booking_events` row?

Nothing partial is left. In `createBooking` the guest, the booking, the `created` event and
the idempotency record are written inside one `runInTransaction`; `appendEvent` takes the
`Tx`, so it cannot be called on the plain connection by accident. A crash before `COMMIT`
rolls everything back (the guest row too), so the client sees a dropped connection and can
retry; with an `Idempotency-Key` the retry is safe, and without one it simply creates the
booking for the first time. A crash after `COMMIT` means both rows exist.

The same holds for the channel path: the `channel_events` claim, the booking, its events and
the replay of parked events are one transaction, so a crash mid-way leaves the event
unclaimed and the OTA's retry processes it from scratch.

What would break it: writing an event with `this.db` instead of the `tx`, or splitting the
work into two `await db...` calls outside a transaction. The original service did exactly
that.

### 3. How does a stale hold get released if no cron job runs?

Lazily, at the moments where it matters. `releaseExpiredHolds` turns an expired hold into
`cancelled` (with a `booking_events` row, actor `system`, reason `hold_expired`) in three
places:

- `placeNewStay`, per candidate room, after taking the room lock and before inserting.
  This is required, not an optimisation: the exclusion constraint cannot know a hold has
  expired, it still sees `status = 'hold'`, so the row has to be flipped before another
  booking can go into that room.
- `BookingService.act`, for the booking being acted on. Confirming an expired hold
  releases it and commits, then returns 409 `hold_expired`.
- `RoomBlocksService.create`, for the room being blocked.

The read path (`availability`, and the candidate query in `freeRoomIds`) does not write; it
just treats `status = 'hold' and hold_expires_at <= now()` as not holding anything. Expiry
is evaluated with the database's `now()` and the TTL is set with `now() + make_interval(...)`,
so application-server clock skew cannot make a hold expire early or late.

Limitation: until something touches it, an expired hold still shows `status = 'hold'` in
`GET /api/bookings`. It frees inventory immediately but is not *marked* cancelled until the
next write on that room or booking. A reporting query would need the same
`hold_expires_at <= now()` condition.

### 4. If your service already checks availability, why is the exclusion constraint still necessary?

Because the service check is a read followed by a write, and anything that can interleave
between them, or never ran the check at all, is only stopped by the database. The
constraint is evaluated atomically against committed and in-flight rows at the moment of
the write, regardless of who writes: another service, a `psql` session, an import script, a
future endpoint that forgets the lock, or a bug like D1 (the original `overlaps()` was
wrong, and the application check alone would have kept being wrong). It is the only
guarantee that does not depend on every caller being correct.

The two layers do different jobs: the application check and lock make the common case
produce a clean 409 and let the engine move to the next room; the constraint makes the
*impossible* case impossible. I kept both and added tests that hammer the lock path; the
constraint's backstop mapping (`isExclusionViolation`, and the filter's `23P01` branch) is
there so that, if it ever fires, a guest still gets 409 rather than 500.

It does not replace the lock for one case: it only spans `bookings`, so booking-vs-block is
guarded by lock discipline alone (see #15).

## 3. The twenty behaviours

Tests named below are in `apps/api/test/bookings.spec.ts` and `channel.spec.ts`; domain rules
are in `packages/domain/src/*.test.ts`.

| # | Why it holds, including under concurrency | What would break it |
|---|---|---|
| 1 | `placeNewStay` returns `null` when no room of the category is free after the locked re-check; the service throws 409 `room_unavailable` (`details.reason = "sold_out"`). The exclusion violation is caught per room (savepoint) rather than escaping. | Removing the savepoint in `placeNewStay`: a `23P01` would abort the outer transaction and surface as an error. The filter's `23P01` branch would still turn that into 409, but the engine could not move on to the next room. |
| 2 | N concurrent creates all pick candidates from the same snapshot, then queue on `lockRoom`. Each one re-checks after acquiring the lock and either inserts or moves to the next room. Locks are taken in ascending room id, so there is no wait cycle. Test: 14 concurrent requests for 4 suites give 4×201 on 4 distinct rooms and 10×409. | Any writer that inserts a booking without `lockRoom` (the constraint still prevents a double booking, but you would get contention errors instead of a clean next-room fallback). Taking room locks in a different order creates deadlocks (retried, but wasteful). |
| 3 | Channel creates go through the same `placeNewStay`. Each event is its own transaction and queues on the room locks. The loser's `placeNewStay` returns `null`, the event is recorded `rejected`, the HTTP answer is exactly `409 {"error":"sold_out"}`. | Same as #2. Also: throwing instead of returning on sold-out would roll back the `rejected` record, so a retry would be re-evaluated rather than answered consistently. |
| 4 | `INSERT ... ON CONFLICT DO NOTHING` on `channel_events (channel_id, event_id)`, which already has a unique index, is the claim. The second insert returns no row and the handler reports `duplicate` (200). One booking, one guest, one event row. | Dropping or changing that unique index. Checking "have I seen this id" with a SELECT before inserting would reintroduce the race. |
| 5 | The same claim, under concurrency: Postgres makes concurrent inserts of the same key wait for the first transaction to finish, so exactly one proceeds and the other four see the committed row. Test: 5 parallel deliveries give `applied` + 4×`duplicate` and exactly 1 booking, 1 event, 1 guest. If the first attempt had *aborted*, a waiting retry would proceed as new, which is correct because nothing was committed. | Processing outside the claiming transaction (claim committed, work done later): a crash in between would then lose the event forever. |
| 6 | `cancel` for an unknown `external_ref` returns `parked` (202) and leaves its `channel_events` row `pending`. When `created` applies, `replayParked` (same transaction, so synchronous) applies pending events for that reference in arrival order. All events of one reservation take a lock keyed on `(channel, external_ref)` first, so a `cancel` cannot slip in after `created` has queried the parked list but before it commits (it would park forever). Test checks the cancel is already applied when `created` returns. | Removing the reservation lock: a cancel racing a create could be parked and never replayed. Replaying in a different order (e.g. by `occurred_at`) would change outcomes for the mock's out-of-order scenario, where the cancel's `occurred_at` precedes the create's. |
| 7 | `reservation.modified` on a booking that is not `hold`/`confirmed` returns `ignored` and changes nothing; no path from `cancelled` back to an occupying status exists. The booking row is read `FOR UPDATE` first so the check and the (non-)write are consistent. | Letting `modify` write dates without looking at status. See also section 4: staleness is judged by status, not by `occurred_at`. |
| 8 | `overlaps` is now `a.from < b.to && b.from < a.to` (D1). In SQL every check uses `daterange(..., '[)') &&`, which matches the DB constraint. Tests: unit tests plus a full-house turnaround through REST and through the channel. | Reintroducing an inclusive comparison anywhere in application code; using `BETWEEN` or `<=` on `check_out` in a query. |
| 9 | `stayIssues` (`packages/domain/src/stay-rules.ts`) is a pure function used by REST and channel before any insert; failures become `ValidationError` → 422 with `path` per field. `isoDate` also rejects non-calendar dates like `2026-02-31`. | Calling the service from a new entry point without `stayIssues`. The DB would then raise a range error; the filter maps `22007/22008` to 422 as a last resort. |
| 10 | Same function: `MAX_STAY_NIGHTS` (30) and `MAX_BOOKING_HORIZON_DAYS` (365), imported from `@pms/contracts`; both are inclusive limits, with tests at the boundary (30 ok / 31 rejected, +365 ok / +366 rejected). | Changing the constants locally instead of in contracts. |
| 11 | `act()` runs under `FOR UPDATE` on the booking, then `releaseExpiredHolds`. If the hold had lapsed, the status is already `cancelled`, the transaction *commits*, and the request answers 409 `hold_expired`. So the room really is released even though the guest got an error. Test: confirm expired hold, assert 409, assert status `cancelled`, assert the room can be sold again. Also covered when no one touches the hold first (engine sells it directly). | Throwing the 409 inside the transaction: it rolls back the release, and the room stays stuck until the next lazy release. Using the app clock for comparison would let it disagree with the DB's own `now()`. |
| 12 | `FOR UPDATE` serialises actions on one booking. A repeat of the action that already took effect (`status === target`) returns 200 with the current booking and writes no event; a repeat that is no longer legal is a 409. Test: double cancel and 3 concurrent check-ins leave exactly one `cancelled`/`checked_in` event. | Dropping `FOR UPDATE`: two concurrent check-ins could both see `confirmed` and both write an event. |
| 13 | `canTransition` over `allowedTransitions`, and the 409 carries `details: { from, to, allowed }`. Unknown actions and non-UUID ids are 404 (a non-UUID would otherwise raise `22P02` in Postgres). | Adding a status without updating `allowedTransitions`. |
| 14 | `findOrCreateGuest` matches on lower-cased email or digit-normalised phone, under advisory locks on those identifiers (sorted, so no lock cycle). Concurrent creates for the same person serialise and the second finds the first's committed row. Test: case/format variants and 4 parallel bookings give one guest id. | Adding a second path that inserts into `guests` directly. A guest with neither email nor phone cannot be matched and is always a new row. |
| 15 | Booking → block: `RoomBlocksService.create` takes `lockRoom`, releases expired holds, checks overlapping occupying bookings, then inserts; 409 `room_unavailable` on a clash. Block → booking: `roomIsFree` includes `room_blocks`, evaluated under the same lock. Block vs block is the `room_blocks_no_overlap` constraint, mapped to 409 `room_blocked`. Test: a block racing the booking for the last free suite: one wins (201), the other gets 409. | **This is the one guarantee with no database backstop.** A booking or block writer that skips `lockRoom` can create a stay inside a block. A trigger that takes the same advisory lock and checks the other table would be the next step; I did not add a migration for it. |
| 16 | Room type is looked up by `id` and `property_id`; a missing or foreign id is the same 404 `room_type_not_found`, with no hint of which. The availability endpoint behaves the same. | Looking the type up by id only, or returning different messages for "exists elsewhere". |
| 17 | `todayIn(property.timezone)` (read from the property row, not the server's zone or UTC) feeds `stayIssues`. Test shows 20:00 UTC on the 14th is the 15th in Kolkata and that a same-day arrival is accepted. | Using `new Date().toISOString().slice(0, 10)` anywhere. The `/health` endpoint still reads `PROPERTY_TZ` from env (unchanged), which is only informational. |
| 18 | `Idempotency-Key`: an advisory lock on the key, then a lookup in `idempotency_keys`; the response is stored in the same transaction as the booking, so "booking exists" and "key exists" cannot diverge. A replay returns the stored JSON (status 201). The same key with a different body is 422. Test: sequential replay is identical, and 6 concurrent requests with one key produce one booking and one key row. Only successes are stored, so a 409 can be retried and re-evaluated. | Storing the key in a separate transaction from the booking (a crash in between either duplicates or loses the booking). |
| 19 | `AvailabilityService` calls `roomIsFree`, the same predicate `placeNewStay` uses, and counts *rooms*, so a room both booked and blocked is subtracted once. Out-of-order rooms are excluded from `total`. Test: checkout day free, block, expired hold ignored, then "advertised = sellable" (3 advertised, exactly 3 sold). | Re-implementing the rule in JS again, which is how a mismatch would creep back. Known gap: per-night counts do not guarantee one room for a whole multi-night stay (see section 4). |
| 20 | Every status change goes through `applyTransition`, `placeNewStay`/`appendEvent`, or `releaseExpiredHolds`, and each writes `booking_events` in the same transaction as the change. Channel modifications write `modified`; refused channel events write `rejected`. Test: `created, confirmed, checked_in, checked_out` in order; the system release is visible with actor `system`. | Updating `bookings.status` anywhere without going through those functions. |

## 4. Decisions the spec left open, and known weaknesses

Choices:

- **REST conflict code.** `TASKS.md` #1 asks for `room_unavailable`; the demo script text said `sold_out`. REST returns `room_unavailable` (with `details.reason: "sold_out"`); the webhook returns `sold_out` as its table requires. I changed the demo script's wording to match.
- **Repeated actions.** A repeat of an action that already took effect is a 200 no-op (no new event), not a 409. Anything not legal is 409 with the allowed list.
- **Webhook timestamp.** I reject signatures whose timestamp is more than 10 minutes from now. The spec does not require it; it limits replay of a captured request. If a client signs with an old fixed timestamp it will get 401.
- **Webhook secret.** Read from `CHANNEL_WEBHOOK_SECRET`; if unset it falls back to `dev-shared-secret` only when `NODE_ENV !== "production"`, otherwise every request is 401.
- **Raw body.** HMAC is computed over the bytes received. A `preParsing` hook in `ChannelModule` captures them for `/webhooks/*`, so it works however the app is booted (including tests that call `NestFactory.create` themselves).
- **Unknown room category in a webhook** is 404 `room_type_not_found` (spec silent); invalid dates are 422. Neither is stored in `channel_events`, so the OTA's retry is evaluated again.
- **Modify rules.** Only `hold`/`confirmed` bookings can be modified by the channel (in-house stays are the front desk's). Same-room is preferred when dates change; if no room can take the new stay the event is refused with 409 `sold_out` and the booking is unchanged.
- **Hold TTL** comes from `HOLD_TTL_MINUTES` in `@pms/contracts` (30), as the spec says; the env var of the same name in `.env.example` is no longer read.

Weaknesses I know about:

- **Booking-vs-block has no database guard** (see #15). It rests on every writer taking `lockRoom`.
- **Per-night availability can overstate a multi-night stay.** Room A free on Monday and room B free on Tuesday shows 1 available on both nights though no single room covers both. The engine would correctly refuse it. I kept the response shape; a "whole-stay" count would be a reasonable additive field.
- **Staleness of modifications is judged by booking status**, not by comparing `occurred_at`. Two `modified` events delivered out of order will be applied in arrival order.
- **Expired holds stay `status = 'hold'` in listings** until something touches them (question 3).
- **A refused channel create still leaves a guest row**, because the guest is created before the room search. It is deduplicated, so a retry does not add another.
- **Deadlocks are retried, not impossible.** Locks are ordered, except when `moveStay` tries the guest's current room first, and where a row lock (`FOR UPDATE` on a booking) meets a room lock. `runInTransaction` retries up to 4 times; if that were exhausted the request would 500.
- **I did not touch the web app.** It typechecks and uses the same endpoints.

## 5. How I checked it

- `pnpm test`: domain tests (11) and API integration tests (35) pass; the API specs boot the real `AppModule` in-process against Postgres 16 and share one reseeded database, so `apps/api/vitest.config.ts` runs files serially. I ran the API suite six times in a row to look for flakiness in the concurrency tests: 6/6 green.
- `pnpm typecheck` is clean.
- `pnpm demo` now shows D1 matching the hand-computed numbers, D2 returning 422 for both bad stays, and the 8-way burst giving 3×201 and 5×409 with no 500.
- All ten mock-channel scenarios were run through the real server and return the statuses/bodies in the `TASKS.md` matrix.
- Environment note: this sandbox has no Docker, so I ran Postgres 16 from the distribution packages on port 5433 with the repo's credentials, and applied the repo's own migrations (the exclusion constraints are the real ones).
