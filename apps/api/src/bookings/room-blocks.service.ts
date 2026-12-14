import { Inject, Injectable } from "@nestjs/common"
import { eq, sql } from "drizzle-orm"
import type { CreateBlockInput } from "@pms/contracts"
import type { Database } from "@pms/db"
import { roomBlocks, rooms } from "@pms/db"
import { DomainError } from "../common/domain-error"
import { isExclusionViolation } from "../common/pg-errors"
import { runInTransaction } from "../common/tx"
import { DRIZZLE } from "../db.module"
import { lockRoom, releaseExpiredHolds } from "./inventory"

@Injectable()
export class RoomBlocksService {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  /**
   * A block and a booking live in different tables, so no exclusion constraint can stop
   * a block landing on a booked room (or the reverse). Both writers therefore take the same
   * per-room lock (see inventory.ts), and each checks the other table while holding it.
   * room_blocks_no_overlap still guards block-vs-block.
   */
  async create(input: CreateBlockInput) {
    return runInTransaction(this.db, async (tx) => {
      const [room] = await tx.select({ id: rooms.id }).from(rooms).where(eq(rooms.id, input.roomId))
      if (!room) throw new DomainError("room_not_found", "Room not found", 404)

      await lockRoom(tx, room.id)
      await releaseExpiredHolds(tx, { roomId: room.id })

      const clashing = await tx.execute<{ id: string; status: string; check_in: string; check_out: string }>(sql`
        select b.id, b.status, b.check_in::text, b.check_out::text
        from bookings b
        where b.room_id = ${room.id}
          and b.status in ('hold', 'confirmed', 'checked_in')
          and daterange(b.check_in, b.check_out, '[)') && daterange(${input.startsOn}::date, ${input.endsOn}::date, '[)')`)
      if (clashing.length > 0) {
        throw new DomainError("room_unavailable", "The room has a stay in those dates", 409, {
          bookings: clashing.map((b) => ({ id: b.id, status: b.status, checkIn: b.check_in, checkOut: b.check_out })),
        })
      }

      try {
        const [block] = await tx
          .insert(roomBlocks)
          .values({ roomId: room.id, startsOn: input.startsOn, endsOn: input.endsOn, reason: input.reason, createdBy: "front-desk" })
          .returning()
        return block!
      } catch (error) {
        if (isExclusionViolation(error)) {
          throw new DomainError("room_blocked", "The room is already blocked in those dates", 409)
        }
        throw error
      }
    })
  }
}
