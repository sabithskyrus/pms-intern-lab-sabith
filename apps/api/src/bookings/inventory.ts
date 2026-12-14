/**
 * Room inventory primitives. Everything here takes a transaction handle and is
 * meant to run inside `runInTransaction`.
 *
 * The invariant "a room is never double-booked or booked while blocked" is held
 * by three layers, from cheapest to last resort:
 *
 *  1. `freeRoomIds` / `roomIsFree`  one SQL predicate, shared with the availability
 *     endpoint, so the engine and the endpoint cannot disagree about what is free.
 *  2. `lockRoom`                    a per-room advisory lock taken by EVERY writer of
 *     bookings or room_blocks for that room. This is what makes check-then-insert safe,
 *     and it is the only thing that covers booking-vs-block, because those are two tables
 *     and no single exclusion constraint spans them.
 *  3. the exclusion constraints     bookings_no_overlap / room_blocks_no_overlap. If a code
 *     path ever forgets (2) the database still refuses the row; we map that to 409.
 */
import { and, eq, isNotNull, lte, sql, type SQL } from "drizzle-orm"
import { bookingEvents, bookings } from "@pms/db"
import type { Tx } from "../common/tx"
import { isExclusionViolation } from "../common/pg-errors"

type Booking = typeof bookings.$inferSelect

/** Advisory-lock namespaces (first int of pg_advisory_xact_lock(int, int)). */
const LOCK_ROOM = 1
const LOCK_KEY = 2

/**
 * Serialise writers on one room until the transaction ends. Always acquire room locks
 * in ascending room id when holding more than one, so two transactions can never wait
 * on each other in a cycle (callers also run under `runInTransaction`, which retries
 * the rare deadlock Postgres still detects).
 */
export async function lockRoom(tx: Tx, roomId: number) {
  await tx.execute(sql`select pg_advisory_xact_lock(${LOCK_ROOM}, ${roomId})`)
}

/** Serialise on an arbitrary string key (guest identity, channel reservation, idempotency key). */
export async function lockKeys(tx: Tx, keys: string[]) {
  for (const key of [...new Set(keys)].sort()) {
    await tx.execute(sql`select pg_advisory_xact_lock(${LOCK_KEY}, hashtext(${key}))`)
  }
}

/* ---------------------------------------------------------------------- */
/* The one definition of "free", used by the engine AND the availability   */
/* endpoint.                                                               */
/* ---------------------------------------------------------------------- */

/** A booking that currently holds its room. An expired hold holds nothing. */
const holdsRoom = sql.raw(`(
  b.status in ('hold', 'confirmed', 'checked_in')
  and not (b.status = 'hold' and b.hold_expires_at is not null and b.hold_expires_at <= now())
)`)

/**
 * SQL predicate over alias `r` (a rooms row): in service, not occupied and not blocked
 * for the half-open range [from, to). `excludeBookingId` lets a booking be moved without
 * clashing with itself.
 */
export function roomIsFree(from: string | SQL, to: string | SQL, excludeBookingId?: string) {
  const exclude = excludeBookingId ? sql` and b.id <> ${excludeBookingId}::uuid` : sql``
  return sql`(
    r.status = 'in_service'
    and not exists (
      select 1 from bookings b
      where b.room_id = r.id and ${holdsRoom}${exclude}
        and daterange(b.check_in, b.check_out, '[)') && daterange(${from}::date, ${to}::date, '[)')
    )
    and not exists (
      select 1 from room_blocks k
      where k.room_id = r.id
        and daterange(k.starts_on, k.ends_on, '[)') && daterange(${from}::date, ${to}::date, '[)')
    )
  )`
}

/** Rooms of a category that look free right now, lowest id first. Advisory: re-checked under lock. */
export async function freeRoomIds(
  tx: Tx,
  q: { propertyId: number; roomTypeId: number; from: string; to: string; excludeBookingId?: string },
): Promise<number[]> {
  const rows = await tx.execute<{ id: number }>(sql`
    select r.id from rooms r
    where r.property_id = ${q.propertyId} and r.room_type_id = ${q.roomTypeId}
      and ${roomIsFree(q.from, q.to, q.excludeBookingId)}
    order by r.id`)
  return rows.map((row) => row.id)
}

async function roomIsFreeNow(tx: Tx, roomId: number, from: string, to: string, excludeBookingId?: string) {
  const rows = await tx.execute<{ free: boolean }>(
    sql`select ${roomIsFree(from, to, excludeBookingId)} as free from rooms r where r.id = ${roomId}`,
  )
  return rows[0]?.free === true
}

/* ---------------------------------------------------------------------- */
/* Lazy hold expiry (no cron)                                              */
/* ---------------------------------------------------------------------- */

/**
 * Turn expired holds into cancelled bookings, with an audit row each. Called by anything
 * that is about to rely on a room being free, and by anything that touches a hold. The
 * exclusion constraint still counts an expired-but-unmarked hold, so it has to be
 * materialised before an insert on that room can succeed.
 */
export async function releaseExpiredHolds(tx: Tx, scope: { roomId: number } | { bookingId: string }) {
  const target = "roomId" in scope ? eq(bookings.roomId, scope.roomId) : eq(bookings.id, scope.bookingId)
  const released = await tx
    .update(bookings)
    .set({ status: "cancelled", updatedAt: sql`now()`, version: sql`${bookings.version} + 1` })
    .where(and(target, eq(bookings.status, "hold"), isNotNull(bookings.holdExpiresAt), lte(bookings.holdExpiresAt, sql`now()`)))
    .returning({ id: bookings.id, propertyId: bookings.propertyId })

  if (released.length > 0) {
    await tx.insert(bookingEvents).values(
      released.map((b) => ({
        bookingId: b.id,
        propertyId: b.propertyId,
        type: "cancelled",
        actor: "system",
        payload: { from: "hold", to: "cancelled", reason: "hold_expired" },
      })),
    )
  }
  return released.map((b) => b.id)
}

/* ---------------------------------------------------------------------- */
/* Placing and moving stays                                                */
/* ---------------------------------------------------------------------- */

export interface NewStay {
  propertyId: number
  roomTypeId: number
  guestId: number
  channelId: number
  externalRef: string | null
  checkIn: string
  checkOut: string
  status: "hold" | "confirmed"
  holdTtlMinutes: number
  adults: number
  children: number
  rateCents: number
  currency: string
  notes: string | null
}

/**
 * Insert a booking into the first room of the category that is genuinely free, or return
 * null if there is none.
 *
 * Why a loop over rooms and not "SELECT ... FOR UPDATE a free room": there is no free-room
 * row to lock. The thing two requests fight over is the ABSENCE of an overlapping booking,
 * and FOR UPDATE can only lock rows that exist. So we lock the room itself (advisory),
 * re-check under the lock, and let the insert (backed by the constraint) be the arbiter.
 */
export async function placeNewStay(tx: Tx, stay: NewStay): Promise<Booking | null> {
  const candidates = await freeRoomIds(tx, {
    propertyId: stay.propertyId,
    roomTypeId: stay.roomTypeId,
    from: stay.checkIn,
    to: stay.checkOut,
  })

  for (const roomId of candidates) {
    await lockRoom(tx, roomId)
    await releaseExpiredHolds(tx, { roomId })
    if (!(await roomIsFreeNow(tx, roomId, stay.checkIn, stay.checkOut))) continue // someone got it first

    try {
      // Savepoint: a constraint violation must not poison the outer transaction.
      return await tx.transaction(async (sp) => {
        const [row] = await sp
          .insert(bookings)
          .values({
            propertyId: stay.propertyId,
            roomId,
            roomTypeId: stay.roomTypeId,
            guestId: stay.guestId,
            channelId: stay.channelId,
            externalRef: stay.externalRef,
            checkIn: stay.checkIn,
            checkOut: stay.checkOut,
            status: stay.status,
            adults: stay.adults,
            children: stay.children,
            rateCents: stay.rateCents,
            currency: stay.currency,
            holdExpiresAt:
              stay.status === "hold" ? sql`now() + make_interval(mins => ${stay.holdTtlMinutes})` : null,
            notes: stay.notes,
          })
          .returning()
        return row!
      })
    } catch (error) {
      if (isExclusionViolation(error)) continue // belt and braces: some writer skipped the lock
      throw error
    }
  }
  return null
}

/**
 * Change dates and/or category of an existing booking. Prefers to keep the current room.
 * Returns the updated row, or null if no room can take the new stay (booking untouched).
 */
export async function moveStay(
  tx: Tx,
  booking: Booking,
  to: { roomTypeId: number; checkIn: string; checkOut: string; rateCents: number },
): Promise<Booking | null> {
  const free = await freeRoomIds(tx, {
    propertyId: booking.propertyId,
    roomTypeId: to.roomTypeId,
    from: to.checkIn,
    to: to.checkOut,
    excludeBookingId: booking.id,
  })
  // Keep the guest in their room when we can. That one room is tried first even if a lower
  // id exists, which is the only place locks are not strictly ascending; the rare deadlock
  // that can cause is detected by Postgres and rerun by runInTransaction.
  const candidates = [...free].sort((a, b) => Number(b === booking.roomId) - Number(a === booking.roomId) || a - b)
  for (const roomId of candidates) {
    await lockRoom(tx, roomId)
    if (!(await roomIsFreeNow(tx, roomId, to.checkIn, to.checkOut, booking.id))) continue
    try {
      return await tx.transaction(async (sp) => {
        const [row] = await sp
          .update(bookings)
          .set({
            roomId,
            roomTypeId: to.roomTypeId,
            checkIn: to.checkIn,
            checkOut: to.checkOut,
            rateCents: to.rateCents,
            updatedAt: sql`now()`,
            version: sql`${bookings.version} + 1`,
          })
          .where(eq(bookings.id, booking.id))
          .returning()
        return row!
      })
    } catch (error) {
      if (isExclusionViolation(error)) continue
      throw error
    }
  }
  return null
}
