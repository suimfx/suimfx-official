/**
 * Asserts the spread the browser paints is the spread the engine fills at.
 *
 * The markup exists twice by necessity — once in the bundle
 * (frontend/src/services/spreadMarkup.js, applied to the MID-only feed before
 * a quote is displayed) and once in services/tradeEngine.js
 * (spreadInPriceUnits, applied at execution). If the two drift, a trader sees
 * one price and fills at another, which is the bug this check exists to catch.
 *
 * Read-only, no DB connection. Run: node scripts/spreadDisplaySelfCheck.mjs
 */
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import tradeEngine from '../services/tradeEngine.js'

const here = path.dirname(fileURLToPath(import.meta.url))

// The module imports Vite's API_URL, which only exists inside the bundle.
const src = fs.readFileSync(path.join(here, '../../frontend/src/services/spreadMarkup.js'), 'utf8')
  .replace(/^import \{ API_URL \}.*$/m, "const API_URL = ''")
const tmp = path.join(os.tmpdir(), `spreadMarkup.selfcheck.${process.pid}.mjs`)
fs.writeFileSync(tmp, src)

// symbol, configured value, type, a plausible mid, the segment the client sends
const CASES = [
  ['EURUSD', 30, 'FIXED', 1.0890, 'Forex'],
  ['GBPJPY', 2, 'FIXED', 189.42, 'Forex'],
  ['XAUUSD', 10, 'FIXED', 3765.79, 'Metals'],
  ['BTCUSD', 5, 'FIXED', 97250.5, 'Crypto'],
  ['SOLUSD', 0.4, 'FIXED', 214.37, 'Forex'],   // client mis-labels most crypto as Forex
  ['US30', 20, 'FIXED', 44120.6, 'Forex'],
  ['GBPUSD', 0.5, 'PERCENTAGE', 1.2715, 'Forex'],   // one entry per symbol: the map is symbol-keyed
]

const spreads = {}
for (const [symbol, spread, spreadType] of CASES) spreads[symbol] = { spread, spreadType }

globalThis.localStorage = {
  getItem: (k) => (k === 'token' ? 'self-check' : JSON.stringify({ _id: 'u1' })),
}
globalThis.fetch = async () => ({ json: async () => ({ success: true, spreads }) })

const { loadSpreads, applySpread } = await import('file://' + tmp.replace(/\\/g, '/'))
fs.unlinkSync(tmp)
await loadSpreads()

let failed = 0
for (const [symbol, value, type, mid, segment] of CASES) {
  // What the engine will shift the fill by (full spread, both sides).
  const expected = tradeEngine.spreadInPriceUnits(value, type, symbol, segment, mid, mid)
  // What the browser paints, from a MID-only tick (bid == ask == mid).
  const q = applySpread(symbol, { bid: mid, ask: mid })
  const gap = q.ask - q.bid

  const ok = Math.abs(gap - expected) < 1e-9
    && Math.abs(q.bid - (mid - expected / 2)) < 1e-9
    && Math.abs(q.ask - (mid + expected / 2)) < 1e-9
    && q.mid === mid
  if (!ok) failed++
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${symbol.padEnd(7)} ${String(value).padStart(5)} ${type.padEnd(10)}` +
    ` engine ${expected.toFixed(6)}  display ${gap.toFixed(6)}  (${q.bid} / ${q.ask})`
  )
}

// A symbol with no configured spread must stay exactly on the mid, or every
// quote would carry a phantom markup the broker never set.
const raw = applySpread('AUDJPY', { bid: 95.123, ask: 95.123 })
assert.strictEqual(raw.bid, 95.123, 'unconfigured symbol must not be marked up')
assert.strictEqual(raw.ask, 95.123, 'unconfigured symbol must not be marked up')
console.log('PASS  AUDJPY  (no spread configured) stays on the mid')

// An invalid tick must pass through untouched rather than become NaN.
const bad = applySpread('EURUSD', { bid: 0, ask: 0 })
assert.strictEqual(bad.bid, 0)
console.log('PASS  zero tick passes through untouched')

console.log(failed ? `\n${failed} case(s) FAILED — display and fill disagree` : '\nAll cases agree: display == fill')
process.exit(failed ? 1 : 0)
