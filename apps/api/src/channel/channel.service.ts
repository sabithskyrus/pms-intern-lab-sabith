import { Inject, Injectable } from "@nestjs/common"
import { and, asc, eq, sql } from "drizzle-orm"
import { HOLD_TTL_MINUTES, type ChannelEvent } from "@pms/contracts"
import type { Database } from "@pms/db"
import { bookingEvents, bookings, channelEvents, roomTypes } from "@pms/db"
import { canTransition, nightsBetween, stayIssues, todayIn, type StayIssue } from "@pms/domain"
import type { BookingStatus } from "@pms/contracts"
import { DomainError, ValidationError } from "../common/domain-error"
import { runInTransaction, type Tx } from "../common/tx"
import { DRIZZLE } from "../db.module"
import { BookingService, appendEvent } from "../bookings/booking.service"
import { findOrCreateGuest } from "../bookings/guests"
import { lockKeys, moveStay, placeNewStay } from "../bookings/inventory"

/** What the HTTP layer sends back. Bodies are exactly the contract in TASKS.md. */
export interface WebhookReply {
  status: number
  body: { status: string } | { error: string }
}

type Outcome =
  | { kind: "applied" }
  | { kind: "ignored"; reason: string }
  | { kind: "duplicate" }
  | { kind: "parked" }
  | { kind: "sold_out" }

interface Ctx {
  channelId: number
  channelCode: string
  propertyId: number
  currency: string
  today: string
}

const TERMINAL: string[] = ["cancelled", "no_show", "checked_out"]

@Injectable()
export class ChannelService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    @Inject(BookingService) private readonly bookingService: BookingService,
  ) {}

  /**
   * Apply one signed OTA event. Everything below happens in ONE transaction, so the
   * dedupe record, the booking, its audit rows and any replayed parked events become
   * visible together or not at all.
   */
  async ingest(channelCode: string, event: ChannelEvent): Promise<WebhookReply> {
    const outcome = await runInTransaction(this.db, async (tx) => {
      const channel = await this.bookingService.channelByCode(tx, channelCode)
      const property = await this.bookingService.property(tx)
      const ctx: Ctx = {
        channelId: channel.id,
        channelCode,
        propertyId: property.id,
        currency: property.currency,
        today: todayIn(property.timezone),
      }

      // 1. Claim the event id. The unique index (channel_id, event_id) makes this the single
      //    arbiter of "have we seen this?": a concurrent delivery of the same id blocks on
      //    this insert until we commit, then finds the row and reports a duplicate.
      const claimed = await tx
        .insert(channelEvents)
        .values({ channelId: ctx.channelId, eventId: event.event_id, eventType: event.event_type, payload: event })
        .onConflictDoNothing()
        .returning({ id: channelEvents.id })

      if (claimed.length === 0) return this.describeSeen(tx, ctx, event.event_id)
      const rowId = claimed[0]!.id

      // 2. Serialise everything about one reservation, so "create" and an early "cancel"
      //    cannot both conclude the other has not happened yet.
      await lockKeys(tx, [`reservation:${ctx.channelId}:${event.payload.external_ref}`])

      const outcome = await this.apply(tx, ctx, event)
      await this.record(tx, ctx, rowId, outcome, event)

      // 3. A booking now exists: replay anything that arrived early, in arrival order.
      if (outcome.kind === "applied" && event.event_type === "reservation.created") {
        await this.replayParked(tx, ctx, event.payload.external_ref, rowId)
      }
      return outcome
    })
    return toReply(outcome)
  }

  /* -------------------------------------------------------------------- */

  private async describeSeen(tx: Tx, ctx: Ctx, eventId: string): Promise<Outcome> {
    const [seen] = await tx
      .select({ status: channelEvents.status })
      .from(channelEvents)
      .where(and(eq(channelEvents.channelId, ctx.channelId), eq(channelEvents.eventId, eventId)))
    // A retry of an event that was refused gets the same refusal back, not a cheerful "duplicate".
    if (seen?.status === "rejected") return { kind: "sold_out" }
    if (seen?.status === "pending") return { kind: "parked" }
    return { kind: "duplicate" }
  }

  private async record(tx: Tx, ctx: Ctx, rowId: number, outcome: Outcome, event: ChannelEvent) {
    const base = { processedAt: sql`now()` }
    switch (outcome.kind) {
      case "applied":
        return void (await tx.update(channelEvents).set({ ...base, status: "processed" }).where(eq(channelEvents.id, rowId)))
      case "ignored":
        return void (await tx
          .update(channelEvents)
          .set({ ...base, status: "processed", error: `ignored: ${outcome.reason}` })
          .where(eq(channelEvents.id, rowId)))
      case "duplicate":
        return void (await tx.update(channelEvents).set({ ...base, status: "duplicate" }).where(eq(channelEvents.id, rowId)))
      case "sold_out": {
        await tx
          .update(channelEvents)
          .set({ ...base, status: "rejected", error: "sold_out" })
          .where(eq(channelEvents.id, rowId))
        // A refused reservation changes nothing, but the refusal itself is audit-worthy.
        await tx.insert(bookingEvents).values({
          bookingId: null,
          propertyId: ctx.propertyId,
          type: "rejected",
          actor: "channel",
          payload: { reason: "sold_out", eventId: event.event_id, externalRef: event.payload.external_ref },
        })
        return
      }
      case "parked":
        return // stays 'pending' until its booking exists
    }
  }

  /** Apply parked events for this reservation, oldest first. Each ends processed or rejected. */
  private async replayParked(tx: Tx, ctx: Ctx, externalRef: string, exceptRowId: number) {
    const parked = await tx
      .select()
      .from(channelEvents)
      .where(
        and(
          eq(channelEvents.channelId, ctx.channelId),
          eq(channelEvents.status, "pending"),
          sql`${channelEvents.payload} -> 'payload' ->> 'external_ref' = ${externalRef}`,
          sql`${channelEvents.id} <> ${exceptRowId}`,
        ),
      )
      .orderBy(asc(channelEvents.id))

    for (const row of parked) {
      const event = row.payload as ChannelEvent
      const outcome = await this.apply(tx, ctx, event)
      // A parked event that cannot be applied now is final; it must not stay 'pending' forever.
      await this.record(tx, ctx, row.id, outcome.kind === "parked" ? { kind: "ignored", reason: "no booking" } : outcome, event)
    }
  }

  /* -------------------------------------------------------------------- */
  /* One event against the current state                                   */
  /* -------------------------------------------------------------------- */

  private async apply(tx: Tx, ctx: Ctx, event: ChannelEvent): Promise<Outcome> {
    const ref = event.payload.external_ref
    const existing = await this.bookingService.lockBooking(
      tx,
      and(eq(bookings.channelId, ctx.channelId), eq(bookings.externalRef, ref))!,
    )

    switch (event.event_type) {
      case "reservation.created":
        return existing ? { kind: "duplicate" } : this.create(tx, ctx, event)

      case "reservation.cancelled": {
        if (!existing) return { kind: "parked" }
        const status = existing.status as BookingStatus
        if (status === "cancelled") return { kind: "ignored", reason: "already cancelled" }
        if (!canTransition(status, "cancelled")) return { kind: "ignored", reason: `booking is ${status}` }
        await this.bookingService.applyTransition(tx, existing, "cancelled", "cancelled", `channel:${ctx.channelCode}`, "cancelled by channel")
        return { kind: "applied" }
      }

      case "reservation.modified": {
        if (!existing) return { kind: "parked" }
        // A modification can never resurrect or rewrite a finished booking, and in-house
        // stays are the front desk's to change.
        if (existing.status !== "hold" && existing.status !== "confirmed") {
          return { kind: "ignored", reason: `booking is ${existing.status}` }
        }
        return this.modify(tx, ctx, existing, event)
      }
    }
  }

  private async resolveType(tx: Tx, ctx: Ctx, code: string) {
    const [type] = await tx
      .select()
      .from(roomTypes)
      .where(and(eq(roomTypes.propertyId, ctx.propertyId), eq(roomTypes.code, code)))
    if (!type) throw new DomainError("room_type_not_found", `Unknown room category '${code}'`, 404)
    return type
  }

  private checkStay(ctx: Ctx, p: ChannelEvent["payload"]) {
    const issues: StayIssue[] = stayIssues({ checkIn: p.check_in, checkOut: p.check_out }, ctx.today, {
      checkIn: "payload.check_in",
      checkOut: "payload.check_out",
    })
    if (issues.length) throw new ValidationError(issues)
  }

  private async create(tx: Tx, ctx: Ctx, event: ChannelEvent): Promise<Outcome> {
    const p = event.payload
    this.checkStay(ctx, p)
    const type = await this.resolveType(tx, ctx, p.room_type_code)
    const guest = await findOrCreateGuest(tx, p.guest)

    const booking = await placeNewStay(tx, {
      propertyId: ctx.propertyId,
      roomTypeId: type.id,
      guestId: guest.id,
      channelId: ctx.channelId,
      externalRef: p.external_ref,
      checkIn: p.check_in,
      checkOut: p.check_out,
      status: p.hold ? "hold" : "confirmed",
      holdTtlMinutes: HOLD_TTL_MINUTES,
      adults: p.adults ?? 1,
      children: p.children ?? 0,
      rateCents: type.baseRateCents * nightsBetween(p.check_in, p.check_out),
      currency: ctx.currency,
      notes: null,
    })
    if (!booking) return { kind: "sold_out" }

    await appendEvent(tx, booking, "created", `channel:${ctx.channelCode}`, {
      status: booking.status,
      roomId: booking.roomId,
      eventId: event.event_id,
      externalRef: p.external_ref,
    })
    return { kind: "applied" }
  }

  private async modify(tx: Tx, ctx: Ctx, existing: typeof bookings.$inferSelect, event: ChannelEvent): Promise<Outcome> {
    const p = event.payload
    const type = await this.resolveType(tx, ctx, p.room_type_code)
    const unchanged =
      type.id === existing.roomTypeId && p.check_in === existing.checkIn && p.check_out === existing.checkOut
    if (unchanged) return { kind: "ignored", reason: "nothing changed" }

    // A booking keeps its original check-in even if that day has since passed, but any date
    // the OTA moves to must satisfy the same rules as a new stay.
    const datesMoved = p.check_in !== existing.checkIn || p.check_out !== existing.checkOut
    if (datesMoved) this.checkStay(ctx, p)

    const moved = await moveStay(tx, existing, {
      roomTypeId: type.id,
      checkIn: p.check_in,
      checkOut: p.check_out,
      rateCents: type.baseRateCents * nightsBetween(p.check_in, p.check_out),
    })
    if (!moved) return { kind: "sold_out" }

    await appendEvent(tx, moved, "modified", `channel:${ctx.channelCode}`, {
      eventId: event.event_id,
      from: { checkIn: existing.checkIn, checkOut: existing.checkOut, roomId: existing.roomId },
      to: { checkIn: moved.checkIn, checkOut: moved.checkOut, roomId: moved.roomId },
    })
    return { kind: "applied" }
  }
}

function toReply(outcome: Outcome): WebhookReply {
  switch (outcome.kind) {
    case "applied":
      return { status: 200, body: { status: "applied" } }
    case "ignored":
      return { status: 200, body: { status: "ignored" } }
    case "duplicate":
      return { status: 200, body: { status: "duplicate" } }
    case "parked":
      return { status: 202, body: { status: "parked" } }
    case "sold_out":
      return { status: 409, body: { error: "sold_out" } }
  }
}
