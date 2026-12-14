import express from 'express'
import crypto from 'crypto'
import User from '../models/User.js'
import Trade from '../models/Trade.js'
import TradingAccount from '../models/TradingAccount.js'
import lpService from '../services/lpService.js'
import LpSettings from '../models/LpSettings.js'
import MtSettings from '../models/MtSettings.js'
import Mt5Account from '../models/Mt5Account.js'
import dotenv from 'dotenv'
import { verifyAdminToken, requireSidebarPermission, PERMISSIONS } from '../middleware/rbac.js'
import { getAdminUserIds } from '../utils/adminFilter.js'
import { getAllLpPrices } from './lpIntegration.js'

dotenv.config()

const router = express.Router()

router.use(verifyAdminToken)
router.use(requireSidebarPermission(PERMISSIONS.SIDEBAR.BOOK_MANAGEMENT))

// DB-backed cache of the saved LP settings. Loaded once at startup from the
// LpSettings collection and refreshed on every save. Priority everywhere:
//   saved DB value  →  env var  →  empty (NO hard-coded corecen default).
let lpSettingsCache = null

// Load persisted LP settings from MongoDB into the cache + lpService. Mongoose
// buffers this until the connection is ready, so it is safe to call at import.
const loadLpSettingsFromDb = async () => {
  try {
    const doc = await LpSettings.findOne({ key: 'lp_config' }).lean()
    if (doc) {
      lpSettingsCache = {
        lpApiUrl: doc.lpApiUrl || '',
        corecenWsUrl: doc.corecenWsUrl || '',
        lpApiKey: doc.lpApiKey || '',
        lpApiSecret: doc.lpApiSecret || '',
      }
      lpService.updateConfig({
        apiUrl: lpSettingsCache.lpApiUrl,
        apiKey: lpSettingsCache.lpApiKey,
        apiSecret: lpSettingsCache.lpApiSecret,
      })
      console.log('[Book Management] LP settings loaded from DB →', lpSettingsCache.lpApiUrl || '(no url)')
    }
  } catch (e) {
    console.warn('[Book Management] loadLpSettingsFromDb failed:', e.message)
  }
}

// Get LP settings — DB-saved value wins, then env, then empty.
const getLpSettings = () => {
  const c = lpSettingsCache || {}
  return {
    lpApiKey: c.lpApiKey || process.env.LP_API_KEY || '',
    lpApiSecret: c.lpApiSecret || process.env.LP_API_SECRET || '',
    lpApiUrl: c.lpApiUrl || process.env.LP_API_URL || '',
    corecenWsUrl: c.corecenWsUrl || process.env.CORECEN_WS_URL || '',
    enabled: !!(c.lpApiKey || process.env.LP_API_KEY)
  }
}

// Persist LP config to DB + cache + lpService.
const updateLpConfig = async (config) => {
  const merged = {
    lpApiUrl: config.apiUrl != null ? config.apiUrl : (lpSettingsCache?.lpApiUrl || ''),
    corecenWsUrl: config.wsUrl != null ? config.wsUrl : (lpSettingsCache?.corecenWsUrl || ''),
    lpApiKey: config.apiKey != null ? config.apiKey : (lpSettingsCache?.lpApiKey || ''),
    lpApiSecret: config.apiSecret != null ? config.apiSecret : (lpSettingsCache?.lpApiSecret || ''),
  }
  lpSettingsCache = merged
  // Persist so it survives refresh + restart.
  try {
    await LpSettings.findOneAndUpdate(
      { key: 'lp_config' },
      { $set: { ...merged, key: 'lp_config' } },
      { upsert: true, new: true }
    )
  } catch (e) {
    console.error('[Book Management] Failed to persist LP settings:', e.message)
  }
  // Sync with lpService so the trade engine uses the updated config.
  lpService.updateConfig({ apiUrl: merged.lpApiUrl, apiKey: merged.lpApiKey, apiSecret: merged.lpApiSecret })
  console.log('[Book Management] LP config saved (DB) →', merged.lpApiUrl || '(no url)')
}

// Get current LP config (for outbound LP calls / status checks).
const getCurrentLpConfig = () => {
  const c = lpSettingsCache || {}
  return {
    apiUrl: c.lpApiUrl || process.env.LP_API_URL || '',
    apiKey: c.lpApiKey || process.env.LP_API_KEY || '',
    apiSecret: c.lpApiSecret || process.env.LP_API_SECRET || ''
  }
}

// Detects masked / placeholder values the UI sends back when the admin did not
// re-type the secret (e.g. "lpk_xxxx...", "••••", "*****...1234", "abc...xyz").
const isMaskedValue = (v) => {
  if (!v) return true
  return /[•*]/.test(v) || v.includes('...') || /x{4,}/i.test(v)
}

// Load persisted settings at startup.
loadLpSettingsFromDb()

// Get all users with book type info
router.get('/users', async (req, res) => {
  try {
    const { search, bookType, page = 1, limit = 20 } = req.query

    let query = {}

    // Filter by admin's users (both ADMIN and SUPER_ADMIN)
    if (req.admin.role === 'ADMIN') {
      query.assignedAdmin = req.admin._id
    } else {
      query.$or = [{ assignedAdmin: null }, { assignedAdmin: { $exists: false } }]
    }

    if (search) {
      const searchFilter = [
        { firstName: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } }
      ]
      if (query.$or) {
        // Combine admin filter $or with search $or using $and
        const adminFilter = query.$or
        delete query.$or
        query.$and = [{ $or: adminFilter }, { $or: searchFilter }]
      } else {
        query.$or = searchFilter
      }
    }

    if (bookType && ['A', 'B'].includes(bookType)) {
      query.bookType = bookType
    }

    const skip = (parseInt(page) - 1) * parseInt(limit)

    const users = await User.find(query)
      .select('firstName email phone bookType reverseHedge bookChangedAt createdAt isBlocked')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean()

    // Get trading account count and total trades for each user
    const usersWithStats = await Promise.all(users.map(async (user) => {
      const accountCount = await TradingAccount.countDocuments({ userId: user._id })
      const totalTrades = await Trade.countDocuments({ userId: user._id })
      const openTrades = await Trade.countDocuments({ userId: user._id, status: 'OPEN' })

      return {
        ...user,
        accountCount,
        totalTrades,
        openTrades
      }
    }))

    const total = await User.countDocuments(query)

    res.json({
      success: true,
      users: usersWithStats,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    })
  } catch (error) {
    console.error('Error fetching users for book management:', error)
    res.status(500).json({ success: false, message: 'Server error' })
  }
})

// Toggle user book type (A/B)
router.put('/users/:userId/book-type', async (req, res) => {
  try {
    const { userId } = req.params
    const { bookType } = req.body

    if (!['A', 'B'].includes(bookType)) {
      return res.status(400).json({ success: false, message: 'Invalid book type. Must be A or B' })
    }

    const user = await User.findById(userId)
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }

    // Admin can only switch their assigned users
    if (req.admin.role === 'ADMIN' && user.assignedAdmin?.toString() !== req.admin._id.toString()) {
      return res.status(403).json({ success: false, message: 'Access denied' })
    }

    const previousBookType = user.bookType

    user.bookType = bookType
    user.bookChangedAt = new Date()
    await user.save()

    res.json({
      success: true,
      message: `User moved from ${previousBookType}-Book to ${bookType}-Book`,
      user: {
        _id: user._id,
        firstName: user.firstName,
        email: user.email,
        bookType: user.bookType,
        bookChangedAt: user.bookChangedAt
      }
    })
  } catch (error) {
    console.error('Error updating user book type:', error)
    res.status(500).json({ success: false, message: 'Server error' })
  }
})

// Bulk update book type for multiple users
// PUT /api/book-management/users/:userId/reverse - mirror this user's hedge
router.put('/users/:userId/reverse', async (req, res) => {
  try {
    const { userId } = req.params
    const { reverseHedge } = req.body

    if (typeof reverseHedge !== 'boolean') {
      return res.status(400).json({ success: false, message: 'reverseHedge must be true or false' })
    }

    const user = await User.findById(userId)
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }

    // Same tenant rule as the book switch: an ADMIN only touches their own users.
    if (req.admin.role === 'ADMIN' && user.assignedAdmin?.toString() !== req.admin._id.toString()) {
      return res.status(403).json({ success: false, message: 'Access denied' })
    }

    user.reverseHedge = reverseHedge
    await user.save()

    console.log(`[Book Management] ${user.email} reverse hedging ${reverseHedge ? 'ON' : 'OFF'}`)

    res.json({
      success: true,
      message: reverseHedge
        ? 'Reverse hedging on — new trades go to MT5 on the opposite side'
        : 'Reverse hedging off — hedges follow the client again',
      user: { _id: user._id, bookType: user.bookType, reverseHedge: user.reverseHedge }
    })
  } catch (error) {
    console.error('Error setting reverse hedge:', error)
    res.status(500).json({ success: false, message: 'Error setting reverse hedge' })
  }
})

router.put('/users/bulk-book-type', async (req, res) => {
  try {
    const { userIds, bookType } = req.body

    if (!Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({ success: false, message: 'User IDs array is required' })
    }

    if (!['A', 'B'].includes(bookType)) {
      return res.status(400).json({ success: false, message: 'Invalid book type. Must be A or B' })
    }

    const result = await User.updateMany(
      { _id: { $in: userIds } },
      {
        $set: {
          bookType,
          bookChangedAt: new Date()
        }
      }
    )

    res.json({
      success: true,
      message: `${result.modifiedCount} users moved to ${bookType}-Book`,
      modifiedCount: result.modifiedCount
    })
  } catch (error) {
    console.error('Error bulk updating book type:', error)
    res.status(500).json({ success: false, message: 'Server error' })
  }
})

// Get book statistics
router.get('/stats', async (req, res) => {
  try {
    let userQuery = {}
    
    // Filter by admin's users (both ADMIN and SUPER_ADMIN)
    if (req.admin.role === 'ADMIN') {
      userQuery.assignedAdmin = req.admin._id
    } else {
      userQuery.$or = [{ assignedAdmin: null }, { assignedAdmin: { $exists: false } }]
    }
    const userIds = await getAdminUserIds(req.admin)
    
    const aBookUsers = await User.countDocuments({ ...userQuery, bookType: 'A' })
    const bBookUsers = await User.countDocuments({ ...userQuery, bookType: 'B' })

    const aBookTradeQuery = { bookType: 'A', status: 'OPEN' }
    const bBookTradeQuery = { bookType: 'B', status: 'OPEN' }
    
    // Scope to this admin's users even when they have none, or the counts
    // below fall back to every tenant's open trades.
    aBookTradeQuery.userId = { $in: userIds || [] }
    bBookTradeQuery.userId = { $in: userIds || [] }
    
    const aBookTrades = await Trade.countDocuments(aBookTradeQuery)
    const bBookTrades = await Trade.countDocuments(bBookTradeQuery)

    const aBookVolume = await Trade.aggregate([
      { $match: aBookTradeQuery },
      { $group: { _id: null, total: { $sum: '$quantity' } } }
    ])

    const bBookVolume = await Trade.aggregate([
      { $match: bBookTradeQuery },
      { $group: { _id: null, total: { $sum: '$quantity' } } }
    ])

    res.json({
      success: true,
      stats: {
        aBook: {
          users: aBookUsers,
          openTrades: aBookTrades,
          volume: aBookVolume[0]?.total || 0
        },
        bBook: {
          users: bBookUsers,
          openTrades: bBookTrades,
          volume: bBookVolume[0]?.total || 0
        }
      }
    })
  } catch (error) {
    console.error('Error fetching book stats:', error)
    res.status(500).json({ success: false, message: 'Server error' })
  }
})

// Get A-Book positions (open trades) - Optimized for high volume
router.get('/a-book/positions', async (req, res) => {
  try {
    const { page = 1, limit = 100, symbol } = req.query

    let query = { bookType: 'A', status: 'OPEN' }
    if (symbol) query.symbol = symbol
    
    // Filter by admin's users (both ADMIN and SUPER_ADMIN)
    const posUserIds = await getAdminUserIds(req.admin)
    if (posUserIds) query.userId = { $in: posUserIds }

    const skip = (parseInt(page) - 1) * parseInt(limit)

    // Use lean() and select only needed fields for faster queries
    const [positions, total, summary] = await Promise.all([
      Trade.find(query)
        // reverseHedged/aBookDestination so the admin table can show which way
        // the hedge actually went out. The client's own side is `side`; a
        // mirrored hedge sits the opposite way on MT5 and only the admin sees that.
        .select('tradeId userId tradingAccountId symbol side quantity openPrice leverage contractSize marginUsed commission swap openedAt stopLoss takeProfit reverseHedged aBookDestination aBookExecuted')
        .populate('userId', 'firstName email')
        .populate('tradingAccountId', 'accountNumber')
        .sort({ openedAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      Trade.countDocuments(query),
      Trade.aggregate([
        { $match: { bookType: 'A', status: 'OPEN' } },
        { $group: {
          _id: null,
          totalVolume: { $sum: '$quantity' },
          totalExposure: { $sum: { $divide: [{ $multiply: ['$quantity', '$contractSize', '$openPrice'] }, '$leverage'] } },
          count: { $sum: 1 }
        }}
      ])
    ])

    res.json({
      success: true,
      positions,
      summary: summary[0] || { totalVolume: 0, totalExposure: 0, count: 0 },
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    })
  } catch (error) {
    console.error('Error fetching A-Book positions:', error)
    res.status(500).json({ success: false, message: 'Server error' })
  }
})

// Get A-Book history (closed trades) - Optimized for high volume
router.get('/a-book/history', async (req, res) => {
  try {
    const { page = 1, limit = 100, symbol, dateFrom, dateTo } = req.query
    
    // Filter by admin's users (both ADMIN and SUPER_ADMIN)
    const histUserIds = await getAdminUserIds(req.admin)

    let query = { bookType: 'A', status: { $in: ['CLOSED', 'CANCELLED'] } }
    if (symbol) query.symbol = symbol
    if (histUserIds) query.userId = { $in: histUserIds }
    if (dateFrom || dateTo) {
      query.closedAt = {}
      if (dateFrom) query.closedAt.$gte = new Date(dateFrom)
      if (dateTo) query.closedAt.$lte = new Date(dateTo)
    }

    const skip = (parseInt(page) - 1) * parseInt(limit)

    const [history, total, summary] = await Promise.all([
      Trade.find(query)
        .select('tradeId userId tradingAccountId symbol side quantity openPrice closePrice leverage contractSize realizedPnl openedAt closedAt closedBy reverseHedged aBookDestination aBookExecuted')
        .populate('userId', 'firstName email')
        .populate('tradingAccountId', 'accountNumber')
        .sort({ closedAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      Trade.countDocuments(query),
      Trade.aggregate([
        { $match: { bookType: 'A', status: { $in: ['CLOSED', 'CANCELLED'] } } },
        { $group: {
          _id: null,
          totalPnl: { $sum: '$realizedPnl' },
          totalVolume: { $sum: '$quantity' },
          count: { $sum: 1 },
          winCount: { $sum: { $cond: [{ $gte: ['$realizedPnl', 0] }, 1, 0] } },
          lossCount: { $sum: { $cond: [{ $lt: ['$realizedPnl', 0] }, 1, 0] } }
        }}
      ])
    ])

    res.json({
      success: true,
      history,
      summary: summary[0] || { totalPnl: 0, totalVolume: 0, count: 0, winCount: 0, lossCount: 0 },
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    })
  } catch (error) {
    console.error('Error fetching A-Book history:', error)
    res.status(500).json({ success: false, message: 'Server error' })
  }
})

// Get A-Book trades (legacy - for backward compatibility)
router.get('/a-book/trades', async (req, res) => {
  try {
    const { status = 'OPEN', page = 1, limit = 50, symbol } = req.query

    let query = { bookType: 'A' }
    if (status !== 'all') query.status = status
    if (symbol) query.symbol = symbol
    
    // Filter by admin's users (both ADMIN and SUPER_ADMIN)
    const aTradeUserIds = await getAdminUserIds(req.admin)
    if (aTradeUserIds) query.userId = { $in: aTradeUserIds }

    const skip = (parseInt(page) - 1) * parseInt(limit)

    const trades = await Trade.find(query)
      .populate('userId', 'firstName email bookType')
      .populate('tradingAccountId', 'accountNumber accountName')
      .sort({ openedAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean()

    const total = await Trade.countDocuments(query)

    // Calculate totals
    const openABookTrades = await Trade.find({ bookType: 'A', status: 'OPEN' }).lean()
    const totalExposure = openABookTrades.reduce((sum, t) => {
      const exposure = t.quantity * t.contractSize * t.openPrice / t.leverage
      return sum + exposure
    }, 0)

    const totalVolume = openABookTrades.reduce((sum, t) => sum + t.quantity, 0)

    res.json({
      success: true,
      trades,
      summary: {
        totalExposure,
        totalVolume,
        openTradesCount: openABookTrades.length
      },
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    })
  } catch (error) {
    console.error('Error fetching A-Book trades:', error)
    res.status(500).json({ success: false, message: 'Server error' })
  }
})

// Get B-Book trades (for reference)
router.get('/b-book/trades', async (req, res) => {
  try {
    const { status = 'OPEN', page = 1, limit = 50, symbol } = req.query

    let query = { bookType: 'B' }
    if (status !== 'all') query.status = status
    if (symbol) query.symbol = symbol
    
    // Filter by admin's users (both ADMIN and SUPER_ADMIN)
    const bTradeUserIds = await getAdminUserIds(req.admin)
    if (bTradeUserIds) query.userId = { $in: bTradeUserIds }

    const skip = (parseInt(page) - 1) * parseInt(limit)

    const trades = await Trade.find(query)
      .populate('userId', 'firstName email bookType')
      .populate('tradingAccountId', 'accountNumber accountName')
      .sort({ openedAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean()

    const total = await Trade.countDocuments(query)

    res.json({
      success: true,
      trades,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    })
  } catch (error) {
    console.error('Error fetching B-Book trades:', error)
    res.status(500).json({ success: false, message: 'Server error' })
  }
})

// ============================================
// LP CONNECTION SETTINGS
// ============================================

// Can A-Book actually take a hedge through MT5? aBookRouter sends a trade to
// MT5 when the user is tagged to an account and to Corecen otherwise, so either
// venue being up makes A-Book usable.
async function mt5Availability () {
  try {
    const s = await MtSettings.findOne({ key: 'metaapi_config' }).select('enabled metaApiToken').lean()
    if (!s?.enabled || !s?.metaApiToken) return { available: false, activeAccounts: 0 }
    const activeAccounts = await Mt5Account.countDocuments({ isActive: true })
    return { available: activeAccounts > 0, activeAccounts }
  } catch {
    return { available: false, activeAccounts: 0 }
  }
}

// GET /api/book-management/lp-status - A-Book venue status
router.get('/lp-status', async (req, res) => {
  const mt5 = await mt5Availability()

  // `connected` stays Corecen-only, so the LP panel keeps reporting on Corecen.
  // `aBookAvailable` is what the A-Book controls gate on: Corecen being
  // unreachable must not disable book assignment while MT5 is live.
  const reply = (body) => res.json({
    ...body,
    mt5,
    aBookAvailable: body.connected === true || mt5.available
  })

  try {
    const settings = getLpSettings()

    if (!settings.lpApiUrl) {
      return reply({
        success: true,
        connected: false,
        message: 'LP API URL not configured'
      })
    }

    const baseUrl = settings.lpApiUrl.replace(/\/api\/?$/, '')
    const healthUrl = `${baseUrl}/health`

    try {
      const response = await fetch(healthUrl, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(3000)
      })

      const tickCount = getAllLpPrices().size
      if (response.ok) {
        return reply({
          success: true,
          connected: true,
          message: 'Corecen LP is reachable. Market ticks on this server: POST /api/lp/prices/batch.',
          lpUrl: settings.lpApiUrl,
          suimfxCachedSymbols: tickCount
        })
      }
      return reply({
        success: true,
        connected: false,
        message: `LP returned status ${response.status}`,
        suimfxCachedSymbols: tickCount
      })
    } catch (fetchError) {
      return reply({
        success: true,
        connected: false,
        message: fetchError.code === 'ECONNREFUSED'
          ? 'LP server is not running'
          : fetchError.name === 'TimeoutError'
            ? 'LP connection timed out'
            : fetchError.message,
        suimfxCachedSymbols: getAllLpPrices().size
      })
    }
  } catch (error) {
    console.error('Error checking LP status:', error)
    return reply({
      success: false,
      connected: false,
      message: 'Error checking LP status'
    })
  }
})

// GET /api/book-management/lp-settings - Get LP connection settings
router.get('/lp-settings', async (req, res) => {
  try {
    const settings = getLpSettings()

    const maskedSettings = {
      ...settings,
      lpApiKey: settings.lpApiKey ? `${settings.lpApiKey.substring(0, 8)}...${settings.lpApiKey.slice(-8)}` : '',
      lpApiSecret: settings.lpApiSecret ? `${'*'.repeat(32)}...${settings.lpApiSecret.slice(-8)}` : ''
    }

    res.json({
      success: true,
      settings: maskedSettings,
      fullSettings: settings
    })
  } catch (error) {
    console.error('Error fetching LP settings:', error)
    res.status(500).json({ success: false, message: 'Error fetching LP settings', error: error.message })
  }
})

// PUT /api/book-management/lp-settings - Update LP connection settings (persisted to DB)
router.put('/lp-settings', async (req, res) => {
  try {
    const { lpApiKey, lpApiSecret, lpApiUrl, corecenWsUrl } = req.body
    const current = getLpSettings()

    // Keep the existing key/secret if the UI sent back a masked / blank
    // placeholder (admin didn't re-type the secret).
    const apiKey = isMaskedValue(lpApiKey) ? current.lpApiKey : lpApiKey.trim()
    const apiSecret = isMaskedValue(lpApiSecret) ? current.lpApiSecret : lpApiSecret.trim()

    await updateLpConfig({
      apiUrl: (lpApiUrl || '').trim(),
      wsUrl: (corecenWsUrl || '').trim(),
      apiKey,
      apiSecret,
    })

    res.json({
      success: true,
      message: 'LP settings saved and persisted to database.'
    })
  } catch (error) {
    console.error('Error updating LP settings:', error)
    res.status(500).json({ success: false, message: 'Error updating LP settings', error: error.message })
  }
})

// POST /api/book-management/test-lp-connection - Test LP connection
router.post('/test-lp-connection', async (req, res) => {
  try {
    const { lpApiKey, lpApiSecret, lpApiUrl } = req.body

    if (!lpApiUrl) {
      return res.status(400).json({ success: false, message: 'LP API URL is required' })
    }

    const healthUrl = `${lpApiUrl}/health`

    console.log(`[Book Management] Testing LP connection to ${healthUrl}`)

    const response = await fetch(healthUrl, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(5000)
    })

    if (response.ok) {
      const data = await response.json()

      if (lpApiKey && lpApiSecret) {
        try {
          const timestamp = Date.now().toString()
          const method = 'GET'
          const path = '/api/v1/broker-api/ping'
          const body = ''

          const signatureData = timestamp + method + path + body
          const signature = crypto.createHmac('sha256', lpApiSecret)
            .update(signatureData)
            .digest('hex')

          const authTestUrl = `${lpApiUrl}${path}`
          const authResponse = await fetch(authTestUrl, {
            method: 'GET',
            headers: {
              'Content-Type': 'application/json',
              'X-API-Key': lpApiKey,
              'X-Timestamp': timestamp,
              'X-Signature': signature
            },
            signal: AbortSignal.timeout(5000)
          })

          if (authResponse.ok) {
            res.json({
              success: true,
              message: 'Connection successful! LP is reachable and credentials are valid.',
              lpStatus: data
            })
          } else {
            const authData = await authResponse.json().catch(() => ({}))
            res.json({
              success: true,
              message: `LP is reachable but authentication failed: ${authData.error?.message || 'Check your API key and secret.'}`,
              lpStatus: data,
              authStatus: 'failed'
            })
          }
        } catch (authError) {
          res.json({
            success: true,
            message: 'LP is reachable. Authentication test skipped.',
            lpStatus: data
          })
        }
      } else {
        res.json({
          success: true,
          message: 'Connection successful! LP is reachable. Add API credentials for full integration.',
          lpStatus: data
        })
      }
    } else {
      res.json({
        success: false,
        message: `LP returned status ${response.status}. Check the URL and ensure LP is running.`
      })
    }
  } catch (error) {
    console.error('Error testing LP connection:', error)

    let message = 'Connection failed. '
    if (error.name === 'TimeoutError' || error.code === 'ETIMEDOUT') {
      message += 'Request timed out. Check if the LP server is running and accessible.'
    } else if (error.code === 'ECONNREFUSED') {
      message += 'Connection refused. Ensure the LP server is running on the specified URL.'
    } else {
      message += error.message
    }

    res.json({
      success: false,
      message
    })
  }
})

// GET /api/book-management/user/:id/book-type - Get user's book type
router.get('/user/:id/book-type', async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select('bookType')
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }

    res.json({
      success: true,
      bookType: user.bookType || 'B'
    })
  } catch (error) {
    console.error('Error fetching user book type:', error)
    res.status(500).json({ success: false, message: 'Error fetching book type', error: error.message })
  }
})

// PUT /api/book-management/users/:id/transfer - Transfer user to A or B book (alternative endpoint)
router.put('/users/:id/transfer', async (req, res) => {
  try {
    const { bookType } = req.body

    if (!bookType || !['A', 'B'].includes(bookType)) {
      return res.status(400).json({ success: false, message: 'Invalid book type. Must be A or B' })
    }

    const user = await User.findById(req.params.id)
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }

    const previousBookType = user.bookType
    user.bookType = bookType
    user.bookChangedAt = new Date()
    await user.save()

    console.log(`[Book Management] User ${user.email} transferred from ${previousBookType || 'B'} Book to ${bookType} Book`)

    let closedTradesCount = 0

    // If transferring from A-Book to B-Book, close all open trades on Corecen LP
    if (bookType === 'B' && previousBookType === 'A') {
      try {
        const lpService = (await import('../services/lpService.js')).default

        // Find all open A-Book trades for this user on REAL accounts only.
        // Demo-account trades must never reach LP, so skip them here even if
        // an older record somehow got stored with bookType='A'.
        const openTrades = await Trade.find({
          userId: user._id,
          bookType: 'A',
          status: 'OPEN'
        }).populate('tradingAccountId', 'isDemo')

        const realOpenTrades = openTrades.filter(t => !t.tradingAccountId?.isDemo)

        console.log(`[Book Management] Found ${realOpenTrades.length} real open A-Book trades to close on Corecen (skipped ${openTrades.length - realOpenTrades.length} demo)`)

        // Close each trade on Corecen LP
        for (const trade of realOpenTrades) {
          try {
            // Set close data for LP sync
            trade.closePrice = trade.currentPrice || trade.openPrice
            trade.closedAt = new Date()
            trade.closedBy = 'ADMIN'
            trade.realizedPnl = 0 // Will be calculated by Corecen

            const lpResult = await lpService.closeTradeOnCorecen(trade)
            if (lpResult.success) {
              console.log(`[Book Management] Trade ${trade.tradeId} closed on Corecen LP`)
              closedTradesCount++
            } else {
              console.error(`[Book Management] Failed to close trade ${trade.tradeId} on Corecen: ${lpResult.error}`)
            }

            // Update local trade bookType to B (so it won't sync anymore)
            trade.bookType = 'B'
            trade.lpSyncStatus = 'NOT_APPLICABLE'
            await trade.save()
          } catch (tradeError) {
            console.error(`[Book Management] Error closing trade ${trade.tradeId}:`, tradeError.message)
          }
        }

        console.log(`[Book Management] Closed ${closedTradesCount}/${openTrades.length} trades on Corecen LP`)
      } catch (closeError) {
        console.error('[Book Management] Error closing trades on LP:', closeError.message)
      }
    }

    res.json({
      success: true,
      message: `User transferred to ${bookType} Book successfully${closedTradesCount > 0 ? `. ${closedTradesCount} trades closed on LP.` : ''}`,
      user: {
        _id: user._id,
        firstName: user.firstName,
        email: user.email,
        bookType: user.bookType,
        bookChangedAt: user.bookChangedAt
      },
      closedTradesOnLP: closedTradesCount
    })
  } catch (error) {
    console.error('Error transferring user:', error)
    res.status(500).json({ success: false, message: 'Error transferring user', error: error.message })
  }
})

// PUT /api/book-management/users/bulk-transfer - Bulk transfer users to A or B book
router.put('/users/bulk-transfer', async (req, res) => {
  try {
    const { userIds, bookType } = req.body

    if (!userIds || !Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({ success: false, message: 'No users selected' })
    }

    if (!bookType || !['A', 'B'].includes(bookType)) {
      return res.status(400).json({ success: false, message: 'Invalid book type. Must be A or B' })
    }

    const result = await User.updateMany(
      { _id: { $in: userIds } },
      {
        $set: {
          bookType: bookType,
          bookChangedAt: new Date()
        }
      }
    )

    console.log(`[Book Management] Bulk transferred ${result.modifiedCount} users to ${bookType} Book`)

    res.json({
      success: true,
      message: `${result.modifiedCount} users transferred to ${bookType} Book successfully`,
      modifiedCount: result.modifiedCount
    })
  } catch (error) {
    console.error('Error bulk transferring users:', error)
    res.status(500).json({ success: false, message: 'Error transferring users', error: error.message })
  }
})

export default router
