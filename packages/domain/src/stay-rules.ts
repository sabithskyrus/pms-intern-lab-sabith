import {
  MAX_BOOKING_HORIZON_DAYS,
  MAX_STAY_NIGHTS,
} from "@pms/contracts"
import { isRealDate, nightsBetween } from "./dates"

export interface StayIssue {
  /** Which input field is wrong, named by the caller's vocabulary. */
  path: string
  message: string
}

export interface StayFields {
  /** Field names used in `path`, e.g. checkIn/checkOut or payload.check_in/... */
  checkIn: string
  checkOut: string
}

/**
 * Every rule a new stay must satisfy, in one place, as a pure function.
 *
 * `today` is the property-local calendar day (see `todayIn`), never a UTC day:
 * at 01:00 in Kolkata it is still "yesterday" in UTC, and a guest arriving
 * today must not be rejected as being in the past.
 */
export function stayIssues(
  stay: { checkIn: string; checkOut: string },
  today: string,
  fields: StayFields = { checkIn: "checkIn", checkOut: "checkOut" },
): StayIssue[] {
  const issues: StayIssue[] = []
  const inOk = isRealDate(stay.checkIn)
  const outOk = isRealDate(stay.checkOut)
  if (!inOk) issues.push({ path: fields.checkIn, message: "not a real calendar date" })
  if (!outOk) issues.push({ path: fields.checkOut, message: "not a real calendar date" })
  if (!inOk || !outOk) return issues

  if (stay.checkIn < today) {
    issues.push({ path: fields.checkIn, message: `check-in ${stay.checkIn} is in the past (today is ${today})` })
  }
  if (stay.checkOut <= stay.checkIn) {
    issues.push({ path: fields.checkOut, message: "check-out must be after check-in (at least one night)" })
    return issues
  }
  const nights = nightsBetween(stay.checkIn, stay.checkOut)
  if (nights > MAX_STAY_NIGHTS) {
    issues.push({ path: fields.checkOut, message: `stay of ${nights} nights exceeds the maximum of ${MAX_STAY_NIGHTS}` })
  }
  if (nightsBetween(today, stay.checkIn) > MAX_BOOKING_HORIZON_DAYS) {
    issues.push({
      path: fields.checkIn,
      message: `check-in is more than ${MAX_BOOKING_HORIZON_DAYS} days ahead`,
    })
  }
  return issues
}
