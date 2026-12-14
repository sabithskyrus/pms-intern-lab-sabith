import "reflect-metadata"
import { createHmac } from "node:crypto"
import { NestFactory } from "@nestjs/core"
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify"
import { createDatabase, seed } from "@pms/db"
import { addDays, todayIn } from "@pms/domain"

export const url = process.env.DATABASE_URL ?? "postgres://pms:pms@localhost:5433/pms"

export const dbUp = await (async () => {
  try {
    const { client } = createDatabase(url, { max: 1 })
    await client`select 1`
    await client.end()
    return true
  } catch {
    return false
  }
})()

/** Boots the real AppModule in-process, exactly the way a test (or main.ts) would. */
export async function boot(): Promise<NestFastifyApplication> {
  process.env.DATABASE_URL = url
  const { AppModule } = await import("../src/app.module")
  const { DomainExceptionFilter } = await import("../src/common/domain-exception.filter")
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(), { logger: false })
  app.useGlobalFilters(new DomainExceptionFilter())
  await app.init()
  await app.getHttpAdapter().getInstance().ready()
  return app
}

export const reseed = () => seed(url)

export const today = () => todayIn("Asia/Kolkata")
/** A date `n` days from property-local today. Tests use far-out ranges to stay clear of seed data. */
export const day = (n: number) => addDays(today(), n)

export const SECRET = () => process.env.CHANNEL_WEBHOOK_SECRET ?? "dev-shared-secret"

export function sign(raw: string, timestamp = String(Math.floor(Date.now() / 1000)), secret = SECRET()) {
  return {
    "content-type": "application/json",
    "x-channel-timestamp": timestamp,
    "x-channel-signature": `sha256=${createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex")}`,
  }
}

let counter = 0
export function otaEvent(
  type: "reservation.created" | "reservation.modified" | "reservation.cancelled",
  ref: string,
  opts: { from?: string; to?: string; roomType?: string; eventId?: string; email?: string } = {},
) {
  return {
    event_id: opts.eventId ?? `evt-${Date.now()}-${++counter}`,
    event_type: type,
    occurred_at: new Date().toISOString(),
    payload: {
      external_ref: ref,
      room_type_code: opts.roomType ?? "STANDARD",
      check_in: opts.from ?? day(7),
      check_out: opts.to ?? day(9),
      guest: { name: "OTA Guest", email: opts.email ?? `ota-${ref.toLowerCase()}@example.com` },
    },
  }
}

export const SUITE = 3
export const STANDARD = 1

export const walkIn = (overrides: Record<string, unknown> = {}) => ({
  roomTypeId: SUITE,
  checkIn: day(100),
  checkOut: day(102),
  source: "walkin",
  guest: { name: "Test Guest", email: `g${++counter}@example.com` },
  ...overrides,
})
