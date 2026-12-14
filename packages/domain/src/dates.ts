/** Property-local "today", as YYYY-MM-DD. Never derive a booking date from UTC. */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now)
}

export function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number]
  const dt = new Date(Date.UTC(y, m - 1, d + days))
  return dt.toISOString().slice(0, 10)
}

export function nightsBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`)
  const b = Date.parse(`${to}T00:00:00Z`)
  return Math.round((b - a) / 86_400_000)
}

/** Every night in [from, to): the dates a guest actually sleeps in the room. */
export function eachNight(from: string, to: string): string[] {
  const out: string[] = []
  let cursor = from
  while (cursor < to) {
    out.push(cursor)
    cursor = addDays(cursor, 1)
  }
  return out
}

/** True for a real calendar day in YYYY-MM-DD form ("2026-02-31" is not one). */
export function isRealDate(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false
  const dt = new Date(`${iso}T00:00:00Z`)
  return !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === iso
}
