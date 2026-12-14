import { asc, or, sql, type SQL } from "drizzle-orm"
import { guests } from "@pms/db"
import type { Tx } from "../common/tx"
import { lockKeys } from "./inventory"

export interface GuestInput {
  name: string
  email?: string | undefined
  phone?: string | undefined
}

const normaliseEmail = (e?: string) => e?.trim().toLowerCase() || null
/** Keep digits and a leading +, so "+91 98450-10001" and "+919845010001" are the same phone. */
const normalisePhone = (p?: string) => {
  const n = p?.replace(/[^0-9+]/g, "") ?? ""
  return n.length >= 3 ? n : null
}

/**
 * Reuse the guest who already has this email or phone, otherwise create one.
 *
 * The advisory locks on the normalised identifiers make find-then-insert safe: two
 * concurrent requests for the same person serialise here, and the second one sees the
 * first one's (by then committed) row.
 */
export async function findOrCreateGuest(tx: Tx, input: GuestInput) {
  const email = normaliseEmail(input.email)
  const phone = normalisePhone(input.phone)

  if (email || phone) {
    await lockKeys(tx, [email ? `guest:email:${email}` : "", phone ? `guest:phone:${phone}` : ""].filter(Boolean))
    const matches: SQL[] = []
    if (email) matches.push(sql`lower(${guests.email}) = ${email}`)
    if (phone) matches.push(sql`regexp_replace(${guests.phone}, '[^0-9+]', '', 'g') = ${phone}`)
    const [existing] = await tx.select().from(guests).where(or(...matches)).orderBy(asc(guests.id)).limit(1)
    if (existing) return existing
  }

  const [created] = await tx
    .insert(guests)
    .values({ name: input.name, email: email, phone: input.phone?.trim() || null })
    .returning()
  return created!
}
