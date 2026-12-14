#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -z "${XDG_RUNTIME_DIR:-}" ] || [ ! -w "${XDG_RUNTIME_DIR:-/nonexistent}" ]; then
  export XDG_RUNTIME_DIR="${TMPDIR:-/tmp}/pms-lab-runtime-$(id -u)"
  mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
fi

API="${API:-http://localhost:4000}"

if ! curl -sf -m 3 "$API/health" >/dev/null; then
  echo "API is not answering at $API — run 'pnpm api:dev' first." >&2
  exit 1
fi

TODAY=$(curl -s "$API/health" | python3 -c 'import json,sys; print(json.load(sys.stdin)["propertyToday"])')
day() { date -d "$TODAY + $1 day" +%F; }
reseed() { pnpm --silent db:seed >/dev/null 2>&1 || true; }

post() { # body -> "status<TAB>body"
  curl -s -m 8 -o /tmp/pms_demo_body -w '%{http_code}' -X POST "$API/api/bookings" \
    -H 'content-type: application/json' -d "$1"
  printf '\t%s' "$(cat /tmp/pms_demo_body)"
}

echo "today (property-local): $TODAY"
reseed
echo

echo "── D1 ── overlaps() is inclusive, so a checkout day still counts as occupied"
echo "GET /api/availability?roomTypeId=3 (SUITE) from $(day 3) to $(day 6)"
curl -s "$API/api/availability?roomTypeId=3&from=$(day 3)&to=$(day 6)" | python3 -m json.tool
echo "hand-computed truth: $(day 3)=2, $(day 4)=3, $(day 5)=4  (301 checks out on $(day 4), 303 block ends on $(day 5))"
echo

echo "── D2 ── the controller validates shape only"
printf 'inverted dates  -> HTTP %s\n' "$(post "{\"roomTypeId\":1,\"checkIn\":\"$(day 6)\",\"checkOut\":\"$(day 4)\",\"source\":\"walkin\",\"guest\":{\"name\":\"Inverted\"}}" | cut -f1)"
printf 'expected 422 validation_error, got the above (500 = raw Postgres error leaked)\n'
printf 'zero-night stay -> HTTP %s\n' "$(post "{\"roomTypeId\":1,\"checkIn\":\"$(day 7)\",\"checkOut\":\"$(day 7)\",\"source\":\"walkin\",\"guest\":{\"name\":\"Zero Night\"}}" | cut -f1)"
printf 'expected 422, got 201 with a confirmed booking that occupies no night\n'
echo

echo "── D3 ── check-then-insert, no transaction"
reseed
echo "8 concurrent walk-ins for the same SUITE range ($(day 8) .. $(day 10)) where 3 suites are free"
rm -rf /tmp/pms_burst && mkdir -p /tmp/pms_burst
for i in $(seq 1 8); do
  (
    curl -s -m 8 -o "/tmp/pms_burst/body_$i" -w '%{http_code}' -X POST "$API/api/bookings" \
      -H 'content-type: application/json' \
      -d "{\"roomTypeId\":3,\"checkIn\":\"$(day 8)\",\"checkOut\":\"$(day 10)\",\"source\":\"walkin\",\"guest\":{\"name\":\"Burst $i\"}}" \
      > "/tmp/pms_burst/code_$i"
  ) &
done
wait
for code in 201 409 500; do
  n=$(grep -lx "$code" /tmp/pms_burst/code_* 2>/dev/null | wc -l || true)
  printf '  HTTP %s: %s\n' "$code" "$n"
done
printf 'expected: 3x201 and 5x409 room_unavailable (reason sold_out). A 500 means the exclusion constraint fired and nobody mapped it.\n'
echo
reseed
echo "demo data reset."
