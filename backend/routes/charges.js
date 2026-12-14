import express from 'express'
import Charges from '../models/Charges.js'
import AccountType from '../models/AccountType.js'
import Admin from '../models/Admin.js'
import { verifyAdminToken } from '../middleware/rbac.js'
import { refreshSpreadConfig } from '../services/spreadService.js'

const router = express.Router()

// GET /api/charges/spreads - Get spreads for all instruments (for display in trading UI)
router.get('/spreads', async (req, res) => {
  try {
    const { userId, accountTypeId, adminId } = req.query

    // Frontend omits adminId for Super-Admin users (those without assignedAdmin).
    // Without explicit resolution, every sub-admin's spreads would be returned and
    // displayed to Super-Admin users — fall back to the Super Admin's id so the
    // UI only shows spreads that actually apply at trade execution.
    let effectiveAdminId = adminId || null
    if (!effectiveAdminId) {
      const superAdmin = await Admin.findOne({ role: 'SUPER_ADMIN' }).select('_id').lean()
      effectiveAdminId = superAdmin?._id?.toString() || null
    }

    // Filter by adminId: use tenant-specific charges + fallback to legacy global (adminId null/missing)
    // An explicit zero (spreadOverride) must be returned too — otherwise the UI
    // drops it and falls back to showing the SEGMENT/GLOBAL spread the admin cleared.
    let spreadQuery = {
      isActive: true,
      $and: [
        { $or: [{ spreadValue: { $gt: 0 } }, { spreadOverride: true }, { commissionValue: { $gt: 0 } }, { commissionOverride: true }] },
        {
          $or: [
            ...(effectiveAdminId ? [{ adminId: effectiveAdminId }] : []),
            { adminId: null },
            { adminId: { $exists: false } }
          ]
        }
      ]
    }
    
    // Newest first, exactly as getChargesForTrade reads them. A broker who
    // saved the spread and the commission on separate days has more than one
    // row for the same instrument, and without this the oldest one won: the
    // engine charged the commission they had just set while the app showed the
    // zero they set a week earlier.
    const charges = await Charges.find(spreadQuery)
      .sort({ createdAt: -1 })
    
    // Build a map of symbol -> spread (respecting hierarchy)
    const spreadMap = {}
    
    // Priority order: USER > INSTRUMENT > ACCOUNT_TYPE > SEGMENT > GLOBAL
    const priorityOrder = { 'USER': 1, 'INSTRUMENT': 2, 'ACCOUNT_TYPE': 3, 'SEGMENT': 4, 'GLOBAL': 5 }

    const segmentSymbols = {
      'Forex': ['EURUSD','GBPUSD','USDJPY','USDCHF','AUDUSD','NZDUSD','USDCAD','EURGBP','EURJPY',
        'GBPJPY','EURCHF','EURAUD','EURCAD','GBPAUD','GBPCAD','AUDCAD','AUDJPY','CADJPY','CHFJPY',
        'NZDJPY','AUDNZD','CADCHF','GBPCHF','GBPNZD','EURNZD','NZDCAD','NZDCHF','AUDCHF'],
      'Metals': ['XAUUSD','XAGUSD','XPTUSD','XPDUSD','XAUEUR','XAUAUD','XAUGBP','XAUCHF','XAUJPY','XAGEUR'],
      'Crypto': ['BTCUSD','ETHUSD','LTCUSD','XRPUSD','BCHUSD','BNBUSD','SOLUSD','ADAUSD','DOGEUSD',
        'DOTUSD','MATICUSD','AVAXUSD','LINKUSD','SHIBUSD','XLMUSD','TRXUSD','UNIUSD','ATOMUSD',
        'ETCUSD','PEPEUSD','ARBUSD','OPUSD','SUIUSD','APTUSD','INJUSD','TONUSD','HBARUSD'],
      'Indices': ['US30','US500','NAS100','DAX','CAC40','AUS200','EU50','AEX','CN50'],
      'Energy': ['USOIL','UKOIL','NGAS','BRENT','WTI']
    }
    const allSymbols = Object.values(segmentSymbols).flat()

    // Spread and commission are resolved per field, the way the engine merges
    // them: a broker can set the spread per instrument and the commission
    // globally, and the trader must be shown both, not whichever level won.
    const wins = (held, level, hasAdmin) => {
      if (!held) return true
      if (priorityOrder[level] < priorityOrder[held.level]) return true
      return priorityOrder[level] === priorityOrder[held.level] && hasAdmin && !held.hasAdmin
    }

    const setSpread = (symbol, charge) => {
      const e = spreadMap[symbol] || (spreadMap[symbol] = {})
      const hasAdmin = !!charge.adminId
      if (charge.spreadValue > 0 || charge.spreadOverride) {
        if (wins(e._sp, charge.level, hasAdmin)) {
          e.spread = charge.spreadValue
          e.spreadType = charge.spreadType
          e.level = charge.level
          e.hasAdmin = hasAdmin
          e._sp = { level: charge.level, hasAdmin }
        }
      }
      if (charge.commissionValue > 0 || charge.commissionOverride) {
        if (wins(e._cm, charge.level, hasAdmin)) {
          e.commission = charge.commissionValue
          e.commissionType = charge.commissionType
          e.commissionLevel = charge.level
          e._cm = { level: charge.level, hasAdmin }
        }
      }
    }

    for (const charge of charges) {
      // A USER-level row belongs to one trader, and USER outranks every other
      // level - without this, one trader's custom spread was displayed to every
      // user of the tenant.
      if (charge.level === 'USER' && String(charge.userId || '') !== String(userId || '')) continue
      if (charge.instrumentSymbol) {
        // Instrument-specific charge
        setSpread(charge.instrumentSymbol, charge)
      } else if (charge.segment) {
        // Segment-level charge - apply to all instruments in that segment
        const symbols = segmentSymbols[charge.segment] || []
        for (const symbol of symbols) setSpread(symbol, charge)
      } else {
        // No instrument, no segment = applies to ALL instruments (GLOBAL, ACCOUNT_TYPE global, etc.)
        for (const symbol of allSymbols) setSpread(symbol, charge)
      }
    }
    
    for (const entry of Object.values(spreadMap)) {
      delete entry._sp
      delete entry._cm
    }

    res.json({ success: true, spreads: spreadMap })
  } catch (error) {
    console.error('Error fetching spreads:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

const CHARGE_KINDS = ['commission', 'spread', 'swap']

/** Absent means shown: a broker that has never touched this itemises everything. */
const readVisibility = (admin) => Object.fromEntries(
  CHARGE_KINDS.map(k => [k, admin?.chargeVisibility?.[k] !== false])
)

// GET /api/charges/visibility - Which charges this broker itemises to its users
router.get('/visibility', verifyAdminToken, async (req, res) => {
  try {
    const Admin = (await import('../models/Admin.js')).default
    const admin = await Admin.findById(req.admin?._id).select('chargeVisibility').lean()
    res.json({ success: true, chargeVisibility: readVisibility(admin) })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
})

// PUT /api/charges/visibility - Turn one kind of charge line on or off.
// Display only: the charge is applied either way, and every figure the user
// sees is already net of it, so this hides the breakdown rather than the cost.
router.put('/visibility', verifyAdminToken, async (req, res) => {
  try {
    const { type, value } = req.body
    if (!CHARGE_KINDS.includes(type)) {
      return res.status(400).json({ success: false, message: `type must be one of ${CHARGE_KINDS.join(', ')}` })
    }
    if (typeof value !== 'boolean') {
      return res.status(400).json({ success: false, message: 'value must be true or false' })
    }

    const Admin = (await import('../models/Admin.js')).default
    const admin = await Admin.findById(req.admin?._id)
    if (!admin) return res.status(404).json({ success: false, message: 'Admin not found' })

    // Assign through a fresh object: a nested default that was never written
    // leaves the subdocument absent, and setting one key on it would be lost.
    admin.chargeVisibility = { ...readVisibility(admin), [type]: value }
    await admin.save()
    console.log(`[Charges] ${admin.email} set ${type} visibility to ${value ? 'SHOWN' : 'HIDDEN'}`)

    res.json({
      success: true,
      chargeVisibility: readVisibility(admin),
      message: value
        ? `Users will see ${type} listed on their trades`
        : `${type} is hidden from users. It is still charged and is already included in the P&L they see.`
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
})

// GET /api/charges - Get all charges with optional filters
router.get('/', verifyAdminToken, async (req, res) => {
  try {
    const { segment, level, instrumentSymbol, userId } = req.query
    
    let query = { isActive: true }
    
    // Each admin sees only their own charges
    query.adminId = req.admin._id
    
    // Include charges for specific segment OR null segment (applies to all)
    if (segment) {
      query.$and = query.$and || []
      query.$and.push({ $or: [{ segment: segment }, { segment: null }] })
    }
    if (level) query.level = level
    if (instrumentSymbol) query.instrumentSymbol = instrumentSymbol
    if (userId) query.userId = userId

    const charges = await Charges.find(query)
      .populate('userId', 'name email mobile')
      .sort({ level: 1, createdAt: -1 })
    res.json({ success: true, charges })
  } catch (error) {
    console.error('Error fetching charges:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// GET /api/charges/:id - Get single charge
router.get('/:id', verifyAdminToken, async (req, res) => {
  try {
    const charge = await Charges.findById(req.params.id)
    if (!charge) {
      return res.status(404).json({ success: false, message: 'Charge not found' })
    }
    // Admin can only view their own charges; Super Admin can view any
    if (req.userType !== 'SUPER_ADMIN' && charge.adminId?.toString() !== req.admin._id.toString()) {
      return res.status(403).json({ success: false, message: 'Access denied' })
    }
    res.json({ success: true, charge })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
})

// POST /api/charges - Create new charge
router.post('/', verifyAdminToken, async (req, res) => {
  try {
    const {
      level,
      userId,
      instrumentSymbol,
      segment,
      accountTypeId,
      spreadType,
      spreadValue,
      spreadOverride,
      commissionType,
      commissionValue,
      commissionOnBuy,
      commissionOnSell,
      commissionOnClose,
      commissionOverride,
      swapLong,
      swapShort,
      swapType
    } = req.body

    if (!level) {
      return res.status(400).json({ success: false, message: 'Level is required' })
    }

    // One row per target, not one per save. Saving the same instrument four
    // times used to leave four rows, and getChargesForTrade then merged them in
    // createdAt order, so what a broker actually charged depended on which of
    // their own stale rows happened to be newest.
    const target = {
      adminId: req.admin._id,
      level,
      userId: userId || null,
      instrumentSymbol: instrumentSymbol || null,
      segment: segment || null,
      accountTypeId: accountTypeId || null
    }
    let charge = await Charges.findOne(target).sort({ createdAt: -1 })
    if (!charge) charge = new Charges({ ...target, isActive: true })

    // Only the fields the caller actually sent. The three charge dialogs share
    // one form object, so a Spread save used to carry commissionValue: 0 and the
    // rule below turned that into an explicit override - configuring a spread
    // silently zeroed the instrument's commission, and vice versa.
    if (spreadValue !== undefined) {
      charge.spreadValue = Number(spreadValue)
      charge.spreadType = spreadType || charge.spreadType || 'FIXED'
      // An explicit 0 on a specific level means "no spread here", not "inherit
      // from GLOBAL/SEGMENT".
      charge.spreadOverride = spreadOverride !== undefined
        ? !!spreadOverride
        : (Number(spreadValue) === 0 && ['USER', 'INSTRUMENT', 'SEGMENT', 'ACCOUNT_TYPE'].includes(level))
    }

    if (commissionValue !== undefined) {
      charge.commissionValue = Number(commissionValue)
      charge.commissionType = commissionType || charge.commissionType || 'PER_LOT'
      charge.commissionOnBuy = commissionOnBuy !== false
      charge.commissionOnSell = commissionOnSell !== false
      charge.commissionOnClose = commissionOnClose || false
      charge.commissionOverride = commissionOverride !== undefined
        ? !!commissionOverride
        : (Number(commissionValue) === 0 && ['USER', 'INSTRUMENT'].includes(level))
    }

    if (swapLong !== undefined || swapShort !== undefined) {
      charge.swapLong = swapLong || 0
      charge.swapShort = swapShort || 0
      charge.swapType = swapType || charge.swapType || 'POINTS'
    }

    charge.isActive = true
    await charge.save()

    // Sync spread to AccountType if this is an ACCOUNT_TYPE level charge
    if (level === 'ACCOUNT_TYPE' && accountTypeId && spreadValue > 0) {
      await AccountType.findByIdAndUpdate(accountTypeId, { 
        minSpread: spreadValue,
        commission: commissionValue || 0
      })
      console.log(`Synced spread ${spreadValue} and commission ${commissionValue || 0} to AccountType ${accountTypeId}`)
    }

    // Drop the live-quote spread cache so the new config applies immediately
    // instead of after the 30s refresh window.
    refreshSpreadConfig().catch(() => {})

    res.json({ success: true, message: 'Charge created', charge })
  } catch (error) {
    console.error('Error creating charge:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// PUT /api/charges/:id - Update charge
router.put('/:id', verifyAdminToken, async (req, res) => {
  try {
    const {
      level,
      userId,
      instrumentSymbol,
      segment,
      accountTypeId,
      spreadType,
      spreadValue,
      spreadOverride,
      commissionType,
      commissionValue,
      commissionOnBuy,
      commissionOnSell,
      commissionOnClose,
      commissionOverride,
      swapLong,
      swapShort,
      swapType,
      isActive
    } = req.body

    const charge = await Charges.findById(req.params.id)
    if (!charge) {
      return res.status(404).json({ success: false, message: 'Charge not found' })
    }
    if (req.userType !== 'SUPER_ADMIN' && charge.adminId?.toString() !== req.admin._id.toString()) {
      return res.status(403).json({ success: false, message: 'Access denied' })
    }

    if (level !== undefined) charge.level = level
    if (userId !== undefined) charge.userId = userId || null
    if (instrumentSymbol !== undefined) charge.instrumentSymbol = instrumentSymbol || null
    if (segment !== undefined) charge.segment = segment || null
    if (accountTypeId !== undefined) charge.accountTypeId = accountTypeId || null
    if (spreadType !== undefined) charge.spreadType = spreadType
    if (spreadValue !== undefined) {
      charge.spreadValue = Number(spreadValue)
      // Mirror the commission rule: setting 0 on a specific level means "no spread
      // here", so mark it as an explicit override rather than letting the merge
      // treat it as unset and inherit the old GLOBAL/SEGMENT value.
      if (spreadOverride !== undefined) {
        charge.spreadOverride = !!spreadOverride
      } else if (Number(spreadValue) === 0 && ['USER', 'INSTRUMENT', 'SEGMENT', 'ACCOUNT_TYPE'].includes(charge.level)) {
        charge.spreadOverride = true
      } else if (Number(spreadValue) > 0) {
        charge.spreadOverride = false
      }
    }
    if (commissionType !== undefined) charge.commissionType = commissionType
    if (commissionValue !== undefined) {
      charge.commissionValue = Number(commissionValue)
      // Auto-enable override when admin explicitly sets 0 on USER/INSTRUMENT level
      if (commissionOverride !== undefined) {
        charge.commissionOverride = !!commissionOverride
      } else if (Number(commissionValue) === 0 && ['USER', 'INSTRUMENT'].includes(charge.level)) {
        charge.commissionOverride = true
      } else if (Number(commissionValue) > 0) {
        charge.commissionOverride = false
      }
    }
    if (commissionOnBuy !== undefined) charge.commissionOnBuy = commissionOnBuy
    if (commissionOnSell !== undefined) charge.commissionOnSell = commissionOnSell
    if (commissionOnClose !== undefined) charge.commissionOnClose = commissionOnClose
    if (swapLong !== undefined) charge.swapLong = swapLong
    if (swapShort !== undefined) charge.swapShort = swapShort
    if (swapType !== undefined) charge.swapType = swapType
    if (isActive !== undefined) charge.isActive = isActive

    await charge.save()

    // Sync spread to AccountType if this is an ACCOUNT_TYPE level charge.
    // A cleared (0) spread must sync too, otherwise AccountType.minSpread keeps
    // displaying the stale value the admin just removed.
    if (charge.level === 'ACCOUNT_TYPE' && charge.accountTypeId) {
      const updateData = {}
      if (charge.spreadValue > 0 || charge.spreadOverride) updateData.minSpread = charge.spreadValue
      if (charge.commissionValue > 0 || charge.commissionOverride) updateData.commission = charge.commissionValue

      if (Object.keys(updateData).length > 0) {
        await AccountType.findByIdAndUpdate(charge.accountTypeId, updateData)
        console.log(`Synced spread/commission to AccountType ${charge.accountTypeId}:`, updateData)
      }
    }

    refreshSpreadConfig().catch(() => {})

    res.json({ success: true, message: 'Charge updated', charge })
  } catch (error) {
    console.error('Error updating charge:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// DELETE /api/charges/:id - Delete charge
router.delete('/:id', verifyAdminToken, async (req, res) => {
  try {
    const charge = await Charges.findById(req.params.id)
    if (!charge) {
      return res.status(404).json({ success: false, message: 'Charge not found' })
    }
    if (req.userType !== 'SUPER_ADMIN' && charge.adminId?.toString() !== req.admin._id.toString()) {
      return res.status(403).json({ success: false, message: 'Access denied' })
    }

    await Charges.findByIdAndDelete(req.params.id)
    refreshSpreadConfig().catch(() => {})
    res.json({ success: true, message: 'Charge deleted' })
  } catch (error) {
    console.error('Error deleting charge:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

export default router
