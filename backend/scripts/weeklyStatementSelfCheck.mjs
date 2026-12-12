/**
 * Asserts the weekly statement covers the week it claims to.
 *
 * The range is computed in IST from a UTC clock, and an off-by-one day here
 * means every trader is mailed somebody else's week — a figure they would read
 * as their own. Read-only, no DB connection.
 *
 * Run: node scripts/weeklyStatementSelfCheck.mjs
 */
import assert from 'assert'
import { lastWeekRange } from '../services/weeklyStatementService.js'

const IST = (iso) => new Date(iso)                      // the ISO strings below carry +05:30
const istString = (d) => new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().replace('.000Z', ' IST')

// now (IST)                      → the Monday..Sunday week that just closed
const CASES = [
  ['2026-12-14T09:00:00+05:30', '2026-12-07T00:00:00 IST', '2026-12-13T23:59:59.999 IST'], // the cron's own slot
  ['2026-12-14T00:00:00+05:30', '2026-12-07T00:00:00 IST', '2026-12-13T23:59:59.999 IST'], // Monday midnight
  ['2026-12-14T23:59:00+05:30', '2026-12-07T00:00:00 IST', '2026-12-13T23:59:59.999 IST'], // late Monday
  ['2026-12-17T15:30:00+05:30', '2026-12-07T00:00:00 IST', '2026-12-13T23:59:59.999 IST'], // midweek re-run
  ['2026-12-20T23:00:00+05:30', '2026-12-07T00:00:00 IST', '2026-12-13T23:59:59.999 IST'], // Sunday night
  ['2026-12-21T09:00:00+05:30', '2026-12-14T00:00:00 IST', '2026-12-20T23:59:59.999 IST'], // next Monday moves on
  ['2027-01-04T09:00:00+05:30', '2026-12-28T00:00:00 IST', '2027-01-03T23:59:59.999 IST'], // across new year
  // 03:00 IST on Monday is still Sunday in UTC: a UTC-based week would be a day out.
  ['2026-12-14T03:00:00+05:30', '2026-12-07T00:00:00 IST', '2026-12-13T23:59:59.999 IST'],
]

let failed = 0
for (const [nowIso, wantStart, wantEnd] of CASES) {
  const { start, end } = lastWeekRange(IST(nowIso))
  const gotStart = istString(start)
  const gotEnd = istString(end).replace('Z', '')
  const ok = gotStart.startsWith(wantStart.slice(0, 19)) && istString(end).startsWith(wantEnd.slice(0, 23))
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  now ${nowIso}  ->  ${gotStart}  ..  ${istString(end)}`)
}

// The window must be exactly seven days and never reach into the current week.
const { start, end } = lastWeekRange(new Date('2026-12-14T09:00:00+05:30'))
assert.strictEqual(end.getTime() - start.getTime(), 7 * 24 * 3600 * 1000 - 1, 'range must be exactly one week')
assert.ok(end < new Date('2026-12-14T00:00:00+05:30'), 'range must end before the current week starts')
console.log('PASS  window is exactly 7 days and ends before this week')

console.log(failed ? `\n${failed} case(s) FAILED` : '\nAll cases pass')
process.exit(failed ? 1 : 0)
