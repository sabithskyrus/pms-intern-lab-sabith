import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import type { NestFastifyApplication } from "@nestjs/platform-fastify"
import { createDatabase } from "@pms/db"
import { SUITE, boot, dbUp, day, otaEvent, reseed, sign, url, walkIn } from "./harness"

let app: NestFastifyApplication
const { client: sql } = dbUp ? createDatabase(url, { max: 2 }) : ({} as any)

const json = (res: { body: string }) => JSON.parse(res.body)
const post = (path: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url: path, payload: payload as object, headers })

/** Send an OTA event signed over the exact string we transmit. */
function push(event: unknown, opts: { raw?: string; headers?: Record<string, string> } = {}) {
  const raw = opts.raw ?? JSON.stringify(event)
  return app.inject({
    method: "POST",
    url: "/webhooks/channel/booking_com",
    payload: raw,
    headers: opts.headers ?? sign(raw),
  })
}

const bookingByRef = async (ref: string) =>
  (await sql`select b.*, c.code as channel from bookings b join channels c on c.id = b.channel_id where b.external_ref = ${ref}`)[0]

beforeAll(async () => {
  if (dbUp) app = await boot()
})
afterAll(async () => {
  await app?.close()
  await sql?.end()
})
beforeEach(async () => {
  if (dbUp) await reseed()
})

describe.skipIf(!dbUp)("channel webhook", () => {
  it("applies a signed reservation.created", async () => {
    const res = await push(otaEvent("reservation.created", "BC-T-1"))
    expect(res.statusCode).toBe(200)
    expect(json(res)).toEqual({ status: "applied" })
    expect(await bookingByRef("BC-T-1")).toMatchObject({ status: "confirmed", channel: "booking_com" })
  })

  it("401 invalid_signature for missing, wrong, tampered and stale signatures", async () => {
    const evt = otaEvent("reservation.created", "BC-T-2")
    const raw = JSON.stringify(evt)
    const cases = [
      { "content-type": "application/json" },
      { ...sign(raw), "x-channel-signature": "sha256=deadbeef" },
      sign(raw, undefined, "wrong-secret"),
      sign(raw, String(Math.floor(Date.now() / 1000) - 3600)),
    ]
    for (const headers of cases) {
      const res = await push(evt, { raw, headers })
      expect(res.statusCode).toBe(401)
      expect(json(res)).toEqual({ error: "invalid_signature" })
    }
    // signed for different bytes than were sent
    const res = await push(evt, { raw: raw.replace("BC-T-2", "BC-T-9"), headers: sign(raw) })
    expect(res.statusCode).toBe(401)
    expect(await bookingByRef("BC-T-2")).toBeUndefined()
  })

  it("the signature covers the raw bytes, not a re-serialisation (pretty-printed body)", async () => {
    const raw = JSON.stringify(otaEvent("reservation.created", "BC-T-3"), null, 4)
    const res = await push(null, { raw })
    expect(res.statusCode).toBe(200)
  })

  it("#4 duplicate event_id: one booking, second delivery is 200 duplicate", async () => {
    const evt = otaEvent("reservation.created", "BC-T-4")
    expect(json(await push(evt))).toEqual({ status: "applied" })
    const again = await push(evt)
    expect(again.statusCode).toBe(200)
    expect(json(again)).toEqual({ status: "duplicate" })
    const [{ n }] = await sql`select count(*)::int as n from bookings where external_ref = 'BC-T-4'`
    expect(n).toBe(1)
  })

  it("#5 retry storm x5, concurrent: one applied, four duplicates, no side effects", async () => {
    const evt = otaEvent("reservation.created", "BC-T-5")
    const results = await Promise.all(Array.from({ length: 5 }, () => push(evt)))
    const bodies = results.map((r) => json(r).status).sort()
    expect(bodies).toEqual(["applied", "duplicate", "duplicate", "duplicate", "duplicate"])
    expect(results.every((r) => r.statusCode === 200)).toBe(true)
    const [{ n }] = await sql`select count(*)::int as n from bookings where external_ref = 'BC-T-5'`
    const [{ e }] = await sql`select count(*)::int as e from booking_events e join bookings b on b.id = e.booking_id where b.external_ref = 'BC-T-5'`
    const [{ g }] = await sql`select count(*)::int as g from guests where email = 'ota-bc-t-5@example.com'`
    expect([n, e, g]).toEqual([1, 1, 1])
  })

  it("#3 burst for the last room: one wins, the rest are 409 sold_out", async () => {
    // seed: suite 302 holds day 6-10, so 3 suites are free on day 7-9; take 2, leaving the last one
    for (let i = 0; i < 2; i++) await post("/api/bookings", walkIn({ checkIn: day(7), checkOut: day(9) }))
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => push(otaEvent("reservation.created", `BC-BURST-${i}`, { roomType: "SUITE" }))),
    )
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1)
    const lost = results.filter((r) => r.statusCode === 409)
    expect(lost).toHaveLength(5)
    for (const r of lost) expect(json(r)).toEqual({ error: "sold_out" })
    const [{ n }] = await sql`select count(*)::int as n from bookings where external_ref like 'BC-BURST-%'`
    expect(n).toBe(1)
  })

  it("a refused event answers the same refusal when the OTA retries it", async () => {
    for (let i = 0; i < 3; i++) await post("/api/bookings", walkIn({ checkIn: day(7), checkOut: day(9) }))
    const evt = otaEvent("reservation.created", "BC-T-R", { roomType: "SUITE" })
    expect((await push(evt)).statusCode).toBe(409)
    const retry = await push(evt)
    expect(retry.statusCode).toBe(409)
    expect(json(retry)).toEqual({ error: "sold_out" })
  })

  it("#6 cancel before create: parked (202), replayed synchronously, final state cancelled", async () => {
    const ref = "BC-T-6"
    const cancel = await push(otaEvent("reservation.cancelled", ref, { eventId: "c-6" }))
    expect(cancel.statusCode).toBe(202)
    expect(json(cancel)).toEqual({ status: "parked" })

    const created = await push(otaEvent("reservation.created", ref, { eventId: "n-6" }))
    expect(created.statusCode).toBe(200)
    // by the time the create returned, the parked cancel has already been applied
    const b = await bookingByRef(ref)
    expect(b.status).toBe("cancelled")
    const parked = await sql`select status from channel_events where event_id = 'c-6'`
    expect(parked[0]!.status).toBe("processed")
    const types = (await sql`select type from booking_events where booking_id = ${b.id} order by id`).map((r) => r.type)
    expect(types).toEqual(["created", "cancelled"])
    // and the room it briefly held is free again
    expect((await post("/api/bookings", walkIn({ checkIn: day(7), checkOut: day(9), roomTypeId: 1 }))).statusCode).toBe(201)
  })

  it("#6b parked modify then cancel replay in arrival order", async () => {
    const ref = "BC-T-6B"
    await push(otaEvent("reservation.modified", ref, { from: day(20), to: day(22), eventId: "m-6b" }))
    await push(otaEvent("reservation.cancelled", ref, { eventId: "c-6b" }))
    await push(otaEvent("reservation.created", ref, { eventId: "n-6b" }))
    const b = await bookingByRef(ref)
    expect(b.status).toBe("cancelled")
    expect(String(b.check_in)).toBe(day(20)) // the modify was applied before the cancel
  })

  it("#7 a stale modification of a cancelled booking is ignored, not resurrected", async () => {
    const ref = "BC-T-7"
    await push(otaEvent("reservation.created", ref))
    await push(otaEvent("reservation.cancelled", ref))
    const mod = await push(otaEvent("reservation.modified", ref, { from: day(10), to: day(12) }))
    expect(mod.statusCode).toBe(200)
    expect(json(mod)).toEqual({ status: "ignored" })
    const b = await bookingByRef(ref)
    expect(b.status).toBe("cancelled")
    expect(String(b.check_in)).toBe(day(7))
  })

  it("applies a modification that moves the stay, and refuses one that cannot be honoured", async () => {
    const ref = "BC-T-M"
    await push(otaEvent("reservation.created", ref, { roomType: "SUITE" }))
    const ok = await push(otaEvent("reservation.modified", ref, { roomType: "SUITE", from: day(30), to: day(33) }))
    expect(json(ok)).toEqual({ status: "applied" })
    const b = await bookingByRef(ref)
    expect([String(b.check_in), String(b.check_out), b.version]).toEqual([day(30), day(33), 2])

    for (let i = 0; i < 4; i++) await post("/api/bookings", walkIn({ checkIn: day(40), checkOut: day(42) }))
    const clash = await push(otaEvent("reservation.modified", ref, { roomType: "SUITE", from: day(40), to: day(42) }))
    expect(clash.statusCode).toBe(409)
    expect(json(clash)).toEqual({ error: "sold_out" })
    expect(String((await bookingByRef(ref)).check_in)).toBe(day(30)) // untouched
  })

  it("#8 same-day turnaround through the channel", async () => {
    expect((await push(otaEvent("reservation.created", "BC-TURN-1", { from: day(5), to: day(7), roomType: "SUITE" }))).statusCode).toBe(200)
    for (let i = 0; i < 3; i++) await post("/api/bookings", walkIn({ checkIn: day(5), checkOut: day(7) }))
    expect((await push(otaEvent("reservation.created", "BC-TURN-2", { from: day(7), to: day(9), roomType: "SUITE" }))).statusCode).toBe(200)
  })

  it("#9 bad dates and unknown categories are 4xx with no booking", async () => {
    const inverted = await push(otaEvent("reservation.created", "BC-BAD-1", { from: day(9), to: day(7) }))
    expect(inverted.statusCode).toBe(422)
    expect(json(inverted).details[0].path).toBe("payload.check_out")
    const unknown = await push(otaEvent("reservation.created", "BC-CAT-1", { roomType: "PENTHOUSE" }))
    expect(unknown.statusCode).toBe(404)
    expect(await bookingByRef("BC-BAD-1")).toBeUndefined()
    expect((await push({ nonsense: true })).statusCode).toBe(422)
    expect((await app.inject({ method: "POST", url: "/webhooks/channel/nope", payload: JSON.stringify(otaEvent("reservation.created", "X")), headers: sign(JSON.stringify(otaEvent("reservation.created", "X"))) })).statusCode).toBeLessThan(500)
  })

  it("#14 OTA guest is matched to an existing guest by email", async () => {
    await post("/api/bookings", walkIn({ guest: { name: "Asha", email: "asha.menon@example.com" } }))
    await push(otaEvent("reservation.created", "BC-T-14", { email: "ASHA.MENON@example.com" }))
    const rows = await sql`select count(*)::int as n from guests where lower(email) = 'asha.menon@example.com'`
    expect(rows[0]!.n).toBe(1)
  })

  it("a second create for a reservation we already hold (new event id) is a duplicate", async () => {
    await push(otaEvent("reservation.created", "BC-T-D"))
    const again = await push(otaEvent("reservation.created", "BC-T-D"))
    expect(json(again)).toEqual({ status: "duplicate" })
    const [{ n }] = await sql`select count(*)::int as n from bookings where external_ref = 'BC-T-D'`
    expect(n).toBe(1)
  })

  it("stress: concurrent creates, cancels and modifies across overlapping rooms never 500 or double-book", async () => {
    const refs = Array.from({ length: 12 }, (_, i) => `BC-S-${i}`)
    const events = refs.flatMap((ref) => [
      otaEvent("reservation.modified", ref, { roomType: "SUITE", from: day(60), to: day(62) }),
      otaEvent("reservation.created", ref, { roomType: "SUITE", from: day(60), to: day(62) }),
      otaEvent("reservation.cancelled", ref, { roomType: "SUITE" }),
    ])
    const results = await Promise.all(events.map((e) => push(e)))
    expect(results.filter((r) => r.statusCode >= 500)).toHaveLength(0)
    const overlapping = await sql`
      select 1 from bookings a join bookings b on a.room_id = b.room_id and a.id < b.id
      where a.status in ('hold','confirmed','checked_in') and b.status in ('hold','confirmed','checked_in')
        and daterange(a.check_in, a.check_out) && daterange(b.check_in, b.check_out)`
    expect(overlapping).toHaveLength(0)
    const parkedLeft = await sql`select 1 from channel_events where status = 'pending'`
    expect(parkedLeft).toHaveLength(0)
  })
})
