import dotenv from 'dotenv'
dotenv.config() // MUST be first before any other imports that use env vars

import express from 'express'
import mongoose from 'mongoose'
import cors from 'cors'
import compression from 'compression'
import { createServer } from 'http'
import { Server } from 'socket.io'
import WebSocket from 'ws'
import cron from 'node-cron'
import authRoutes from './routes/auth.js'
import adminRoutes from './routes/admin.js'
import accountTypesRoutes from './routes/accountTypes.js'
import tradingAccountsRoutes from './routes/tradingAccounts.js'
import walletRoutes from './routes/wallet.js'
import paymentMethodsRoutes from './routes/paymentMethods.js'
import manualCryptoRoutes from './routes/manualCrypto.js'
import tradeRoutes from './routes/trade.js'
import walletTransferRoutes from './routes/walletTransfer.js'
import adminTradeRoutes from './routes/adminTrade.js'
import copyTradingRoutes from './routes/copyTrading.js'
import ibRoutes from './routes/ibNew.js'
import propTradingRoutes from './routes/propTrading.js'
import chargesRoutes from './routes/charges.js'
import pricesRoutes from './routes/prices.js'
import earningsRoutes from './routes/earnings.js'
import supportRoutes from './routes/support.js'
import kycRoutes from './routes/kyc.js'
import themeRoutes from './routes/theme.js'
import adminManagementRoutes from './routes/adminManagement.js'
import customDomainRoutes from './routes/customDomain.js'
import impersonationRoutes from './routes/impersonation.js'
import uploadRoutes from './routes/upload.js'
import emailTemplatesRoutes from './routes/emailTemplates.js'
import bonusRoutes from './routes/bonus.js'
import bannerRoutes from './routes/banner.js'
import employeeRoutes from './routes/employee.js'
import employeeManagementRoutes from './routes/employeeManagement.js'
import lpIntegrationRoutes from './routes/lpIntegration.js'
import bookManagementRoutes from './routes/bookManagement.js'
import publicApiRoutes from './routes/publicApi.js'
import { isPlatformHost, platformOrigins, originHost, hostVariants } from './utils/platformHost.js'
import mt5Routes from './routes/mt5.js'
import path from 'path'
import fs from 'fs'
import { fileURLToPath } from 'url'
import copyTradingEngine from './services/copyTradingEngine.js'
import tradeEngine from './services/tradeEngine.js'
import { runWeeklyStatements } from './services/weeklyStatementService.js'
import propTradingEngine from './services/propTradingEngine.js'
import lpPriceService from './services/lpPriceService.js'
import { startInfowayFeed, stopInfowayFeed } from './services/infowayFeed.js'
import AdminDomainConnection from './models/AdminDomainConnection.js'
import { refreshDnsCheck } from './services/domainDnsService.js'
import { renderBrandedHtml, resolveBrandingAdmin, renderBrandedManifest } from './services/htmlBrandingService.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const app = express()
const httpServer = createServer(app)

// Allowed origins for CORS - use env variable or defaults
const envOrigins = process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',') : []
const defaultOrigins = [
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:3000',
  'http://localhost:5001'
]
const allowedOrigins = [...new Set([...envOrigins, ...platformOrigins(), ...defaultOrigins])]
console.log('Allowed CORS origins:', allowedOrigins)

// CORS options with dynamic origin checking
const corsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (mobile apps, curl, etc.)
    if (!origin) return callback(null, true)
    
    // Allow if in the list, or any host under a platform domain
    if (allowedOrigins.includes(origin) || isPlatformHost(originHost(origin))) {
      callback(null, true)
    } else {
      console.log('CORS blocked origin:', origin)
      callback(null, true) // Allow all for now to debug
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-API-Key']
}

// Socket.IO for real-time updates
const io = new Server(httpServer, {
  cors: {
    origin: allowedOrigins,
    methods: ['GET', 'POST'],
    credentials: true
  }
})

global.io = io

// Store connected clients
const connectedClients = new Map()
const priceSubscribers = new Set()

// Price cache for real-time streaming (populated by Corecen LP pushes)
const priceCache = lpPriceService.getPriceCache()

lpPriceService.setOnPriceUpdate((symbol, price) => {
  if (priceSubscribers.size > 0) {
    io.to('prices').emit('priceUpdate', { symbol, price })
    io.to('prices').emit('priceStream', {
      prices: { [symbol]: price },
      updated: { [symbol]: true },
      timestamp: Date.now()
    })
  }
})

lpPriceService.setOnConnectionChange((connected) => {
  console.log(`[LP Price Service] ${connected ? 'Ready' : 'Disconnected'}`)
})

lpPriceService.connect()
console.log('[Market data] Corecen LP → POST /api/lp/prices/batch')

// Re-entrancy guards. setInterval does not wait for the previous run, so a sweep
// that takes longer than its interval used to overlap with itself — two passes then
// closed the same trades and raced each other's account-balance writes.
const sweepRunning = { stopOut: false, pending: false, slTp: false }

// Background stop-out check every 5 seconds
setInterval(async () => {
  if (sweepRunning.stopOut) return
  sweepRunning.stopOut = true
  try {
    if (priceCache.size === 0) return

    const currentPrices = {}
    priceCache.forEach((data, symbol) => {
      currentPrices[symbol] = { bid: data.bid, ask: data.ask }
    })
    
    const result = await tradeEngine.checkAllAccountsStopOut(currentPrices)
    if (result.stopOuts && result.stopOuts.length > 0) {
      console.log(`[STOP-OUT] ${result.stopOuts.length} accounts stopped out`)
    }
  } catch (error) {} finally {
    sweepRunning.stopOut = false
  }
}, 5000)

// Background pending-order check every 1 second.
// Without this, BUY_LIMIT / SELL_LIMIT / BUY_STOP / SELL_STOP only fire when a
// frontend (TradingPage / MobileTradingApp) is actively open and posting to
// /trade/check-pending — so orders go untriggered if the user closes the tab,
// switches symbol, or simply isn't watching that pair.
setInterval(async () => {
  if (sweepRunning.pending) return
  sweepRunning.pending = true
  try {
    if (priceCache.size === 0) return

    const currentPrices = {}
    priceCache.forEach((data, symbol) => {
      currentPrices[symbol] = { bid: data.bid, ask: data.ask }
    })

    const executed = await tradeEngine.checkPendingOrders(currentPrices)
    if (executed && executed.length > 0) {
      console.log(`[PENDING AUTO] ${executed.length} pending order(s) executed`)
      executed.forEach(et => {
        io.emit('pendingOrderExecuted', {
          tradeId: et.trade?._id,
          orderTradeId: et.trade?.tradeId,
          symbol: et.trade?.symbol,
          side: et.trade?.side,
          orderType: et.trade?.orderType,
          executionPrice: et.executionPrice,
          tradingAccountId: et.trade?.tradingAccountId
        })
      })
    }
  } catch (error) {
    console.error('[PENDING AUTO] error:', error.message)
  } finally {
    sweepRunning.pending = false
  }
}, 1000)

// Background SL/TP check every 1 second
setInterval(async () => {
  if (sweepRunning.slTp) return
  sweepRunning.slTp = true
  try {
    if (priceCache.size === 0) return

    const currentPrices = {}
    priceCache.forEach((data, symbol) => {
      currentPrices[symbol] = { bid: data.bid, ask: data.ask }
    })

    const closedRegularTrades = await tradeEngine.checkSlTpForAllTrades(currentPrices)
    const closedChallengeTrades = await propTradingEngine.checkSlTpForAllTrades(currentPrices)
    
    const allClosed = [...closedRegularTrades, ...closedChallengeTrades]
    if (allClosed.length > 0) {
      console.log(`[SL/TP AUTO] ${allClosed.length} trades closed by SL/TP`)
      allClosed.forEach(ct => {
        console.log(`[SL/TP AUTO] ${ct.trade?.symbol || 'Unknown'} closed by ${ct.trigger || ct.reason} - PnL: ${ct.pnl?.toFixed(2) || 0}`)
        
        // Emit SL/TP notification to all connected clients
        io.emit('slTpTriggered', {
          symbol: ct.trade?.symbol || ct.symbol || 'Unknown',
          reason: ct.trigger || ct.reason || 'SL/TP',
          pnl: ct.pnl || 0,
          tradeId: ct.trade?._id || ct.tradeId,
          tradingAccountId: ct.trade?.tradingAccountId || ct.tradingAccountId,
          side: ct.trade?.side || ct.side,
          quantity: ct.trade?.quantity || ct.quantity,
          closePrice: ct.closePrice || ct.trade?.closePrice
        })
      })
    }
  } catch (error) {} finally {
    sweepRunning.slTp = false
  }
}, 1000)

io.on('connection', (socket) => {
  console.log('Client connected:', socket.id)

  socket.on('subscribePrices', () => {
    socket.join('prices')
    priceSubscribers.add(socket.id)
    socket.emit('priceStream', {
      prices: Object.fromEntries(priceCache),
      updated: {},
      timestamp: Date.now()
    })
    console.log(`Socket ${socket.id} subscribed to price stream`)
  })

  socket.on('unsubscribePrices', () => {
    socket.leave('prices')
    priceSubscribers.delete(socket.id)
  })

  socket.on('subscribe', (data) => {
    const { tradingAccountId } = data
    if (tradingAccountId) {
      socket.join(`account:${tradingAccountId}`)
      connectedClients.set(socket.id, tradingAccountId)
      console.log(`Socket ${socket.id} subscribed to account ${tradingAccountId}`)
    }
  })

  socket.on('unsubscribe', (data) => {
    const { tradingAccountId } = data
    if (tradingAccountId) {
      socket.leave(`account:${tradingAccountId}`)
      connectedClients.delete(socket.id)
    }
  })

  socket.on('priceUpdate', async (data) => {
    const { tradingAccountId, prices } = data
    if (tradingAccountId && prices) {
      io.to(`account:${tradingAccountId}`).emit('accountUpdate', {
        tradingAccountId,
        prices,
        timestamp: Date.now()
      })
    }
  })

  socket.on('disconnect', () => {
    connectedClients.delete(socket.id)
    priceSubscribers.delete(socket.id)
    console.log('Client disconnected:', socket.id)
  })
})

// Make io accessible to routes
app.set('io', io)

// Trust the Nginx reverse proxy in front of us so req.hostname / req.ip /
// req.protocol respect the X-Forwarded-* headers. Without this, a request
// to https://admin-custom-domain.com arriving via Nginx can leave
// req.hostname as an internal value and the tenant-admin lookup (and all
// per-tenant branding that depends on it) silently fails back to Suimfx.
app.set('trust proxy', true)

// Middleware
app.use(compression())
app.use(cors(corsOptions))
app.use(express.json({ limit: '50mb' }))
app.use(express.urlencoded({ limit: '50mb', extended: true }))

// ─────────────────────────────────────────────────────────────────────────────
// Multi-Tenant Domain Routing Middleware
// Detects custom domains and attaches the matching admin to req.tenantAdmin.
// This allows routes to serve branded experiences per admin's custom domain.
// ─────────────────────────────────────────────────────────────────────────────
const isLocalHost = (h) =>
  h === 'localhost' || h.startsWith('127.') || h.startsWith('192.168.')

app.use(async (req, res, next) => {
  try {
    // Which host to resolve the tenant from. Normally the request's own, but
    // the frontend bundle has VITE_API_URL baked in at build time and that
    // points at the platform, so a visitor on broker.com calls the API at
    // forexmt24.com and req.hostname is the PLATFORM for every tenant. The
    // visitor's real host survives only in the Origin header, which browsers
    // send on exactly these cross-origin fetches and never on a top-level
    // navigation — so page requests keep resolving from req.hostname and only
    // the API calls that would otherwise lose their tenant fall back to Origin.
    // Without this, /api/theme/active handed every broker the platform theme.
    const direct = req.hostname?.toLowerCase() || ''
    const resolvable = (h) => h && !isLocalHost(h) && !isPlatformHost(h)

    const hostname = resolvable(direct)
      ? direct
      : [originHost(req.get('origin') || '')].find(resolvable)

    if (!hostname) return next()

    // Single Admin model import
    const AdminModel = (await import('./models/Admin.js')).default

    // Match www and non-www: a broker saves one spelling, users type both.
    const hostnames = hostVariants(hostname)

    // First: check active domain connections
    const conn = await AdminDomainConnection.findOne({ hostname: { $in: hostnames }, status: 'connected' }).lean()
    if (conn) {
      const admin = await AdminModel.findById(conn.adminId)
        .select('_id email firstName lastName brandName urlSlug customDomain logo referralCode')
        .lean()
      if (admin) { req.tenantAdmin = admin; req.tenantDomain = hostname }
    } else {
      // Fallback: check Admin.customDomain field directly
      const admin = await AdminModel.findOne({ customDomain: { $in: hostnames } })
        .select('_id email firstName lastName brandName urlSlug customDomain logo referralCode')
        .lean()
      if (admin) { req.tenantAdmin = admin; req.tenantDomain = hostname }
    }
  } catch (_) { /* non-fatal: always proceed */ }
  next()
})

// Connect to MongoDB
mongoose.connect(process.env.MONGODB_URI)
  .then(async () => {
    console.log('Connected to MongoDB')
    // Seed the price cache with last-known prices so instruments/quotes still show
    // after a restart or while the feed is down, then keep persisting them.
    try {
      await lpPriceService.restorePrices()
      lpPriceService.startPersistence()
    } catch (e) {
      console.warn('[LP Price Service] restore/persist init failed:', e.message)
    }
    // Start OHLC candle flusher now that Mongoose is ready
    try {
      const { startPeriodicFlush } = await import('./services/candleAggregator.js')
      startPeriodicFlush()
    } catch (e) {
      console.warn('[candleAggregator] startPeriodicFlush failed:', e.message)
    }
    // Start the direct Infoway market-data feed (this platform sources its own
    // prices; the LP only handles A-Book trade execution). Disabled cleanly if
    // INFOWAY_API_KEY is not set. Ticks flow into the same cache/candles/socket
    // pipeline that Corecen pushes used to feed.
    try {
      await startInfowayFeed({ onTicks: (ticks) => lpPriceService.updatePrices(ticks) })
    } catch (e) {
      console.warn('[Infoway] start failed:', e.message)
    }
    try {
      const Transaction = (await import('./models/Transaction.js')).default
      await Transaction.syncIndexes()
    } catch (e) {
      console.warn('[MongoDB] Transaction.syncIndexes:', e.message)
    }
    // Sync IBPlan indexes (drop old unique on name, add compound name+adminId)
    try {
      const IBPlan = (await import('./models/IBPlanNew.js')).default
      await IBPlan.syncIndexes()
    } catch (e) {
      console.warn('[MongoDB] IBPlan.syncIndexes:', e.message)
    }
    // Sync IBSettings indexes (drop old unique on settingsType, add compound settingsType+adminId)
    try {
      const IBSettings = (await import('./models/IBSettings.js')).default
      await IBSettings.syncIndexes()
    } catch (e) {
      console.warn('[MongoDB] IBSettings.syncIndexes:', e.message)
    }
    // Sync AccountType indexes. Older builds shipped a GLOBAL unique index on
    // `name`, so once one admin created a "Standard"/"Demo"/etc. type, every
    // other admin's attempt to create a same-named type failed with a duplicate-
    // key error surfaced only as "Error creating account type". The schema now
    // declares no such index, so syncIndexes drops the stray unique index and
    // account-type names become per-admin again. (Dropping an index never fails
    // on existing duplicates — only building a unique one would.)
    try {
      const AccountTypeModel = (await import('./models/AccountType.js')).default
      await AccountTypeModel.syncIndexes()
    } catch (e) {
      console.warn('[MongoDB] AccountType.syncIndexes:', e.message)
    }
    // Sync Theme indexes. Themes used to be platform-wide with a GLOBAL unique
    // index on `name`; they are per-tenant now, so that index would let whichever
    // broker created "Light" first block every other broker from having one.
    try {
      const ThemeModel = (await import('./models/Theme.js')).default
      await ThemeModel.syncIndexes()
    } catch (e) {
      console.warn('[MongoDB] Theme.syncIndexes:', e.message)
    }
    // One-time migration: backfill accountTypeName for existing trading accounts
    try {
      const TradingAccount = (await import('./models/TradingAccount.js')).default
      const AccountType = (await import('./models/AccountType.js')).default
      // Find accounts missing accountTypeName
      const orphaned = await TradingAccount.find({ $or: [{ accountTypeName: '' }, { accountTypeName: { $exists: false } }] })
      let filled = 0
      for (const acc of orphaned) {
        const at = await AccountType.findById(acc.accountTypeId)
        if (at) {
          acc.accountTypeName = at.name
          await acc.save()
          filled++
        }
      }
      if (filled > 0) {
        console.log(`[Migration] Backfilled accountTypeName for ${filled} trading account(s)`)
      }
    } catch (e) {
      console.warn('[Migration] accountTypeName backfill:', e.message)
    }
    // One-time migration: ensure all ADMINs have bankSettings enabled
    try {
      const Admin = (await import('./models/Admin.js')).default
      const result = await Admin.updateMany(
        { role: 'ADMIN', 'sidebarPermissions.bankSettings': { $ne: true } },
        { $set: { 'sidebarPermissions.bankSettings': true } }
      )
      if (result.modifiedCount > 0) {
        console.log(`[Migration] Enabled bankSettings for ${result.modifiedCount} existing admin(s)`)
      }
    } catch (e) {
      console.warn('[Migration] bankSettings:', e.message)
    }
    // One-time migration: tag already-open follower trades as copy trades.
    // isCopyTrade is set at creation from now on, but positions opened before this
    // deploy have no flag — without backfilling them the SL/TP sweep would keep
    // closing them independently of their master and their P&L would keep drifting.
    try {
      const CopyTrade = (await import('./models/CopyTrade.js')).default
      const TradeModel = (await import('./models/Trade.js')).default
      const openCopies = await CopyTrade.find({ status: 'OPEN' })
        .select('followerTradeId masterTradeId')
        .lean()
      let tagged = 0
      for (const ct of openCopies) {
        if (!ct.followerTradeId) continue
        const r = await TradeModel.updateOne(
          { _id: ct.followerTradeId, isCopyTrade: { $ne: true } },
          { $set: { isCopyTrade: true, copyMasterTradeId: ct.masterTradeId || null } }
        )
        tagged += r.modifiedCount || 0
      }
      if (tagged > 0) {
        console.log(`[Migration] Tagged ${tagged} existing open follower trade(s) as copy trades`)
      }
    } catch (e) {
      console.warn('[Migration] copy trade tagging:', e.message)
    }
  })
  .catch((err) => console.error('MongoDB connection error:', err))

// Routes
app.use('/api/auth', authRoutes)
app.use('/api/admin', adminRoutes)
app.use('/api/account-types', accountTypesRoutes)
app.use('/api/trading-accounts', tradingAccountsRoutes)
app.use('/api/wallet', walletRoutes)
app.use('/api/payment-methods', paymentMethodsRoutes)
app.use('/api/manual-crypto', manualCryptoRoutes)
app.use('/api/trade', tradeRoutes)
app.use('/api/wallet-transfer', walletTransferRoutes)
app.use('/api/admin/trade', adminTradeRoutes)
app.use('/api/copy', copyTradingRoutes)
app.use('/api/ib', ibRoutes)
app.use('/api/prop', propTradingRoutes)
app.use('/api/charges', chargesRoutes)
app.use('/api/prices', pricesRoutes)
app.use('/api/earnings', earningsRoutes)
app.use('/api/support', supportRoutes)
app.use('/api/kyc', kycRoutes)
app.use('/api/theme', themeRoutes)
app.use('/api/admin-mgmt', adminManagementRoutes)
app.use('/api/custom-domain', customDomainRoutes)
app.use('/api/impersonate', impersonationRoutes)
app.use('/api/upload', uploadRoutes)
app.use('/api/email-templates', emailTemplatesRoutes)
app.use('/api/bonus', bonusRoutes)
app.use('/api/banners', bannerRoutes)
app.use('/api/employee', employeeRoutes)
app.use('/api/employee-mgmt', employeeManagementRoutes)
app.use('/api/lp', lpIntegrationRoutes)
app.use('/api/book-management', bookManagementRoutes)
app.use('/api/v1', publicApiRoutes)
app.use('/api/mt5', mt5Routes)

// Serve uploaded files statically
app.use('/uploads', express.static(path.join(__dirname, 'uploads')))

// Serve the Android APK for download.
// The landing page historically linked to /suimfx.apk while the only backend
// route was /downloads/Suimfx.apk — so the download hit the SPA fallback and
// returned an empty (0-byte) response, which Android rejects with "problem
// parsing the package". Accept every spelling/path, and refuse up front with a
// clear 404 when the file is missing or empty instead of streaming 0 bytes.
const APK_PATH = path.join(__dirname, 'apk', 'Suimfx.apk')
const serveApk = (req, res) => {
  try {
    const stat = fs.existsSync(APK_PATH) ? fs.statSync(APK_PATH) : null
    if (!stat || stat.size === 0) {
      console.error(`[APK] not downloadable — ${stat ? 'file is 0 bytes' : 'file not found'} at ${APK_PATH}`)
      return res.status(404).json({ error: 'App file is not available right now. Please try again later or contact support.' })
    }
    res.setHeader('Content-Type', 'application/vnd.android.package-archive')
    res.setHeader('Content-Length', stat.size)
    res.download(APK_PATH, 'Suimfx.apk', (err) => {
      if (err && !res.headersSent) {
        console.error('[APK] download error:', err.message)
        res.status(500).json({ error: 'APK download failed' })
      }
    })
  } catch (e) {
    console.error('[APK] serve error:', e.message)
    if (!res.headersSent) res.status(500).json({ error: 'APK download failed' })
  }
}
app.get(['/downloads/Suimfx.apk', '/downloads/suimfx.apk', '/suimfx.apk', '/Suimfx.apk'], serveApk)

// Health check / dynamic branded HTML fallback.
// Nginx proxies HTML page requests here (root, /register, /login, etc.) so that
// link-preview crawlers (WhatsApp, Telegram, FB, Twitter) see per-tenant <title>
// and Open Graph tags instead of the hardcoded "Suimfx" in the static index.html.
app.get('/api-health', (req, res) => {
  res.json({ message: 'Forexmt24 API is running' })
})

// Diagnostic: returns exactly what the OG/title tags would be for the current
// request, so you can verify per-tenant branding is working without fighting
// WhatsApp / Facebook preview caches. Hit it the same way a crawler would:
//   curl https://admin-custom-domain.com/api-health/branding?ref=IBHO18OW
app.get('/api-health/branding', async (req, res) => {
  try {
    const admin = await resolveBrandingAdmin(req)
    const fwdHost = (req.headers['x-forwarded-host'] || '').split(',')[0].split(':')[0]
    res.json({
      hostHeader: req.headers.host || null,
      forwardedHost: fwdHost || null,
      reqHostname: req.hostname || null,
      ref: req.query?.ref || null,
      tenantAdminFromMiddleware: req.tenantAdmin ? {
        id: req.tenantAdmin._id,
        brandName: req.tenantAdmin.brandName,
        customDomain: req.tenantAdmin.customDomain
      } : null,
      resolvedAdmin: admin ? {
        id: admin._id,
        brandName: admin.brandName,
        urlSlug: admin.urlSlug,
        customDomain: admin.customDomain,
        logo: admin.logo ? '(set)' : '(empty)'
      } : null
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Per-tenant PWA manifest. Nginx must route /manifest.json here (not to the
// static dist file) so the native "Install app" / "Add to Home Screen" prompt
// shows the admin's brand name + logo instead of the hardcoded "Suimfx".
app.get(['/manifest.json', '/manifest.webmanifest'], async (req, res) => {
  try {
    const manifest = await renderBrandedManifest(req)
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
    return res.json(manifest)
  } catch (err) {
    console.error('[manifest] render error:', err.message)
    return res.status(500).json({ error: err.message })
  }
})

app.get('*', async (req, res, next) => {
  // Let anything under /api, /socket.io, /uploads continue to the real handlers.
  if (req.path.startsWith('/api/')) return next()
  if (req.path.startsWith('/socket.io')) return next()
  if (req.path.startsWith('/uploads/')) return next()

  // Requests for static assets (have a file extension like .js/.css/.png) — 404
  // so Nginx knows to serve them from the dist folder directly, not us.
  if (/\.[a-zA-Z0-9]+$/.test(req.path)) return next()

  const acceptsHtml = (req.headers.accept || '').includes('text/html')
  if (!acceptsHtml && req.path === '/') {
    return res.json({ message: 'Forexmt24 API is running' })
  }

  try {
    const html = await renderBrandedHtml(req)
    if (!html) return next()
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
    return res.send(html)
  } catch (err) {
    console.error('[BrandedHtml] render error:', err.message)
    return next()
  }
})

// Close the Infoway sockets before exiting. Without this, `pm2 restart` kills the
// process with its WebSockets still open, and Infoway keeps counting them against
// the API key until they time out server-side — so the new process's handshake
// comes back 429 and the platform runs with no prices for minutes. Every sweep
// (stop-out, SL/TP, pending orders) early-returns on an empty price cache, so
// that gap is not cosmetic.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`[Shutdown] ${signal} — closing Infoway feed`)
    try { stopInfowayFeed() } catch (e) { console.warn('[Shutdown] stopInfowayFeed:', e.message) }
    // Give the close frames a moment to leave before the process dies.
    setTimeout(() => process.exit(0), 500)
  })
}

const PORT = process.env.PORT || 5000
httpServer.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`)

  // ─── Domain Auto-Recheck Cron (every 5 minutes) ───────────────────────────
  cron.schedule('*/5 * * * *', async () => {
    try {
      const pendingDomains = await AdminDomainConnection.find({
        status: { $in: ['pending_dns', 'dns_mismatch'] }
      }).lean()

      if (pendingDomains.length === 0) return

      console.log(`[CRON-DOMAIN] Checking ${pendingDomains.length} pending domain(s)...`)

      for (const connDoc of pendingDomains) {
        try {
          const { snapshot, flags } = await refreshDnsCheck(connDoc.hostname, connDoc.verificationToken)
          const update = {
            lastSnapshot: { ...snapshot, flags },
            lastCheckedAt: new Date(),
            a_record_ip: snapshot.aRecords || [],
            cname_value: (snapshot.cnameRecords || [])[0] || '',
            lastError: snapshot.errors.length > 0
              ? snapshot.errors.map((e) => `${e.record}: ${e.message}`).join('; ')
              : ''
          }
          update.status = flags.fullyOk ? 'pending_dns' : 'dns_mismatch'

          await AdminDomainConnection.updateOne({ _id: connDoc._id }, { $set: update })

          if (flags.fullyOk) {
            console.log(`[CRON-DOMAIN] ✅ ${connDoc.hostname} — DNS ready, awaiting manual verify`)
          } else {
            console.log(`[CRON-DOMAIN] ⏳ ${connDoc.hostname} — DNS not ready yet`)
          }
        } catch (domainErr) {
          console.error(`[CRON-DOMAIN] Error checking ${connDoc.hostname}:`, domainErr.message)
        }
      }
    } catch (err) {
      console.error('[CRON-DOMAIN] Cron error:', err.message)
    }
  })
  console.log('[CRON] Domain auto-recheck scheduled every 5 minutes')

  // Schedule daily commission calculation for copy trading
  cron.schedule('59 23 * * *', async () => {
    console.log('[CRON] Running daily copy trade commission calculation...')
    try {
      const results = await copyTradingEngine.calculateDailyCommission()
      console.log(`[CRON] Daily commission calculated: ${results.length} commission records processed`)
    } catch (error) {
      console.error('[CRON] Error calculating daily commission:', error)
    }
  }, {
    timezone: 'UTC'
  })
  console.log('[CRON] Daily commission calculation scheduled for 23:59 UTC')
  
  // Weekly trading statement - Monday 09:00 IST, covering the week just closed
  cron.schedule('0 9 * * 1', async () => {
    console.log('[CRON] Sending weekly trading statements...')
    try {
      await runWeeklyStatements()
    } catch (error) {
      console.error('[CRON] Error sending weekly statements:', error)
    }
  }, {
    timezone: 'Asia/Kolkata'
  })
  console.log('[CRON] Weekly trading statement scheduled for Monday 09:00 IST')

  // Schedule daily swap application for all open trades
  cron.schedule('0 22 * * *', async () => {
    console.log('[CRON] Applying daily swap to all open trades...')
    try {
      await tradeEngine.applySwap()
      console.log('[CRON] Swap applied successfully')
    } catch (error) {
      console.error('[CRON] Error applying swap:', error)
    }
  }, {
    timezone: 'UTC'
  })
  console.log('[CRON] Daily swap application scheduled for 22:00 UTC')
})
