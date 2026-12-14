import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import type { NestFastifyApplication } from "@nestjs/platform-fastify"
import { createDatabase } from "@pms/db"
import { MAX_BOOKING_HORIZON_DAYS, MAX_STAY_NIGHTS } from "@pms/contracts"
import { SUITE, boot, day, dbUp, reseed, url, walkIn } from "./harness"

let app: NestFastifyApplication
const { db: _unused, client: sqlClient } = dbUp ? createDatabase(url, { max: 2 }) : ({} as any)

const post = (path: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url: path, payload: payload as object, headers })
const get = (path: string) => app.inject({ method: "GET", url: path })
const json = (res: { body: string }) => JSON.parse(res.body)

beforeAll(async () => {
  if (dbUp) app = await boot()
})
afterAll(async () => {
  await app?.close()
  await sqlClient?.end()
})
beforeEach(async () => {
  if (dbUp) await reseed()
})

/** Book every suite for [from, to) and return the bookings. */
async function fillSuites(from: string, to: string) {
  const out = []
  for (let i = 0; i < 4; i++) out.push(json(await post("/api/bookings", walkIn({ checkIn: from, checkOut: to }))))
  return out
}

describe.skipIf(!dbUp)("booking engine", () => {
  it("#1 an overlapping stay on a full category is 409 room_unavailable, never 500", async () => {
    await fillSuites(day(100), day(103))
    const res = await post("/api/bookings", walkIn({ checkIn: day(101), checkOut: day(102) }))
    expect(res.statusCode).toBe(409)
    expect(json(res).error).toBe("room_unavailable")
  })

  it("#2 concurrent requests: exactly as many confirmed as there are rooms, rest 409, no 500", async () => {
    const results = await Promise.all(Array.from({ length: 14 }, () => post("/api/bookings", walkIn())))
    const codes = results.map((r) => r.statusCode)
    expect(codes.filter((c) => c === 201)).toHaveLength(4)
    expect(codes.filter((c) => c === 409)).toHaveLength(10)
    expect(codes.filter((c) => c >= 500)).toHaveLength(0)
    const rooms = results.filter((r) => r.statusCode === 201).map((r) => json(r).roomId)
    expect(new Set(rooms).size).toBe(4)
  })

  it("#8 same-day turnaround is allowed", async () => {
    await fillSuites(day(100), day(102))
    const res = await post("/api/bookings", walkIn({ checkIn: day(102), checkOut: day(104) }))
    expect(res.statusCode).toBe(201)
  })

  it("#9 inverted, zero-night and past dates are 422 with field errors", async () => {
    for (const [checkIn, checkOut, field] of [
      [day(6), day(4), "checkOut"],
      [day(7), day(7), "checkOut"],
      [day(-1), day(2), "checkIn"],
    ] as const) {
      const res = await post("/api/bookings", walkIn({ checkIn, checkOut }))
      expect(res.statusCode).toBe(422)
      expect(json(res).details.map((d: { path: string }) => d.path)).toContain(field)
    }
    expect((await post("/api/bookings", walkIn({ checkIn: "2026-02-31" }))).statusCode).toBe(422)
  })

  it("#10 MAX_STAY_NIGHTS and MAX_BOOKING_HORIZON_DAYS are enforced at the boundary", async () => {
    const ok = await post("/api/bookings", walkIn({ checkIn: day(10), checkOut: day(10 + MAX_STAY_NIGHTS) }))
    expect(ok.statusCode).toBe(201)
    const tooLong = await post("/api/bookings", walkIn({ checkIn: day(50), checkOut: day(51 + MAX_STAY_NIGHTS) }))
    expect(tooLong.statusCode).toBe(422)
    const edge = await post("/api/bookings", walkIn({ checkIn: day(MAX_BOOKING_HORIZON_DAYS), checkOut: day(MAX_BOOKING_HORIZON_DAYS + 1) }))
    expect(edge.statusCode).toBe(201)
    const beyond = await post("/api/bookings", walkIn({ checkIn: day(MAX_BOOKING_HORIZON_DAYS + 1), checkOut: day(MAX_BOOKING_HORIZON_DAYS + 2) }))
    expect(beyond.statusCode).toBe(422)
  })

  it("#11 confirming an expired hold is 409 and the room is released", async () => {
    await fillSuites(day(100), day(102)).then(async (all) => {
      // turn one of them into a hold, then expire it
      await sqlClient`update bookings set status = 'hold', hold_expires_at = now() - interval '1 minute' where id = ${all[0].id}`
    })
    const [held] = await sqlClient`select id from bookings where status = 'hold' and check_in = ${day(100)}`
    // before anything touches it, the endpoint already treats the expired hold as free
    const avail = json(await get(`/api/availability?roomTypeId=${SUITE}&from=${day(100)}&to=${day(101)}`))
    expect(avail[0].available).toBe(1)

    const res = await post(`/api/bookings/${held!.id}/confirm`, {})
    expect(res.statusCode).toBe(409)
    expect(json(res).error).toBe("hold_expired")
    const [after] = await sqlClient`select status from bookings where id = ${held!.id}`
    expect(after!.status).toBe("cancelled") // the release survived the 409
    // and the engine can sell that room again
    expect((await post("/api/bookings", walkIn({ checkIn: day(100), checkOut: day(102) }))).statusCode).toBe(201)
  })

  it("#11b the engine sells a room whose hold expired, with no cron and no prior touch", async () => {
    const all = await fillSuites(day(100), day(102))
    await sqlClient`update bookings set status = 'hold', hold_expires_at = now() - interval '1 second' where id = ${all[0].id}`
    expect((await post("/api/bookings", walkIn())).statusCode).toBe(201)
    const events = json(await get(`/api/bookings/${all[0].id}/events`))
    expect(events.at(-1)).toMatchObject({ type: "cancelled", actor: "system" })
  })

  it("#12 double cancel / double check-in never corrupt state or the audit trail", async () => {
    const b = json(await post("/api/bookings", walkIn()))
    const first = await post(`/api/bookings/${b.id}/cancel`, {})
    const second = await post(`/api/bookings/${b.id}/cancel`, {})
    expect(first.statusCode).toBe(200)
    expect([200, 409]).toContain(second.statusCode)
    const events = json(await get(`/api/bookings/${b.id}/events`))
    expect(events.filter((e: { type: string }) => e.type === "cancelled")).toHaveLength(1)

    const c = json(await post("/api/bookings", walkIn()))
    const results = await Promise.all([1, 2, 3].map(() => post(`/api/bookings/${c.id}/check-in`, {})))
    expect(results.every((r) => [200, 409].includes(r.statusCode))).toBe(true)
    const cEvents = json(await get(`/api/bookings/${c.id}/events`))
    expect(cEvents.filter((e: { type: string }) => e.type === "checked_in")).toHaveLength(1)
  })

  it("#13 illegal transitions are 409 and list the allowed ones", async () => {
    const b = json(await post("/api/bookings", walkIn()))
    const res = await post(`/api/bookings/${b.id}/check-out`, {})
    expect(res.statusCode).toBe(409)
    expect(json(res).details.allowed).toEqual(["checked_in", "cancelled", "no_show"])
    await post(`/api/bookings/${b.id}/cancel`, {})
    const again = await post(`/api/bookings/${b.id}/check-in`, {})
    expect(again.statusCode).toBe(409)
    expect(json(again).details.allowed).toEqual([])
    expect((await post(`/api/bookings/${b.id}/explode`, {})).statusCode).toBe(404)
    expect((await post(`/api/bookings/not-a-uuid/cancel`, {})).statusCode).toBe(404)
  })

  it("#14 the same guest arriving twice is one guest row (email case and phone format ignored)", async () => {
    const a = json(await post("/api/bookings", walkIn({ guest: { name: "Dee", email: "Dee@Example.com", phone: "+91 98450 77777" } })))
    const b = json(await post("/api/bookings", walkIn({ guest: { name: "Dee K", email: "dee@example.com" } })))
    const c = json(await post("/api/bookings", walkIn({ guest: { name: "D", phone: "+919845077777" } })))
    expect(new Set([a.guestId, b.guestId, c.guestId]).size).toBe(1)
    const parallel = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        post("/api/bookings", walkIn({ checkIn: day(150 + i), checkOut: day(151 + i), guest: { name: "Racer", email: "racer@example.com" } })),
      ),
    )
    expect(parallel.map((r) => r.statusCode)).toEqual([201, 201, 201, 201])
    expect(new Set(parallel.map((r) => json(r).guestId)).size).toBe(1)
  })

  it("#15 booking vs maintenance block is refused in both directions", async () => {
    const rooms = json(await get("/api/rooms")).rooms.filter((r: { roomTypeId: number }) => r.roomTypeId === SUITE)
    const block = await post("/api/room-blocks", { roomId: rooms[3].id, startsOn: day(200), endsOn: day(203), reason: "Repaint" })
    expect(block.statusCode).toBe(201)
    // 3 suites left for those dates, the fourth walk-in is refused
    const results = await Promise.all(Array.from({ length: 6 }, () => post("/api/bookings", walkIn({ checkIn: day(200), checkOut: day(202) }))))
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(3)
    // block over a booked room
    const booked = json(results.find((r) => r.statusCode === 201)!)
    const clash = await post("/api/room-blocks", { roomId: booked.roomId, startsOn: day(201), endsOn: day(204), reason: "Leak" })
    expect(clash.statusCode).toBe(409)
    // block over a block
    expect((await post("/api/room-blocks", { roomId: rooms[3].id, startsOn: day(202), endsOn: day(205), reason: "x" })).statusCode).toBe(409)
    // touching is fine
    expect((await post("/api/room-blocks", { roomId: rooms[3].id, startsOn: day(203), endsOn: day(205), reason: "x" })).statusCode).toBe(201)
    expect((await post("/api/room-blocks", { roomId: 9999, startsOn: day(1), endsOn: day(2), reason: "x" })).statusCode).toBe(404)
    expect((await post("/api/room-blocks", { roomId: rooms[0].id, startsOn: day(5), endsOn: day(5), reason: "x" })).statusCode).toBe(422)
  })

  it("#15b a block racing a booking for the last free room: one wins, never both", async () => {
    const rooms = json(await get("/api/rooms")).rooms.filter((r: { roomTypeId: number }) => r.roomTypeId === SUITE)
    for (let i = 0; i < 3; i++) await post("/api/room-blocks", { roomId: rooms[i].id, startsOn: day(300), endsOn: day(302), reason: "hold back" })
    const [bk, bl] = await Promise.all([
      post("/api/bookings", walkIn({ checkIn: day(300), checkOut: day(302) })),
      post("/api/room-blocks", { roomId: rooms[3].id, startsOn: day(300), endsOn: day(302), reason: "race" }),
    ])
    // exactly one of them wins; the other is a clean 409
    expect([bk.statusCode, bl.statusCode].sort()).toEqual([201, 409])
  })

  it("#16 unknown roomTypeId is 404 with no detail", async () => {
    const res = await post("/api/bookings", walkIn({ roomTypeId: 999 }))
    expect(res.statusCode).toBe(404)
    expect(json(res).error).toBe("room_type_not_found")
    expect((await get(`/api/availability?roomTypeId=999&from=${day(1)}&to=${day(2)}`)).statusCode).toBe(404)
  })

  it("#18 a repeated Idempotency-Key returns the same booking, once, even when concurrent", async () => {
    const body = walkIn()
    const a = await post("/api/bookings", body, { "idempotency-key": "k-1" })
    const b = await post("/api/bookings", body, { "idempotency-key": "k-1" })
    expect(a.statusCode).toBe(201)
    expect(json(b).id).toBe(json(a).id)
    expect(json(b)).toEqual(json(a))
    const different = await post("/api/bookings", walkIn({ checkIn: day(120), checkOut: day(121) }), { "idempotency-key": "k-1" })
    expect(different.statusCode).toBe(422)

    const burst = await Promise.all(Array.from({ length: 6 }, () => post("/api/bookings", body, { "idempotency-key": "k-2" })))
    expect(new Set(burst.map((r) => json(r).id)).size).toBe(1)
    const [{ n }] = await sqlClient`select count(*)::int as n from idempotency_keys where key = 'k-2'`
    expect(n).toBe(1)
  })

  it("#19 availability and the engine agree (checkout day, blocks, expired holds, one room counted once)", async () => {
    const free = async (from: string, to: string) => json(await get(`/api/availability?roomTypeId=${SUITE}&from=${from}&to=${to}`))
    const b = json(await post("/api/bookings", walkIn({ checkIn: day(100), checkOut: day(102) })))
    let a = await free(day(99), day(103))
    expect(a.map((d: { available: number }) => d.available)).toEqual([4, 3, 3, 4]) // checkout day 102 is free
    const rooms = json(await get("/api/rooms")).rooms
    await post("/api/room-blocks", { roomId: rooms.find((r: { number: string }) => r.number === "304").id, startsOn: day(100), endsOn: day(101), reason: "x" })
    a = await free(day(100), day(101))
    expect(a[0].available).toBe(2)
    await sqlClient`update bookings set status = 'hold', hold_expires_at = now() - interval '1 minute' where id = ${b.id}`
    a = await free(day(100), day(101))
    expect(a[0].available).toBe(3)
    // advertised rooms are sellable: 3 available => exactly 3 sales
    const sales = await Promise.all(Array.from({ length: 5 }, () => post("/api/bookings", walkIn({ checkIn: day(100), checkOut: day(101) }))))
    expect(sales.filter((r) => r.statusCode === 201)).toHaveLength(3)
    expect((await free(day(100), day(101)))[0].available).toBe(0)
    expect((await get(`/api/availability?roomTypeId=${SUITE}&from=${day(5)}&to=${day(5)}`)).statusCode).toBe(422)
  })

  it("#20 every transition writes a booking_events row", async () => {
    const b = json(await post("/api/bookings", walkIn({ hold: true })))
    await post(`/api/bookings/${b.id}/confirm`, {})
    await post(`/api/bookings/${b.id}/check-in`, {})
    await post(`/api/bookings/${b.id}/check-out`, {})
    const types = json(await get(`/api/bookings/${b.id}/events`)).map((e: { type: string }) => e.type)
    expect(types).toEqual(["created", "confirmed", "checked_in", "checked_out"])
  })

  it("malformed JSON is a 4xx, not a 500", async () => {
    const res = await app.inject({ method: "POST", url: "/api/bookings", payload: "{nope", headers: { "content-type": "application/json" } })
    expect(res.statusCode).toBeLessThan(500)
  })
})
