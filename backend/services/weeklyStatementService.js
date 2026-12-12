/**
 * Weekly trading statement.
 *
 * Every Monday morning each trader gets the week that just closed: trades,
 * realised P&L, money in and out, and what the account is worth now. It is
 * per-tenant — a broker turns it on for their own users (EmailSettings
 * .weeklyStatementEnabled) and it sends through that broker's own SMTP and
 * brand, because sendTemplateEmail resolves the tenant from the recipient.
 */
import User from '../models/User.js'
import Trade from '../models/Trade.js'
import Transaction from '../models/Transaction.js'
import TradingAccount from '../models/TradingAccount.js'
import Wallet from '../models/Wallet.js'
import EmailSettings from '../models/EmailSettings.js'
import Admin from '../models/Admin.js'
import { sendTemplateEmail } from './emailService.js'

// India has no DST, so a fixed offset is exact rather than merely convenient.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const toIst = (d) => new Date(d.getTime() + IST_OFFSET_MS)
const fromIst = (d) => new Date(d.getTime() - IST_OFFSET_MS)

// GoDaddy and Titan both throttle bursts, and a throttled mailbox stops
// sending for everyone, so the sends are paced rather than fired at once.
const SEND_GAP_MS = 400
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * The Monday-to-Sunday week that ended before `now`, as UTC instants.
 * Run at 09:00 IST on a Monday, that is the seven days just gone.
 */
export function lastWeekRange(now = new Date()) {
  const ist = toIst(now)
  const istMidnight = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate())
  const daysSinceMonday = (ist.getUTCDay() + 6) % 7      // 0 = Monday
  const thisMonday = istMidnight - daysSinceMonday * DAY_MS
  return {
    start: fromIst(new Date(thisMonday - 7 * DAY_MS)),
    end: fromIst(new Date(thisMonday - 1)),
  }
}

const fmtMoney = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const fmtDay = (d) => toIst(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

/** Everything one statement needs for one user. */
export async function buildStatement(user, start, end) {
  const trades = await Trade.find({
    userId: user._id,
    status: 'CLOSED',
    closedAt: { $gte: start, $lte: end },
  }).select('realizedPnl quantity').lean()

  const wins = trades.filter((t) => (t.realizedPnl || 0) > 0).length
  const netPnl = trades.reduce((s, t) => s + (t.realizedPnl || 0), 0)
  const lots = trades.reduce((s, t) => s + (t.quantity || 0), 0)

  const moved = await Transaction.aggregate([
    {
      $match: {
        userId: user._id,
        type: { $in: ['Deposit', 'Withdrawal'] },
        status: { $in: ['Approved', 'Completed'] },
        createdAt: { $gte: start, $lte: end },
      },
    },
    { $group: { _id: '$type', total: { $sum: '$amount' } } },
  ])
  const deposits = moved.find((m) => m._id === 'Deposit')?.total || 0
  const withdrawals = moved.find((m) => m._id === 'Withdrawal')?.total || 0

  // Demo accounts are play money and would overstate what the trader holds.
  const accounts = await TradingAccount.find({ userId: user._id, isDemo: { $ne: true } }).select('balance').lean()
  const wallet = await Wallet.findOne({ userId: user._id }).select('balance').lean()
  const closingBalance = accounts.reduce((s, a) => s + (a.balance || 0), 0) + (wallet?.balance || 0)

  return {
    totalTrades: trades.length,
    winTrades: wins,
    lossTrades: trades.length - wins,
    netPnl,
    lots,
    deposits,
    withdrawals,
    closingBalance,
  }
}

function toVariables(user, stat, start, end, loginUrl) {
  const up = stat.netPnl >= 0
  return {
    firstName: user.firstName || user.email.split('@')[0],
    periodStart: fmtDay(start),
    periodEnd: fmtDay(end),
    totalTrades: String(stat.totalTrades),
    winTrades: String(stat.winTrades),
    lossTrades: String(stat.lossTrades),
    netPnl: (up ? '+$' : '-$') + fmtMoney(Math.abs(stat.netPnl)),
    pnlColor: up ? '#22c55e' : '#ef4444',
    pnlWord: up ? 'Profit' : 'Loss',
    lots: Number(stat.lots || 0).toFixed(2),
    deposits: '$' + fmtMoney(stat.deposits),
    withdrawals: '$' + fmtMoney(stat.withdrawals),
    closingBalance: '$' + fmtMoney(stat.closingBalance),
    loginUrl,
    year: String(new Date().getFullYear()),
  }
}

/**
 * Send the statements for one tenant.
 * @param {object} opts
 * @param {ObjectId|null} opts.adminId  tenant whose users are mailed
 * @param {Date} [opts.now]             treat this as "now" (for the range)
 * @param {string} [opts.previewTo]     send every statement to this address instead
 * @param {number} [opts.limit]         cap the recipients (previews)
 */
export async function sendWeeklyStatements({ adminId = null, now = new Date(), previewTo = null, limit = 0 } = {}) {
  const { start, end } = lastWeekRange(now)
  const settings = await EmailSettings.getForAdmin(adminId)
  const result = { adminId: adminId ? String(adminId) : null, start, end, candidates: 0, sent: 0, failed: 0, skipped: 0 }

  if (!settings?.smtpEnabled || !settings?.smtpHost) {
    result.skippedReason = 'SMTP not configured for this tenant'
    return result
  }

  // The broker's own front door, so the button in the mail lands on their site.
  const admin = adminId ? await Admin.findById(adminId).select('customDomain urlSlug').lean() : null
  const base = process.env.FRONTEND_URL || 'https://suimfx.com'
  const loginUrl = admin?.customDomain
    ? `https://${admin.customDomain}/login`
    : admin?.urlSlug ? `${base}/${admin.urlSlug}/login` : `${base}/login`

  const users = await User.find({
    assignedAdmin: adminId,
    isBanned: { $ne: true },
    isBlocked: { $ne: true },
    email: { $exists: true, $ne: '' },
  }).select('_id firstName email').lean()

  for (const user of users) {
    const stat = await buildStatement(user, start, end)
    // A dormant, empty account gets nothing: a weekly "0 trades, $0.00" is
    // what gets a sending domain marked as spam.
    if (!stat.totalTrades && !stat.deposits && !stat.withdrawals && stat.closingBalance <= 0) {
      result.skipped++
      continue
    }
    result.candidates++
    if (limit && result.sent + result.failed >= limit) break

    const to = previewTo || user.email
    const r = await sendTemplateEmail('weekly_statement', to, toVariables(user, stat, start, end, loginUrl), adminId)
    if (r.success) result.sent++
    else {
      result.failed++
      result.lastError = r.message
    }
    await sleep(SEND_GAP_MS)
  }
  return result
}

/** Every tenant that has switched the statement on. The cron entry point. */
export async function runWeeklyStatements(now = new Date()) {
  const rows = await EmailSettings.find({ weeklyStatementEnabled: true, smtpEnabled: true }).select('adminId').lean()
  const out = []
  for (const row of rows) {
    const brand = row.adminId ? (await Admin.findById(row.adminId).select('brandName').lean())?.brandName : 'PLATFORM'
    const r = await sendWeeklyStatements({ adminId: row.adminId || null, now })
    console.log(`[WeeklyStatement] ${brand}: sent ${r.sent}, failed ${r.failed}, skipped ${r.skipped}` +
      (r.lastError ? ` (last error: ${r.lastError})` : ''))
    out.push({ brand, ...r })
  }
  if (!rows.length) console.log('[WeeklyStatement] no tenant has it enabled')
  return out
}

export default { runWeeklyStatements, sendWeeklyStatements, buildStatement, lastWeekRange }
