import type { StayRange } from "@pms/contracts"

/**
 * A stay is the half-open interval [from, to): the guest sleeps on every night
 * from `from` up to but NOT including `to`.
 *
 * So a guest checking out on the 12th frees the room on the 12th, and another
 * guest may check in that same day. Two such intervals intersect only if each
 * one starts strictly before the other ends. (D1 was `<=` here, which made the
 * checkout day count as occupied.)
 *
 * This is the same rule Postgres applies in `daterange(a, b, '[)') && ...`,
 * which is what the exclusion constraints and the availability SQL use.
 */
export function overlaps(a: StayRange, b: StayRange): boolean {
  return a.from < b.to && b.from < a.to
}

export function isValidStay(a: StayRange): boolean {
  return a.from < a.to
}
