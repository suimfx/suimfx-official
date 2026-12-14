// The shared price feed carries no spread: lpPriceService collapses every tick
// to bid == ask == mid so one feed can serve every tenant. The broker's spread
// is a per-tenant markup applied downstream — the backend applies it at
// execution (tradeEngine.spreadInPriceUnits), and this applies the same markup
// to the quotes we display, so a trader sees the price they will fill at.
//
// It belongs here, at the two places prices enter the app (the socket stream
// and the REST batch), and not in the pages: the pages used to mark up only
// their own instrument list, while the header, the order ticket, the "Spread:
// X pips" readout, floating P&L and the bid/ask sent on close all read the raw
// stream — so every one of those showed a zero spread.
import { API_URL } from '../config/api'

const CRYPTO = new Set(['BTCUSD', 'ETHUSD', 'LTCUSD', 'XRPUSD', 'BCHUSD', 'BNBUSD', 'SOLUSD',
  'ADAUSD', 'DOGEUSD', 'DOTUSD', 'MATICUSD', 'AVAXUSD', 'LINKUSD', 'SHIBUSD', 'XLMUSD', 'TRXUSD',
  'UNIUSD', 'ATOMUSD', 'ETCUSD', 'FILUSD', 'ICPUSD', 'VETUSD', 'NEARUSD', 'GRTUSD', 'AAVEUSD',
  'MKRUSD', 'ALGOUSD', 'FTMUSD', 'SANDUSD', 'MANAUSD', 'AXSUSD', 'THETAUSD', 'XMRUSD', 'SNXUSD',
  'EOSUSD', 'CHZUSD', 'PEPEUSD', 'ARBUSD', 'OPUSD', 'SUIUSD', 'APTUSD', 'INJUSD', 'TONUSD',
  'HBARUSD', 'ENJUSD'])

let spreads = {}
let loaded = null

async function fetchSpreads() {
  try {
    // No user token: an admin screen watching the same stream. Those show the
    // raw feed — a tenant's markup would be the wrong one there.
    if (!localStorage.getItem('token')) return spreads
    const u = JSON.parse(localStorage.getItem('user') || '{}')
    const q = new URLSearchParams()
    if (u.assignedAdmin) q.set('adminId', u.assignedAdmin)
    if (u._id) q.set('userId', u._id)
    const res = await fetch(`${API_URL}/charges/spreads${q.toString() ? `?${q}` : ''}`)
    const data = await res.json()
    if (data?.success) spreads = data.spreads || {}
  } catch (e) {
    console.error('[Spread] config load failed:', e.message)
  }
  return spreads
}

// Once per page load; the quotes stay raw until it resolves (~1 tick).
export function loadSpreads() {
  if (!loaded) loaded = fetchSpreads()
  return loaded
}

// Re-read after an admin changes the charges for this user.
export function reloadSpreads() {
  loaded = fetchSpreads()
  return loaded
}

export function getSpreadConfig(symbol) {
  return spreads[symbol] || null
}

// Mirrors backend tradeEngine.spreadInPriceUnits — display must equal fill.
function priceDelta(symbol, value, type, mid) {
  if (!(value > 0)) return 0
  if (type === 'PERCENTAGE') return mid * (value / 100)
  if (CRYPTO.has(symbol)) return value                      // USD directly
  if (/^(XAU|XAG|XPT|XPD)/.test(symbol)) return value * 0.01 // cents → dollars
  if (symbol.includes('JPY')) return value * 0.01
  return value * 0.0001                                      // forex pips
}

// The configured value is the TOTAL spread, so split it half each side of the
// mid — the same way tradeEngine fills a BUY at mid + half and a SELL at
// mid - half.
export function applySpread(symbol, price) {
  if (!price) return price
  const bid = Number(price.bid)
  const ask = Number(price.ask)
  if (!(bid > 0) || !(ask > 0)) return price
  const mid = (bid + ask) / 2
  const cfg = spreads[symbol]
  const d = cfg ? priceDelta(symbol, cfg.spread, cfg.spreadType, mid) : 0
  if (!(d > 0)) return { ...price, mid }
  const half = d / 2
  return { ...price, mid, bid: mid - half, ask: mid + half, spread: d }
}

// How a configured spread reads to a trader: the admin types pips for forex,
// cents for metals and USD for crypto, and the number is stored as typed.
export function spreadUnitLabel(symbol, type) {
  if (type === 'PERCENTAGE') return '%'
  if (CRYPTO.has(symbol)) return ' USD'
  if (/^(XAU|XAG|XPT|XPD)/.test(symbol)) return ' cents'
  return ' pips'
}

export function applySpreadAll(prices) {
  if (!prices) return prices
  const out = {}
  for (const [symbol, price] of Object.entries(prices)) out[symbol] = applySpread(symbol, price)
  return out
}

export default { loadSpreads, reloadSpreads, applySpread, applySpreadAll, getSpreadConfig }
