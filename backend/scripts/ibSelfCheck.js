/**
 * Asserts the tenant rules the IB payout depends on. Every one of these was
 * either broken or one edit away from breaking, and none of them shows up in
 * the UI until money has already gone to the wrong place:
 *
 *   - an IB is paid from a plan owned by their OWN broker
 *   - a commission chain never crosses from one broker to another
 *   - getDefaultPlan(x) returns a plan owned by x, never "whichever Default
 *     the collection happened to return first"
 *
 * Read-only. Run: node scripts/ibSelfCheck.js
 */
import mongoose from 'mongoose'
import dotenv from 'dotenv'
import path from 'path'
import { fileURLToPath } from 'url'

dotenv.config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.env') })

const { default: Admin } = await import('../models/Admin.js')
const { default: User } = await import('../models/User.js')
const { default: IBPlan } = await import('../models/IBPlanNew.js')

await mongoose.connect(process.env.MONGODB_URI)

const owner = async (id) =>
  id ? ((await Admin.findById(id).select('brandName').lean())?.brandName || String(id)) : 'PLATFORM'
const same = (a, b) => String(a || '') === String(b || '')

let failures = 0
const check = async (name, fn) => {
  const bad = await fn()
  if (bad.length === 0) {
    console.log(`  ok    ${name}`)
  } else {
    failures += bad.length
    console.log(`  FAIL  ${name}  (${bad.length})`)
    for (const line of bad.slice(0, 10)) console.log(`          ${line}`)
    if (bad.length > 10) console.log(`          ... and ${bad.length - 10} more`)
  }
}

console.log('IB payout self-check\n')

await check('every IB plan id belongs to that IB\'s own broker', async () => {
  const bad = []
  const ibs = await User.find({ isIB: true, ibPlanId: { $ne: null } })
    .select('firstName email assignedAdmin ibPlanId').lean()
  for (const ib of ibs) {
    const plan = await IBPlan.findById(ib.ibPlanId).select('adminId name').lean()
    const who = ib.firstName || ib.email
    if (!plan) { bad.push(`${who}: plan ${ib.ibPlanId} no longer exists`); continue }
    if (!same(plan.adminId, ib.assignedAdmin)) {
      bad.push(`${who}: belongs to ${await owner(ib.assignedAdmin)} but holds ${await owner(plan.adminId)}'s plan`)
    }
  }
  return bad
})

await check('no commission chain crosses brokers', async () => {
  const bad = []
  const referred = await User.find({ parentIBId: { $ne: null } })
    .select('email assignedAdmin parentIBId').lean()
  for (const u of referred) {
    const parent = await User.findById(u.parentIBId).select('firstName assignedAdmin').lean()
    if (!parent) continue
    if (!same(parent.assignedAdmin, u.assignedAdmin)) {
      bad.push(`${u.email} (${await owner(u.assignedAdmin)}) sits under an IB of ${await owner(parent.assignedAdmin)}`)
    }
  }
  return bad
})

await check('getDefaultPlan returns a plan owned by the broker asked for', async () => {
  const bad = []
  const admins = await Admin.find().select('_id brandName').lean()
  for (const a of [...admins, { _id: null, brandName: 'PLATFORM' }]) {
    const plan = await IBPlan.getDefaultPlan(a._id)
    if (!same(plan?.adminId, a._id)) {
      bad.push(`asked for ${a.brandName}, got ${await owner(plan?.adminId)}'s plan`)
    }
  }
  return bad
})

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} problem(s) found`)

await mongoose.disconnect()
process.exit(failures === 0 ? 0 : 1)
