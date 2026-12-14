import { createHash } from "node:crypto"
import { Inject, Injectable } from "@nestjs/common"
import { and, desc, eq, sql } from "drizzle-orm"
import {
  HOLD_TTL_MINUTES,
  bookingAction,
  type BookingAction,
  type BookingEventType,
  type BookingStatus,
  type CreateBookingInput,
} from "@pms/contracts"
import type { Database } from "@pms/db"
import { bookingEvents, bookings, channels, guests, idempotencyKeys, properties, roomTypes, rooms } from "@pms/db"
import { allowedTransitions, canTransition, nightsBetween, stayIssues, todayIn } from "@pms/domain"
import { DomainError, ValidationError } from "../common/domain-error"
import { runInTransaction, type Tx } from "../common/tx"
import { DRIZZLE } from "../db.module"
import { findOrCreateGuest } from "./guests"
import { lockKeys, placeNewStay, releaseExpiredHolds } from "./inventory"

type Booking = typeof bookings.$inferSelect
type Executor = Pick<Database, "select">

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Front-desk action -> the status it moves a booking to, and the audit event it writes. */
const ACTIONS: Record<BookingAction, { to: BookingStatus; event: BookingEventType }> = {
  confirm: { to: "confirmed", event: "confirmed" },
  cancel: { to: "cancelled", event: "cancelled" },
  "check-in": { to: "checked_in", event: "checked_in" },
  "check-out": { to: "checked_out", event: "checked_out" },
  "no-show": { to: "no_show", event: "no_show" },
}

export const illegalTransition = (from: BookingStatus, to: BookingStatus) =>
  new DomainError("illegal_transition", `Cannot move a ${from} booking to ${to}`, 409, {
    from,
    to,
    allowed: allowedTransitions[from],
  })

@Injectable()
export class BookingService {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  /* -------------------------------------------------------------------- */
  /* Create                                                                */
  /* -------------------------------------------------------------------- */

  /**
   * One transaction: idempotency check, validation, guest, room, booking, audit row and
   * the idempotency record commit together or not at all. A crash can therefore never
   * leave a booking without its `created` event, or a key without its booking.
   */
  async createBooking(input: CreateBookingInput, idempotencyKey?: string) {
    if (idempotencyKey !== undefined && (idempotencyKey.length < 1 || idempotencyKey.length > 200)) {
      throw new ValidationError([{ path: "Idempotency-Key", message: "must be 1-200 characters" }])
    }
    const requestHash = createHash("sha256").update(JSON.stringify(input)).digest("hex")

    return runInTransaction(this.db, async (tx) => {
      if (idempotencyKey) {
        // Same key in flight twice: the second waits here until the first commits, then replays.
        await lockKeys(tx, [`idempotency:${idempotencyKey}`])
        const [seen] = await tx.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, idempotencyKey))
        if (seen) {
          if (seen.scope !== SCOPE_CREATE || seen.requestHash !== requestHash) {
            throw new DomainError(
              "idempotency_key_reuse",
              "This Idempotency-Key was already used for a different request",
              422,
            )
          }
          return seen.responseBody as Awaited<ReturnType<BookingService["viewOf"]>>
        }
      }

      const property = await this.property(tx)
      const issues = stayIssues(input, todayIn(property.timezone))
      if (issues.length) throw new ValidationError(issues)

      // Unknown id, or one that belongs to another property: the same 404, nothing leaked.
      const [type] = await tx
        .select()
        .from(roomTypes)
        .where(and(eq(roomTypes.id, input.roomTypeId), eq(roomTypes.propertyId, property.id)))
      if (!type) throw new DomainError("room_type_not_found", "Room category not found", 404)

      const channel = await this.channelByCode(tx, input.source === "walkin" ? "walkin" : "direct")
      const guest = await findOrCreateGuest(tx, input.guest)

      const booking = await placeNewStay(tx, {
        propertyId: property.id,
        roomTypeId: type.id,
        guestId: guest.id,
        channelId: channel.id,
        externalRef: null,
        checkIn: input.checkIn,
        checkOut: input.checkOut,
        status: input.hold ? "hold" : "confirmed",
        holdTtlMinutes: HOLD_TTL_MINUTES,
        adults: input.adults,
        children: input.children,
        rateCents: type.baseRateCents * nightsBetween(input.checkIn, input.checkOut),
        currency: property.currency,
        notes: input.notes ?? null,
      })
      if (!booking) {
        throw new DomainError("room_unavailable", "No room of that category is free for those dates", 409, {
          reason: "sold_out",
          roomTypeId: type.id,
        })
      }

      await appendEvent(tx, booking, "created", input.source === "walkin" ? "front-desk" : "channel", {
        status: booking.status,
        roomId: booking.roomId,
      })

      const view = await this.viewOf(tx, booking.id)
      if (idempotencyKey) {
        await tx.insert(idempotencyKeys).values({
          key: idempotencyKey,
          scope: SCOPE_CREATE,
          requestHash,
          responseStatus: 201,
          // JSON round-trip so a replay returns exactly what the first caller received.
          responseBody: JSON.parse(JSON.stringify(view)),
        })
      }
      return view
    })
  }

  /* -------------------------------------------------------------------- */
  /* Front-desk actions                                                    */
  /* -------------------------------------------------------------------- */

  async act(id: string, rawAction: string, reason?: string) {
    const action = bookingAction.safeParse(rawAction)
    if (!action.success) throw new DomainError("unknown_action", `Unknown booking action '${rawAction}'`, 404)
    if (!UUID.test(id)) throw new DomainError("not_found", "Booking not found", 404)
    const { to, event } = ACTIONS[action.data]

    // Business refusals are returned, not thrown, so that side effects which must survive
    // them (releasing an expired hold) commit before the 409 is raised.
    const outcome = await runInTransaction(this.db, async (tx): Promise<{ error?: DomainError }> => {
      const current = await this.lockBooking(tx, eq(bookings.id, id))
      if (!current) return { error: new DomainError("not_found", "Booking not found", 404) }

      const wasExpired = (await releaseExpiredHolds(tx, { bookingId: id })).length > 0
      if (wasExpired) {
        if (to === "cancelled") return {} // the hold already lapsed: cancelling is a no-op success
        return {
          error: new DomainError("hold_expired", "The hold has expired and the room was released", 409, {
            from: "hold",
            to,
            allowed: [],
          }),
        }
      }

      if (current.status === to) return {} // repeat of an action already applied: idempotent no-op
      if (!canTransition(current.status as BookingStatus, to)) {
        return { error: illegalTransition(current.status as BookingStatus, to) }
      }
      await this.applyTransition(tx, current, to, event, "front-desk", reason)
      return {}
    })

    if (outcome.error) throw outcome.error
    return this.viewOf(this.db, id)
  }

  /**
   * Move a locked booking row to a new status and append the audit row, in the caller's
   * transaction. The caller has already checked `canTransition`.
   */
  async applyTransition(
    tx: Tx,
    booking: Booking,
    to: BookingStatus,
    event: BookingEventType,
    actor: string,
    reason?: string,
  ) {
    await tx
      .update(bookings)
      .set({
        status: to,
        updatedAt: sql`now()`,
        version: sql`${bookings.version} + 1`,
        ...(booking.status === "hold" ? { holdExpiresAt: null } : {}),
      })
      .where(eq(bookings.id, booking.id))
    await appendEvent(tx, booking, event, actor, { from: booking.status, to, ...(reason ? { reason } : {}) })
  }

  /** SELECT ... FOR UPDATE on a booking that exists: a row lock IS the right tool here. */
  async lockBooking(tx: Tx, where: ReturnType<typeof eq>) {
    const [row] = await tx.select().from(bookings).where(where).for("update")
    return row ?? null
  }

  /* -------------------------------------------------------------------- */
  /* Reads                                                                 */
  /* -------------------------------------------------------------------- */

  async list(filters: { from?: string; to?: string; status?: string }) {
    const where = []
    if (filters.status) where.push(eq(bookings.status, filters.status))
    if (filters.from && filters.to) {
      where.push(
        sql`daterange(${bookings.checkIn}, ${bookings.checkOut}, '[)')
            && daterange(${filters.from}::date, ${filters.to}::date, '[)')`,
      )
    }

    const rows = await this.db
      .select({
        booking: bookings,
        guestName: guests.name,
        roomNumber: rooms.number,
        roomTypeCode: roomTypes.code,
        channelCode: channels.code,
      })
      .from(bookings)
      .innerJoin(guests, eq(guests.id, bookings.guestId))
      .leftJoin(rooms, eq(rooms.id, bookings.roomId))
      .innerJoin(roomTypes, eq(roomTypes.id, bookings.roomTypeId))
      .innerJoin(channels, eq(channels.id, bookings.channelId))
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(bookings.checkIn))
      .limit(500)

    return rows.map((r) => ({
      ...r.booking,
      guestName: r.guestName,
      roomNumber: r.roomNumber,
      roomTypeCode: r.roomTypeCode,
      channelCode: r.channelCode,
    }))
  }

  async getById(id: string) {
    if (!UUID.test(id)) throw new DomainError("not_found", "Booking not found", 404)
    return this.viewOf(this.db, id)
  }

  async viewOf(executor: Executor, id: string) {
    const [row] = await executor
      .select({
        booking: bookings,
        guestName: guests.name,
        roomNumber: rooms.number,
        roomTypeCode: roomTypes.code,
        channelCode: channels.code,
      })
      .from(bookings)
      .innerJoin(guests, eq(guests.id, bookings.guestId))
      .leftJoin(rooms, eq(rooms.id, bookings.roomId))
      .innerJoin(roomTypes, eq(roomTypes.id, bookings.roomTypeId))
      .innerJoin(channels, eq(channels.id, bookings.channelId))
      .where(eq(bookings.id, id))

    if (!row) throw new DomainError("not_found", "Booking not found", 404)
    return {
      ...row.booking,
      guestName: row.guestName,
      roomNumber: row.roomNumber,
      roomTypeCode: row.roomTypeCode,
      channelCode: row.channelCode,
    }
  }

  async eventsFor(bookingId: string) {
    if (!UUID.test(bookingId)) return []
    return this.db
      .select()
      .from(bookingEvents)
      .where(eq(bookingEvents.bookingId, bookingId))
      .orderBy(bookingEvents.id)
  }

  /* -------------------------------------------------------------------- */
  /* Shared lookups                                                        */
  /* -------------------------------------------------------------------- */

  async property(executor: Executor) {
    const [row] = await executor.select().from(properties).limit(1)
    if (!row) throw new DomainError("property_missing", "No property configured", 500)
    return row
  }

  async channelByCode(executor: Executor, code: string) {
    const [row] = await executor.select().from(channels).where(eq(channels.code, code))
    if (!row) throw new DomainError("channel_unknown", `Channel '${code}' is not configured`, 404)
    return row
  }
}

const SCOPE_CREATE = "bookings.create"

export async function appendEvent(
  tx: Tx,
  booking: { id: string; propertyId: number },
  type: BookingEventType,
  actor: string,
  payload: Record<string, unknown>,
) {
  await tx.insert(bookingEvents).values({ bookingId: booking.id, propertyId: booking.propertyId, type, actor, payload })
}
