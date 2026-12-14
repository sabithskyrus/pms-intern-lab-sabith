import { Inject, Injectable } from "@nestjs/common"
import { eq, sql } from "drizzle-orm"
import type { Database } from "@pms/db"
import { roomTypes } from "@pms/db"
import { DomainError } from "../common/domain-error"
import { DRIZZLE } from "../db.module"
import { roomIsFree } from "./inventory"

export interface DayAvailability {
  date: string
  total: number
  available: number
}

@Injectable()
export class AvailabilityService {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  /**
   * Rooms of a category that are free on each night in [from, to).
   *
   * Uses `roomIsFree`, the very predicate the booking engine uses to pick a room, so the
   * endpoint cannot advertise a room the engine would refuse (blocked, out of order, held
   * by an unexpired hold) or hide one it would sell (checkout day, expired hold). A room
   * that is both booked and blocked is one room, not two, because the count is over rooms.
   *
   * These are per-night counts. Nothing here promises that the SAME room is free for all
   * nights of a multi-night stay; only the booking engine decides that.
   */
  async forRange(roomTypeId: number, from: string, to: string): Promise<DayAvailability[]> {
    const [type] = await this.db
      .select({ id: roomTypes.id })
      .from(roomTypes)
      .where(eq(roomTypes.id, roomTypeId))
    if (!type) throw new DomainError("room_type_not_found", "Room category not found", 404)

    const rows = await this.db.execute<{ date: string; total: number; available: number }>(sql`
      select
        to_char(n.night, 'YYYY-MM-DD') as date,
        (select count(*) from rooms r
          where r.room_type_id = ${roomTypeId} and r.status = 'in_service')::int as total,
        (select count(*) from rooms r
          where r.room_type_id = ${roomTypeId} and ${roomIsFree(sql`n.night`, sql`(n.night + 1)`)})::int as available
      from (select d::date as night
            from generate_series(${from}::date, ${to}::date - 1, interval '1 day') d) n
      order by n.night`)

    return rows.map((r) => ({ date: r.date, total: r.total, available: r.available }))
  }
}
