import { describe, expect, it } from "vitest"
import { MAX_BOOKING_HORIZON_DAYS, MAX_STAY_NIGHTS } from "@pms/contracts"
import { addDays, stayIssues } from "./index"

const today = "2026-06-15"
const paths = (checkIn: string, checkOut: string) =>
  stayIssues({ checkIn, checkOut }, today).map((i) => i.path)

describe("stayIssues", () => {
  it("accepts a normal stay, including check-in today", () => {
    expect(stayIssues({ checkIn: today, checkOut: addDays(today, 2) }, today)).toEqual([])
  })
  it("rejects zero-night and inverted stays on checkOut", () => {
    expect(paths("2026-07-01", "2026-07-01")).toEqual(["checkOut"])
    expect(paths("2026-07-05", "2026-07-01")).toEqual(["checkOut"])
  })
  it("rejects a check-in in the past, property-local", () => {
    expect(paths("2026-06-14", "2026-06-16")).toEqual(["checkIn"])
  })
  it("enforces MAX_STAY_NIGHTS inclusively", () => {
    expect(paths("2026-07-01", addDays("2026-07-01", MAX_STAY_NIGHTS))).toEqual([])
    expect(paths("2026-07-01", addDays("2026-07-01", MAX_STAY_NIGHTS + 1))).toEqual(["checkOut"])
  })
  it("enforces MAX_BOOKING_HORIZON_DAYS inclusively", () => {
    const edge = addDays(today, MAX_BOOKING_HORIZON_DAYS)
    expect(paths(edge, addDays(edge, 1))).toEqual([])
    const past = addDays(edge, 1)
    expect(paths(past, addDays(past, 1))).toEqual(["checkIn"])
  })
  it("rejects dates that are not on the calendar", () => {
    expect(paths("2026-02-31", "2026-03-02")).toEqual(["checkIn"])
  })
})

describe("property-local today (#17)", () => {
  it("is the Kolkata calendar day, not the UTC day", async () => {
    const { todayIn } = await import("./dates")
    // 20:00 UTC on the 14th is 01:30 on the 15th in Kolkata (UTC+05:30)
    const instant = new Date("2026-06-14T20:00:00Z")
    expect(todayIn("Asia/Kolkata", instant)).toBe("2026-06-15")
    expect(todayIn("UTC", instant)).toBe("2026-06-14")
    // so a guest arriving "today" at 01:30 local time is not in the past
    expect(stayIssues({ checkIn: "2026-06-15", checkOut: "2026-06-16" }, todayIn("Asia/Kolkata", instant))).toEqual([])
    expect(stayIssues({ checkIn: "2026-06-15", checkOut: "2026-06-16" }, todayIn("America/Los_Angeles", instant))).toEqual([])
    expect(stayIssues({ checkIn: "2026-06-14", checkOut: "2026-06-16" }, todayIn("Asia/Kolkata", instant))).toHaveLength(1)
  })
})
