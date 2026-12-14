import express from 'express'
import bcrypt from 'bcryptjs'
import User from '../models/User.js'
import Transaction from '../models/Transaction.js'
import Trade from '../models/Trade.js'
import { sendTemplateEmail } from '../services/emailService.js'
import EmailSettings from '../models/EmailSettings.js'
import { verifyAdminToken, requireSidebarPermission, requireEmployeePermission, PERMISSIONS } from '../middleware/rbac.js'
import { getAdminUserIds } from '../utils/adminFilter.js'

const router = express.Router()

// Helper: Check if admin can access this user
const checkAdminUserAccess = async (req, userId) => {
  const user = await User.findById(userId)
  if (!user) return false
  if (req.admin.role === 'SUPER_ADMIN') {
    // Super Admin can only access unassigned users
    return !user.assignedAdmin
  }
  return user.assignedAdmin?.toString() === req.admin._id.toString()
}

// Apply auth middleware to all routes
router.use(verifyAdminToken)

// GET /api/admin/dashboard-stats - Get dashboard statistics (filtered by admin role)
router.get('/dashboard-stats', requireSidebarPermission(PERMISSIONS.SIDEBAR.OVERVIEW_DASHBOARD), async (req, res) => {
  try {
    let userQuery = {}
    let userIds = []
    
    // If admin role is ADMIN, filter by their assigned users
    if (req.admin.role === 'ADMIN') {
      userQuery.assignedAdmin = req.admin._id
      const users = await User.find(userQuery).select('_id')
      userIds = users.map(u => u._id)
    } else {
      // SUPER_ADMIN sees only unassigned users (not belonging to any Admin)
      userQuery.$or = [{ assignedAdmin: null }, { assignedAdmin: { $exists: false } }]
      const users = await User.find(userQuery).select('_id')
      userIds = users.map(u => u._id)
    }
    
    const totalUsers = await User.countDocuments(userQuery)
    const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    const newThisWeek = await User.countDocuments({ ...userQuery, createdAt: { $gte: oneWeekAgo } })
    const pendingKYC = await User.countDocuments({ ...userQuery, kycStatus: { $in: ['pending', 'Pending', null] } })
    
    // Get transaction stats (filtered by admin's users)
    const depositMatch = { type: 'Deposit', status: { $in: ['Approved', 'Completed'] } }
    const withdrawalMatch = { type: 'Withdrawal', status: { $in: ['Approved', 'Completed'] } }
    const pendingWithdrawalMatch = { type: 'Withdrawal', status: 'Pending' }
    
    // Always scope, even to an empty list. Skipping the filter when a broker
    // has no users yet made the aggregate match every transaction on the
    // platform, so a brand-new panel showed the whole platform's deposits and
    // withdrawals as its own.
    depositMatch.userId = { $in: userIds }
    withdrawalMatch.userId = { $in: userIds }
    pendingWithdrawalMatch.userId = { $in: userIds }
    
    const depositStats = await Transaction.aggregate([
      { $match: depositMatch },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ])
    const withdrawalStats = await Transaction.aggregate([
      { $match: withdrawalMatch },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ])
    const pendingWithdrawals = await Transaction.countDocuments(pendingWithdrawalMatch)
    
    // Get active trades count (filtered by admin's users)
    const tradeQuery = { status: { $in: ['OPEN', 'PENDING'] }, userId: { $in: userIds } }
    const activeTrades = await Trade.countDocuments(tradeQuery)
    
    res.json({
      success: true,
      stats: {
        totalUsers,
        newThisWeek,
        pendingKYC,
        totalDeposits: depositStats[0]?.total || 0,
        totalWithdrawals: withdrawalStats[0]?.total || 0,
        pendingWithdrawals,
        activeTrades
      }
    })
  } catch (error) {
    console.error('Error fetching dashboard stats:', error)
    res.status(500).json({ success: false, message: 'Error fetching stats', error: error.message })
  }
})

// GET /api/admin/users - Get all users (filtered by admin role)
router.get('/users', requireSidebarPermission(PERMISSIONS.SIDEBAR.USER_MANAGEMENT), async (req, res) => {
  try {
    let query = {}
    
    // If admin role is ADMIN, filter by assignedAdmin
    if (req.admin.role === 'ADMIN') {
      query.assignedAdmin = req.admin._id
    } else {
      // SUPER_ADMIN sees only unassigned users (not belonging to any Admin)
      query.$or = [{ assignedAdmin: null }, { assignedAdmin: { $exists: false } }]
    }
    
    const users = await User.find(query).select('-password').sort({ createdAt: -1 })
    res.json({
      success: true,
      message: 'Users fetched successfully',
      users,
      total: users.length
    })
  } catch (error) {
    console.error('Error fetching users:', error)
    res.status(500).json({ success: false, message: 'Error fetching users', error: error.message })
  }
})

// GET /api/admin/users/:id - Get single user (with permission check)
router.get('/users/:id', requireSidebarPermission(PERMISSIONS.SIDEBAR.USER_MANAGEMENT), async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select('-password')
    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }
    
    // Check if admin has permission to view this user
    if (req.admin.role === 'ADMIN' && user.assignedAdmin?.toString() !== req.admin._id.toString()) {
      return res.status(403).json({ message: 'You do not have permission to view this user' })
    }
    
    res.json({ user })
  } catch (error) {
    res.status(500).json({ message: 'Error fetching user', error: error.message })
  }
})

// PUT /api/admin/users/:id/password - Change user password
router.put('/users/:id/password', requireEmployeePermission(PERMISSIONS.EMPLOYEE.MANAGE_USERS), async (req, res) => {
  try {
    if (!await checkAdminUserAccess(req, req.params.id)) {
      return res.status(403).json({ success: false, message: 'Access denied' })
    }
    const { password } = req.body
    if (!password || password.length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' })
    }
    
    const user = await User.findById(req.params.id)
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }
    
    user.password = password
    await user.save()
    
    res.json({ success: true, message: 'Password updated successfully' })
  } catch (error) {
    console.error('Error updating password:', error)
    res.status(500).json({ success: false, message: 'Error updating password', error: error.message })
  }
})

// POST /api/admin/users/:id/deduct - Deduct funds from user wallet
router.post('/users/:id/deduct', requireSidebarPermission(PERMISSIONS.SIDEBAR.FUND_MANAGEMENT), async (req, res) => {
  try {
    const { amount, reason } = req.body
    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid amount' })
    }
    
    if (!await checkAdminUserAccess(req, req.params.id)) {
      return res.status(403).json({ success: false, message: 'Access denied' })
    }
    
    const user = await User.findById(req.params.id)
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }
    
    // Use Wallet model (same as user wallet page)
    const Wallet = (await import('../models/Wallet.js')).default
    let wallet = await Wallet.findOne({ userId: req.params.id })
    if (!wallet) {
      return res.status(400).json({ success: false, message: 'User has no wallet' })
    }
    
    if ((wallet.balance || 0) < amount) {
      return res.status(400).json({ success: false, message: 'Insufficient wallet balance' })
    }
    
    wallet.balance = (wallet.balance || 0) - parseFloat(amount)
    await wallet.save()
    
    console.log(`[Admin] Deducted $${amount} from user ${user.email} wallet. New balance: $${wallet.balance}`)
    
    res.json({ 
      success: true,
      message: 'Funds deducted successfully',
      newBalance: wallet.balance
    })
  } catch (error) {
    console.error('Error deducting funds:', error)
    res.status(500).json({ success: false, message: 'Error deducting funds', error: error.message })
  }
})

// POST /api/admin/users/:id/add-fund - Add funds to user wallet (Admin only)
router.post('/users/:id/add-fund', requireSidebarPermission(PERMISSIONS.SIDEBAR.FUND_MANAGEMENT), async (req, res) => {
  try {
    if (!await checkAdminUserAccess(req, req.params.id)) {
      return res.status(403).json({ success: false, message: 'Access denied' })
    }
    const { amount, reason, adminId } = req.body
    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid amount' })
    }
    
    const user = await User.findById(req.params.id)
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }
    
    // Use Wallet model (same as user wallet page)
    const Wallet = (await import('../models/Wallet.js')).default
    const Transaction = (await import('../models/Transaction.js')).default
    let wallet = await Wallet.findOne({ userId: req.params.id })
    if (!wallet) {
      wallet = new Wallet({ userId: req.params.id, balance: 0 })
    }
    
    const previousBalance = wallet.balance || 0
    wallet.balance = previousBalance + parseFloat(amount)
    await wallet.save()
    
    // Create transaction record for admin fund addition to wallet
    await Transaction.create({
      userId: req.params.id,
      walletId: wallet._id,
      type: 'Admin_Fund_Add',
      amount: parseFloat(amount),
      paymentMethod: 'System',
      description: reason || 'Admin wallet fund addition',
      status: 'Completed',
      transactionRef: `ADMIN${Date.now()}`,
      processedBy: adminId || null,
      processedAt: new Date()
    })
    
    console.log(`[Admin] Added $${amount} to user ${user.email} wallet. Balance: $${previousBalance} -> $${wallet.balance}`)
    
    res.json({ 
      success: true,
      message: 'Funds added successfully',
      previousBalance,
      newBalance: wallet.balance,
      amountAdded: parseFloat(amount)
    })
  } catch (error) {
    console.error('Error adding funds:', error)
    res.status(500).json({ success: false, message: 'Error adding funds', error: error.message })
  }
})

// POST /api/admin/users/:id/deposit-lock - Hold part of a user's wallet balance
// back from withdrawal for a number of days. Nothing moves: the money stays in
// the balance and stays tradable, it just cannot be withdrawn until the lock
// lapses or an admin releases it.
router.post('/users/:id/deposit-lock', requireSidebarPermission(PERMISSIONS.SIDEBAR.FUND_MANAGEMENT), async (req, res) => {
  try {
    if (!await checkAdminUserAccess(req, req.params.id)) {
      return res.status(403).json({ success: false, message: 'Access denied' })
    }

    const amount = parseFloat(req.body.amount)
    const days = parseFloat(req.body.days)
    const reason = (req.body.reason || '').toString().trim()

    if (!(amount > 0)) {
      return res.status(400).json({ success: false, message: 'Enter a lock amount greater than 0' })
    }
    if (!(days > 0)) {
      return res.status(400).json({ success: false, message: 'Enter a lock period greater than 0 days' })
    }

    const user = await User.findById(req.params.id)
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }

    const Wallet = (await import('../models/Wallet.js')).default
    let wallet = await Wallet.findOne({ userId: req.params.id })
    if (!wallet) wallet = new Wallet({ userId: req.params.id, balance: 0 })

    wallet.locks.push({
      amount,
      unlockAt: new Date(Date.now() + days * 24 * 60 * 60 * 1000),
      reason,
      // The tenant, not the individual: an Employee acting here has no Admin
      // document of its own to point at.
      lockedBy: req.admin?._id || null
    })
    await wallet.save()

    console.log(`[Admin] Locked $${amount} of ${user.email}'s balance for ${days} day(s). Locked total: $${wallet.lockedAmount}, available: $${wallet.availableBalance}`)

    res.json({
      success: true,
      message: `$${amount.toFixed(2)} locked for ${days} day(s)`,
      wallet
    })
  } catch (error) {
    console.error('Error locking deposit:', error)
    res.status(500).json({ success: false, message: 'Error locking deposit', error: error.message })
  }
})

// POST /api/admin/users/:id/deposit-lock/:lockId/release - End a lock early
router.post('/users/:id/deposit-lock/:lockId/release', requireSidebarPermission(PERMISSIONS.SIDEBAR.FUND_MANAGEMENT), async (req, res) => {
  try {
    if (!await checkAdminUserAccess(req, req.params.id)) {
      return res.status(403).json({ success: false, message: 'Access denied' })
    }

    const Wallet = (await import('../models/Wallet.js')).default
    const wallet = await Wallet.findOne({ userId: req.params.id })
    if (!wallet) {
      return res.status(404).json({ success: false, message: 'Wallet not found' })
    }

    const lock = wallet.locks.id(req.params.lockId)
    if (!lock) {
      return res.status(404).json({ success: false, message: 'Lock not found' })
    }

    if (!lock.releasedAt) {
      lock.releasedAt = new Date()
      lock.releasedBy = req.admin?._id || null
      await wallet.save()
      console.log(`[Admin] Released a $${lock.amount} lock for user ${req.params.id}. Locked total: $${wallet.lockedAmount}`)
    }

    res.json({ success: true, message: 'Lock released', wallet })
  } catch (error) {
    console.error('Error releasing deposit lock:', error)
    res.status(500).json({ success: false, message: 'Error releasing lock', error: error.message })
  }
})

// POST /api/admin/trading-account/:id/add-fund - Add funds to trading account (Admin only)
router.post('/trading-account/:id/add-fund', requireSidebarPermission(PERMISSIONS.SIDEBAR.FUND_MANAGEMENT), async (req, res) => {
  try {
    const { amount, reason, adminId } = req.body
    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid amount' })
    }
    
    const TradingAccount = (await import('../models/TradingAccount.js')).default
    const Transaction = (await import('../models/Transaction.js')).default
    const account = await TradingAccount.findById(req.params.id)
    if (!account) {
      return res.status(404).json({ success: false, message: 'Trading account not found' })
    }
    
    const previousBalance = account.balance || 0
    account.balance = previousBalance + parseFloat(amount)
    await account.save()
    
    // Create transaction record for admin fund addition
    await Transaction.create({
      userId: account.userId,
      type: 'Admin_Fund_Add',
      amount: parseFloat(amount),
      paymentMethod: 'System',
      tradingAccountId: account._id,
      tradingAccountName: account.accountId,
      description: reason || 'Admin fund addition',
      status: 'Completed',
      transactionRef: `ADMIN${Date.now()}`,
      processedBy: adminId || null,
      processedAt: new Date()
    })
    
    res.json({ 
      success: true,
      message: 'Funds added to trading account successfully',
      previousBalance,
      newBalance: account.balance
    })
  } catch (error) {
    console.error('Error adding funds to trading account:', error)
    res.status(500).json({ success: false, message: 'Error adding funds', error: error.message })
  }
})

// POST /api/admin/trading-account/:id/deduct - Deduct funds from trading account (Admin only)
router.post('/trading-account/:id/deduct', requireSidebarPermission(PERMISSIONS.SIDEBAR.FUND_MANAGEMENT), async (req, res) => {
  try {
    const { amount, reason } = req.body
    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid amount' })
    }
    
    const TradingAccount = (await import('../models/TradingAccount.js')).default
    const account = await TradingAccount.findById(req.params.id)
    if (!account) {
      return res.status(404).json({ success: false, message: 'Trading account not found' })
    }
    
    if ((account.balance || 0) < amount) {
      return res.status(400).json({ success: false, message: 'Insufficient balance in trading account' })
    }
    
    account.balance = (account.balance || 0) - parseFloat(amount)
    await account.save()
    
    res.json({ 
      success: true,
      message: 'Funds deducted from trading account successfully',
      newBalance: account.balance
    })
  } catch (error) {
    console.error('Error deducting funds from trading account:', error)
    res.status(500).json({ success: false, message: 'Error deducting funds', error: error.message })
  }
})

// PUT /api/admin/users/:id/block - Block/Unblock user
router.put('/users/:id/block', requireEmployeePermission(PERMISSIONS.EMPLOYEE.MANAGE_USERS), async (req, res) => {
  try {
    if (!await checkAdminUserAccess(req, req.params.id)) {
      return res.status(403).json({ success: false, message: 'Access denied' })
    }
    const { blocked, reason } = req.body
    
    const user = await User.findById(req.params.id)
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }
    
    user.isBlocked = blocked
    user.blockReason = blocked ? (reason || 'Blocked by admin') : ''
    await user.save()
    
    res.json({ 
      success: true,
      message: blocked ? 'User blocked successfully' : 'User unblocked successfully',
      isBlocked: user.isBlocked
    })
  } catch (error) {
    console.error('Error updating user block status:', error)
    res.status(500).json({ success: false, message: 'Error updating user status', error: error.message })
  }
})

// PUT /api/admin/users/:id/ban - Ban/Unban user
router.put('/users/:id/ban', requireEmployeePermission(PERMISSIONS.EMPLOYEE.MANAGE_USERS), async (req, res) => {
  try {
    if (!await checkAdminUserAccess(req, req.params.id)) {
      return res.status(403).json({ success: false, message: 'Access denied' })
    }
    const { banned, reason } = req.body
    
    const user = await User.findById(req.params.id)
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }
    
    user.isBanned = banned
    user.banReason = banned ? (reason || 'Banned by admin') : ''
    if (banned) {
      user.isBlocked = true
    }
    await user.save()

    // Send email notification
    try {
      if (user.email) {
        const settings = await EmailSettings.findOne()
        const templateSlug = banned ? 'account_banned' : 'account_unbanned'
        await sendTemplateEmail(templateSlug, user.email, {
          firstName: user.firstName || user.email.split('@')[0],
          email: user.email,
          reason: reason || 'Policy violation',
          date: new Date().toLocaleString(),
          platformName: settings?.platformName || 'Forexmt24',
          loginUrl: settings?.loginUrl || 'https://forexmt24.com/login',
          supportEmail: settings?.supportEmail || 'support@forexmt24.com',
          year: new Date().getFullYear().toString()
        })
      }
    } catch (emailError) {
      console.error('Error sending ban/unban email:', emailError)
    }
    
    res.json({ 
      success: true,
      message: banned ? 'User banned successfully' : 'User unbanned successfully',
      isBanned: user.isBanned
    })
  } catch (error) {
    console.error('Error updating user ban status:', error)
    res.status(500).json({ success: false, message: 'Error updating user status', error: error.message })
  }
})

// DELETE /api/admin/users/:id - Delete user
router.delete('/users/:id', requireEmployeePermission(PERMISSIONS.EMPLOYEE.DELETE_USERS), async (req, res) => {
  try {
    if (!await checkAdminUserAccess(req, req.params.id)) {
      return res.status(403).json({ success: false, message: 'Access denied' })
    }
    const user = await User.findByIdAndDelete(req.params.id)
    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }
    res.json({ message: 'User deleted successfully' })
  } catch (error) {
    res.status(500).json({ message: 'Error deleting user', error: error.message })
  }
})

// ==================== CREDIT/BONUS SYSTEM ====================

// POST /api/admin/trading-account/:id/add-credit - Add credit/bonus to trading account
router.post('/trading-account/:id/add-credit', requireSidebarPermission(PERMISSIONS.SIDEBAR.BONUS_MANAGEMENT), async (req, res) => {
  try {
    const { amount, reason, adminId } = req.body
    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid amount' })
    }
    
    const TradingAccount = (await import('../models/TradingAccount.js')).default
    const account = await TradingAccount.findById(req.params.id)
    if (!account) {
      return res.status(404).json({ success: false, message: 'Trading account not found' })
    }
    
    const previousCredit = account.credit || 0
    account.credit = previousCredit + parseFloat(amount)
    await account.save()
    
    // Log the credit addition (optional - don't fail if logging fails)
    if (adminId) {
      try {
        const AdminLog = (await import('../models/AdminLog.js')).default
        await AdminLog.create({
          adminId,
          action: 'ADD_CREDIT',
          targetType: 'TRADING_ACCOUNT',
          targetId: account._id,
          previousValue: { credit: previousCredit },
          newValue: { credit: account.credit },
          reason: reason || 'Credit/Bonus added'
        })
      } catch (logError) {
        console.error('Error logging credit addition:', logError)
      }
    }
    
    res.json({ 
      success: true,
      message: 'Credit added successfully',
      previousCredit,
      newCredit: account.credit,
      balance: account.balance
    })
  } catch (error) {
    console.error('Error adding credit:', error)
    res.status(500).json({ success: false, message: 'Error adding credit', error: error.message })
  }
})

// POST /api/admin/trading-account/:id/remove-credit - Remove credit from trading account
router.post('/trading-account/:id/remove-credit', requireSidebarPermission(PERMISSIONS.SIDEBAR.BONUS_MANAGEMENT), async (req, res) => {
  try {
    const { amount, reason, adminId } = req.body
    if (!amount || amount <= 0) {
      return res.status(400).json({ message: 'Invalid amount' })
    }
    
    const TradingAccount = (await import('../models/TradingAccount.js')).default
    const account = await TradingAccount.findById(req.params.id)
    if (!account) {
      return res.status(404).json({ message: 'Trading account not found' })
    }
    
    const previousCredit = account.credit || 0
    if (amount > previousCredit) {
      return res.status(400).json({ message: 'Cannot remove more credit than available' })
    }
    
    account.credit = previousCredit - parseFloat(amount)
    await account.save()
    
    // Log the credit removal (optional)
    if (adminId) {
      try {
        const AdminLog = (await import('../models/AdminLog.js')).default
        await AdminLog.create({
          adminId,
          action: 'REMOVE_CREDIT',
          targetType: 'TRADING_ACCOUNT',
          targetId: account._id,
          previousValue: { credit: previousCredit },
          newValue: { credit: account.credit },
          reason: reason || 'Credit removed'
        })
      } catch (logError) {
        console.error('Error logging credit removal:', logError)
      }
    }
    
    res.json({ 
      message: 'Credit removed successfully',
      previousCredit,
      newCredit: account.credit
    })
  } catch (error) {
    console.error('Error removing credit:', error)
    res.status(500).json({ message: 'Error removing credit', error: error.message })
  }
})

// GET /api/admin/trading-account/:id/summary - Get account summary with equity calculation
router.get('/trading-account/:id/summary', requireSidebarPermission(PERMISSIONS.SIDEBAR.USER_MANAGEMENT), async (req, res) => {
  try {
    const TradingAccount = (await import('../models/TradingAccount.js')).default
    const Trade = (await import('../models/Trade.js')).default
    
    const account = await TradingAccount.findById(req.params.id).populate('userId', 'firstName lastName email')
    if (!account) {
      return res.status(404).json({ message: 'Trading account not found' })
    }
    
    // Get open trades for margin calculation
    const openTrades = await Trade.find({ tradingAccountId: account._id, status: 'OPEN' })
    
    const usedMargin = openTrades.reduce((sum, t) => sum + (t.marginUsed || 0), 0)
    const floatingPnl = openTrades.reduce((sum, t) => sum + (t.floatingPnl || 0), 0)
    
    // Equity = Balance + Credit + Floating PnL
    const equity = account.balance + (account.credit || 0) + floatingPnl
    // Free Margin = Balance - Used Margin (not equity based)
    const freeMargin = account.balance - usedMargin
    const marginLevel = usedMargin > 0 ? (equity / usedMargin) * 100 : 0
    
    res.json({
      account: {
        _id: account._id,
        accountId: account.accountId,
        userId: account.userId,
        balance: account.balance,
        credit: account.credit || 0,
        equity,
        usedMargin,
        freeMargin,
        marginLevel: marginLevel.toFixed(2),
        floatingPnl,
        leverage: account.leverage,
        status: account.status,
        openTradesCount: openTrades.length
      }
    })
  } catch (error) {
    console.error('Error fetching account summary:', error)
    res.status(500).json({ message: 'Error fetching account summary', error: error.message })
  }
})

// POST /api/admin/login-as-user/:userId - Generate token to login as user
router.post('/login-as-user/:userId', requireEmployeePermission(PERMISSIONS.EMPLOYEE.MANAGE_USERS), async (req, res) => {
  try {
    if (!await checkAdminUserAccess(req, req.params.userId)) {
      return res.status(403).json({ success: false, message: 'Access denied' })
    }
    const { adminId } = req.body
    
    const user = await User.findById(req.params.userId).select('-password')
    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }
    
    // Log the admin login as user action (optional)
    if (adminId) {
      try {
        const AdminLog = (await import('../models/AdminLog.js')).default
        await AdminLog.create({
          adminId,
          action: 'LOGIN_AS_USER',
          targetType: 'USER',
          targetId: user._id,
          reason: `Admin logged in as user: ${user.email}`
        })
      } catch (logError) {
        console.error('Error logging login as user:', logError)
      }
    }
    
    // Generate a simple token (in production, use JWT)
    const jwt = (await import('jsonwebtoken')).default
    const token = jwt.sign(
      { userId: user._id, email: user.email, isAdminSession: true },
      process.env.JWT_SECRET || 'your-secret-key',
      { expiresIn: '2h' }
    )
    
    res.json({
      message: 'Login as user successful',
      token,
      user
    })
  } catch (error) {
    console.error('Error logging in as user:', error)
    res.status(500).json({ message: 'Error logging in as user', error: error.message })
  }
})

// ==================== PASSWORD RESET REQUESTS ====================

// GET /api/admin/password-reset-requests - Get all password reset requests
router.get('/password-reset-requests', requireSidebarPermission(PERMISSIONS.SIDEBAR.USER_MANAGEMENT), async (req, res) => {
  try {
    const PasswordResetRequest = (await import('../models/PasswordResetRequest.js')).default
    const { status } = req.query
    
    const filter = status ? { status } : {}
    
    // Filter by admin's users (both ADMIN and SUPER_ADMIN)
    const resetUserIds = await getAdminUserIds(req.admin)
    if (resetUserIds) filter.userId = { $in: resetUserIds }
    
    const requests = await PasswordResetRequest.find(filter)
      .populate('userId', 'firstName lastName email phone')
      .sort({ createdAt: -1 })
    
    // Get stats
    const pendingCount = await PasswordResetRequest.countDocuments({ ...filter, status: 'Pending' })
    const completedCount = await PasswordResetRequest.countDocuments({ ...filter, status: 'Completed' })
    const rejectedCount = await PasswordResetRequest.countDocuments({ ...filter, status: 'Rejected' })
    
    res.json({ 
      success: true, 
      requests,
      stats: { pending: pendingCount, completed: completedCount, rejected: rejectedCount }
    })
  } catch (error) {
    console.error('Error fetching password reset requests:', error)
    res.status(500).json({ success: false, message: 'Error fetching requests', error: error.message })
  }
})

// PUT /api/admin/password-reset-requests/:id/process - Process password reset request
router.put('/password-reset-requests/:id/process', requireEmployeePermission(PERMISSIONS.EMPLOYEE.MANAGE_USERS), async (req, res) => {
  try {
    const { action, newPassword, adminRemarks } = req.body
    const PasswordResetRequest = (await import('../models/PasswordResetRequest.js')).default
    
    const request = await PasswordResetRequest.findById(req.params.id).populate('userId')
    if (!request) {
      return res.status(404).json({ success: false, message: 'Request not found' })
    }
    
    if (request.status !== 'Pending') {
      return res.status(400).json({ success: false, message: 'Request already processed' })
    }
    
    if (action === 'approve') {
      if (!newPassword || newPassword.length < 6) {
        return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' })
      }
      
      // Update user password
      const user = await User.findById(request.userId._id)
      if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' })
      }
      
      // Update email if requested
      if (request.newEmail) {
        user.email = request.newEmail
      }
      
      user.password = newPassword
      await user.save()
      
      request.status = 'Completed'
      request.processedAt = new Date()
      request.adminRemarks = adminRemarks || 'Password reset and sent to user email'
      await request.save()
      
      console.log(`[Password Reset] Completed for user: ${user.email}`)
      
      res.json({ 
        success: true, 
        message: `Password reset for ${user.email}. New password: ${newPassword}`,
        email: request.newEmail || request.email
      })
    } else if (action === 'reject') {
      request.status = 'Rejected'
      request.processedAt = new Date()
      request.adminRemarks = adminRemarks || 'Request rejected'
      await request.save()
      
      res.json({ success: true, message: 'Request rejected' })
    } else {
      return res.status(400).json({ success: false, message: 'Invalid action' })
    }
  } catch (error) {
    console.error('Error processing password reset:', error)
    res.status(500).json({ success: false, message: 'Error processing request', error: error.message })
  }
})

export default router
