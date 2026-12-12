/**
 * Creates (or refreshes) the weekly_statement email template.
 *
 * Templates live in the database and are shared by every tenant — the brand
 * comes from {{platformName}}, which emailService fills from the recipient's
 * own broker. So this carries no brand name of its own.
 *
 * Run: node scripts/seedWeeklyStatementTemplate.mjs
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import EmailTemplate from '../models/EmailTemplate.js'

const SLUG = 'weekly_statement'

const row = (label, value, color = '#fff') => `
          <tr>
            <td style="padding: 10px 0; color: #8b8b9e; font-size: 14px;">${label}</td>
            <td style="padding: 10px 0; color: ${color}; font-size: 14px; font-weight: bold; text-align: right;">${value}</td>
          </tr>`

const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin: 0; padding: 0; background-color: #0a0a0a; font-family: Arial, sans-serif;">
  <div style="max-width: 600px; margin: 0 auto; padding: 40px 20px;">
    <div style="background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%); border-radius: 16px; padding: 40px; border: 1px solid #333;">

      <div style="text-align: center; margin-bottom: 30px;">
        <h1 style="color: #fff; margin: 0; font-size: 24px;">{{platformName}}</h1>
      </div>

      <div style="text-align: center; margin-bottom: 20px;">
        <span style="display: inline-block; background: #3b82f6; color: #fff; padding: 8px 16px; border-radius: 20px; font-size: 14px; font-weight: bold;">Weekly Statement</span>
      </div>

      <h2 style="color: #fff; margin: 0 0 8px; font-size: 20px; text-align: center;">{{periodStart}} &ndash; {{periodEnd}}</h2>
      <p style="color: #8b8b9e; margin: 0 0 24px; font-size: 13px; text-align: center;">Your trading week at a glance</p>

      <p style="color: #aaa; margin: 0 0 24px; line-height: 1.6;">Hi {{firstName}}, here is how last week went.</p>

      <div style="background: #0f0f23; border-radius: 12px; padding: 24px; margin-bottom: 20px; text-align: center;">
        <p style="color: #8b8b9e; margin: 0 0 6px; font-size: 13px;">Net {{pnlWord}}</p>
        <p style="color: {{pnlColor}}; margin: 0; font-size: 34px; font-weight: bold;">{{netPnl}}</p>
        <p style="color: #8b8b9e; margin: 8px 0 0; font-size: 13px;">from {{totalTrades}} closed trade(s)</p>
      </div>

      <div style="background: #0f0f23; border-radius: 12px; padding: 8px 20px; margin-bottom: 20px;">
        <table style="width: 100%; border-collapse: collapse;">${row('Trades closed', '{{totalTrades}}')}${row('In profit', '{{winTrades}}', '#22c55e')}${row('In loss', '{{lossTrades}}', '#ef4444')}${row('Volume traded', '{{lots}} lots')}
        </table>
      </div>

      <div style="background: #0f0f23; border-radius: 12px; padding: 8px 20px; margin-bottom: 28px;">
        <table style="width: 100%; border-collapse: collapse;">${row('Deposits', '{{deposits}}', '#22c55e')}${row('Withdrawals', '{{withdrawals}}')}${row('Closing balance', '{{closingBalance}}')}
        </table>
      </div>

      <div style="text-align: center; margin-bottom: 28px;">
        <a href="{{loginUrl}}" style="display: inline-block; background: #3b82f6; color: #fff; text-decoration: none; padding: 14px 32px; border-radius: 8px; font-weight: bold; font-size: 15px;">Open your account</a>
      </div>

      <p style="color: #6b6b7e; margin: 0 0 6px; line-height: 1.6; font-size: 12px; text-align: center;">
        Closing balance is your wallet plus every live trading account, as of the time this was sent. Figures are indicative; your account history is the record.
      </p>
      <p style="color: #6b6b7e; margin: 0; line-height: 1.6; font-size: 12px; text-align: center;">
        Questions? Write to <a href="mailto:{{supportEmail}}" style="color: #3b82f6;">{{supportEmail}}</a>.
      </p>

    </div>
    <p style="color: #444; text-align: center; font-size: 12px; margin-top: 24px;">&copy; {{year}} {{platformName}}. Trading carries risk.</p>
  </div>
</body>
</html>`

await mongoose.connect(process.env.MONGODB_URI)

const existing = await EmailTemplate.findOne({ slug: SLUG })
const doc = {
  name: 'Weekly Trading Statement',
  slug: SLUG,
  subject: 'Your weekly statement: {{periodStart}} - {{periodEnd}}',
  htmlContent: html,
  isEnabled: true,
  variables: ['firstName', 'periodStart', 'periodEnd', 'totalTrades', 'winTrades', 'lossTrades',
    'netPnl', 'pnlColor', 'pnlWord', 'lots', 'deposits', 'withdrawals', 'closingBalance',
    'platformName', 'supportEmail', 'loginUrl', 'year'],
}

if (existing) {
  // Keep whatever a broker edited in the admin UI; only refresh if asked.
  if (process.argv.includes('--force')) {
    await EmailTemplate.updateOne({ slug: SLUG }, { $set: doc })
    console.log('weekly_statement template overwritten')
  } else {
    console.log('weekly_statement template already exists (pass --force to overwrite)')
  }
} else {
  await EmailTemplate.create(doc)
  console.log('weekly_statement template created')
}
process.exit(0)
