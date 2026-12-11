import express from 'express'
import User from '../models/User.js'
import IBPlan from '../models/IBPlanNew.js'
import IBCommission from '../models/IBCommissionNew.js'
import IBWallet from '../models/IBWallet.js'
import IBLevel from '../models/IBLevel.js'
import IBSettings from '../models/IBSettings.js'
import Admin from '../models/Admin.js'
import ibEngine from '../services/ibEngineNew.js'
import mongoose from 'mongoose'
import { verifyAdminToken } from '../middleware/rbac.js'
import { getAdminUserIds } from '../utils/adminFilter.js'

const router = express.Router()

// ==================== USER ROUTES ====================

// POST /api/ib/apply - Apply to become an IB
router.post('/apply', async (req, res) => {
  try {
    const { userId } = req.body
    if (!userId) {
      return res.status(400).json({ success: false, message: 'User ID is required' })
    }

    const user = await ibEngine.applyForIB(userId)
    res.json({
      success: true,
      message: 'IB application submitted successfully',
      user: {
        _id: user._id,
        firstName: user.firstName,
        isIB: user.isIB,
        ibStatus: user.ibStatus,
        referralCode: user.referralCode,
        ibLevel: user.ibLevel
      }
    })
  } catch (error) {
    console.error('Error applying for IB:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// POST /api/ib/register-referral - Register with referral code
router.post('/register-referral', async (req, res) => {
  try {
    const { userId, referralCode } = req.body
    if (!userId || !referralCode) {
      return res.status(400).json({ success: false, message: 'User ID and referral code are required' })
    }

    const result = await ibEngine.registerWithReferral(userId, referralCode)
    res.json({
      success: true,
      message: 'Referral registered successfully',
      referredBy: result.referringIB.firstName
    })
  } catch (error) {
    console.error('Error registering referral:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// GET /api/ib/my-profile/:userId - Get IB profile
router.get('/my-profile/:userId', async (req, res) => {
  try {
    const { userId } = req.params
    
    // Validate userId
    if (!userId || userId === 'undefined' || userId === 'null') {
      return res.status(400).json({ success: false, message: 'Invalid user ID' })
    }
    
    const user = await User.findById(userId).populate('ibPlanId').populate('ibLevelId')
    
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }

    if (!user.isIB) {
      return res.json({ success: true, isIB: false })
    }

    const wallet = await IBWallet.getOrCreateWallet(userId)
    const stats = await ibEngine.getIBStats(userId)
    
    // Get level progress
    let levelProgress = null
    try {
      levelProgress = await ibEngine.getIBLevelProgress(userId)
    } catch (e) {
      console.error('Error getting level progress:', e)
    }

    // Check for auto-upgrade
    if (user.autoUpgradeEnabled) {
      await ibEngine.checkAndUpgradeLevel(userId)
    }

    // Fetch admin branding for referral link
    let adminBranding = null
    if (user.assignedAdmin) {
      const admin = await Admin.findById(user.assignedAdmin).select('brandName logo urlSlug customDomain')
      if (admin) {
        adminBranding = {
          brandName: admin.brandName || '',
          logo: admin.logo || '',
          urlSlug: admin.urlSlug || '',
          customDomain: admin.customDomain || null
        }
      }
    }

    // Resolved exactly as processTradeCommission resolves it, so what the IB
    // reads here is what they will actually be paid.
    let paidPlan = user.ibPlanId && user.ibPlanId._id
      ? user.ibPlanId
      : await IBPlan.findById(user.ibPlanId)
    if (paidPlan && String(paidPlan.adminId || '') !== String(user.assignedAdmin || '')) {
      paidPlan = null
    }
    if (!paidPlan) paidPlan = await IBPlan.getDefaultPlan(user.assignedAdmin || null)

    res.json({
      success: true,
      isIB: true,
      plan: paidPlan ? {
        name: paidPlan.name,
        maxLevels: paidPlan.maxLevels,
        commissionType: paidPlan.commissionType,
        levels: (paidPlan.levels || []).map(l => ({ level: l.level, rate: l.rate }))
      } : null,
      ibUser: {
        _id: user._id,
        firstName: user.firstName,
        email: user.email,
        referralCode: user.referralCode,
        ibStatus: user.ibStatus,
        ibLevel: user.ibLevel,
        ibLevelOrder: user.ibLevelOrder,
        ibLevelId: user.ibLevelId,
        autoUpgradeEnabled: user.autoUpgradeEnabled,
        ibPlan: user.ibPlanId
      },
      wallet,
      stats: stats.stats,
      levelProgress,
      adminBranding
    })
  } catch (error) {
    console.error('Error fetching IB profile:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// GET /api/ib/my-referrals/:userId - Get direct referrals
router.get('/my-referrals/:userId', async (req, res) => {
  try {
    const { userId } = req.params
    
    const referrals = await User.find({ parentIBId: userId })
      .select('firstName email createdAt isIB ibStatus')
      .sort({ createdAt: -1 })

    res.json({ success: true, referrals })
  } catch (error) {
    console.error('Error fetching referrals:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// GET /api/ib/my-commissions/:userId - Get commission history
router.get('/my-commissions/:userId', async (req, res) => {
  try {
    const { userId } = req.params
    const { limit = 50, offset = 0 } = req.query

    const commissions = await IBCommission.find({ ibUserId: userId })
      .populate('traderUserId', 'firstName email')
      .populate('tradeId', 'tradeId symbol side')
      .sort({ createdAt: -1 })
      .skip(parseInt(offset))
      .limit(parseInt(limit))

    const total = await IBCommission.countDocuments({ ibUserId: userId })

    res.json({ success: true, commissions, total })
  } catch (error) {
    console.error('Error fetching commissions:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// GET /api/ib/my-downline/:userId - Get downline tree
router.get('/my-downline/:userId', async (req, res) => {
  try {
    const { userId } = req.params
    const { maxDepth = 5 } = req.query

    const tree = await ibEngine.getIBTree(
      new mongoose.Types.ObjectId(userId), 
      parseInt(maxDepth)
    )

    res.json({ success: true, tree })
  } catch (error) {
    console.error('Error fetching downline:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// POST /api/ib/withdraw - Withdraw to main wallet
router.post('/withdraw', async (req, res) => {
  try {
    const { userId, amount } = req.body
    if (!userId || !amount || amount <= 0) {
      return res.status(400).json({ success: false, message: 'Valid user ID and amount are required' })
    }

    const result = await ibEngine.withdrawToWallet(userId, parseFloat(amount))
    res.json({
      success: true,
      message: `Successfully withdrew $${amount} to main wallet`,
      ...result
    })
  } catch (error) {
    console.error('Error withdrawing:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// ==================== ADMIN ROUTES ====================

// GET /api/ib/admin/all - Get all IBs
router.get('/admin/all', verifyAdminToken, async (req, res) => {
  try {
    const { status, limit = 50, offset = 0 } = req.query

    let query = { isIB: true }
    if (status) query.ibStatus = status
    
    // Filter by admin's users (both ADMIN and SUPER_ADMIN)
    const userIds = await getAdminUserIds(req.admin)
    if (userIds) query._id = { $in: userIds }

    const ibs = await User.find(query)
      .populate('ibPlanId', 'name')
      .select('firstName email referralCode ibStatus ibLevel ibPlanId createdAt')
      .sort({ createdAt: -1 })
      .skip(parseInt(offset))
      .limit(parseInt(limit))

    const total = await User.countDocuments(query)

    // Get wallet balances for each IB
    const ibsWithWallets = await Promise.all(ibs.map(async (ib) => {
      const wallet = await IBWallet.findOne({ ibUserId: ib._id })
      return {
        ...ib.toObject(),
        walletBalance: wallet?.balance || 0,
        totalEarned: wallet?.totalEarned || 0
      }
    }))

    res.json({ success: true, ibs: ibsWithWallets, total })
  } catch (error) {
    console.error('Error fetching IBs:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// GET /api/ib/admin/pending - Get pending IB applications
router.get('/admin/pending', verifyAdminToken, async (req, res) => {
  try {
    let pendingQuery = { isIB: true, ibStatus: 'PENDING' }
    const pendingUserIds = await getAdminUserIds(req.admin)
    if (pendingUserIds) pendingQuery._id = { $in: pendingUserIds }
    const pending = await User.find(pendingQuery)
      .select('firstName lastName email referralCode ibLevel createdAt')
      .sort({ createdAt: -1 })

    res.json({ success: true, pending })
  } catch (error) {
    console.error('Error fetching pending IBs:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// PUT /api/ib/admin/approve/:userId - Approve IB application
router.put('/admin/approve/:userId', verifyAdminToken, async (req, res) => {
  try {
    const { userId } = req.params
    const { planId } = req.body

    const user = await ibEngine.approveIB(userId, planId, req.admin?._id ?? null)
    res.json({
      success: true,
      message: 'IB approved successfully',
      user: {
        _id: user._id,
        firstName: user.firstName,
        ibStatus: user.ibStatus,
        ibPlanId: user.ibPlanId
      }
    })
  } catch (error) {
    console.error('Error approving IB:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// PUT /api/ib/admin/reject/:userId - Reject IB application
router.put('/admin/reject/:userId', verifyAdminToken, async (req, res) => {
  try {
    const { userId } = req.params
    const { reason } = req.body

    const user = await User.findById(userId)
    if (!user) throw new Error('User not found')

    user.ibStatus = 'REJECTED'
    user.ibRejectionReason = reason
    await user.save()

    res.json({
      success: true,
      message: 'IB application rejected',
      user: {
        _id: user._id,
        firstName: user.firstName,
        ibStatus: user.ibStatus
      }
    })
  } catch (error) {
    console.error('Error rejecting IB:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// PUT /api/ib/admin/block/:userId - Block IB
router.put('/admin/block/:userId', verifyAdminToken, async (req, res) => {
  try {
    const { userId } = req.params
    const { reason } = req.body

    const user = await ibEngine.blockIB(userId, reason)
    res.json({
      success: true,
      message: 'IB blocked successfully',
      user: {
        _id: user._id,
        firstName: user.firstName,
        ibStatus: user.ibStatus
      }
    })
  } catch (error) {
    console.error('Error blocking IB:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// PUT /api/ib/admin/unblock/:userId - Unblock IB
router.put('/admin/unblock/:userId', verifyAdminToken, async (req, res) => {
  try {
    const { userId } = req.params
    const user = await User.findById(userId)
    if (!user) throw new Error('User not found')

    user.ibStatus = 'ACTIVE'
    await user.save()

    res.json({
      success: true,
      message: 'IB unblocked successfully',
      user: {
        _id: user._id,
        firstName: user.firstName,
        ibStatus: user.ibStatus
      }
    })
  } catch (error) {
    console.error('Error unblocking IB:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// PUT /api/ib/admin/update/:userId - Update IB details (level)
router.put('/admin/update/:userId', verifyAdminToken, async (req, res) => {
  try {
    const { userId } = req.params
    const { ibLevel } = req.body

    const user = await User.findById(userId)
    if (!user) throw new Error('User not found')
    if (!user.isIB) throw new Error('User is not an IB')

    // Update IB level if provided
    if (ibLevel !== undefined) {
      user.ibLevel = parseInt(ibLevel) || 1
    }

    await user.save()

    res.json({
      success: true,
      message: 'IB updated successfully',
      user: {
        _id: user._id,
        firstName: user.firstName,
        ibLevel: user.ibLevel
      }
    })
  } catch (error) {
    console.error('Error updating IB:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// PUT /api/ib/admin/change-plan/:userId - Change IB plan
router.put('/admin/change-plan/:userId', verifyAdminToken, async (req, res) => {
  try {
    const { userId } = req.params
    const { planId } = req.body

    const user = await User.findById(userId)
    if (!user || !user.isIB) throw new Error('IB not found')

    user.ibPlanId = planId
    await user.save()

    res.json({
      success: true,
      message: 'IB plan changed successfully'
    })
  } catch (error) {
    console.error('Error changing plan:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// GET /api/ib/admin/tree/:userId - Get IB tree for admin
router.get('/admin/tree/:userId', verifyAdminToken, async (req, res) => {
  try {
    const { userId } = req.params
    const { maxDepth = 5 } = req.query

    const tree = await ibEngine.getIBTree(
      new mongoose.Types.ObjectId(userId),
      parseInt(maxDepth)
    )

    res.json({ success: true, tree })
  } catch (error) {
    console.error('Error fetching IB tree:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// GET /api/ib/admin/stats/:userId - Get IB stats for admin
router.get('/admin/stats/:userId', verifyAdminToken, async (req, res) => {
  try {
    const { userId } = req.params
    const stats = await ibEngine.getIBStats(userId)
    res.json({ success: true, ...stats })
  } catch (error) {
    console.error('Error fetching IB stats:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// POST /api/ib/admin/reverse-commission - Reverse a commission
router.post('/admin/reverse-commission', verifyAdminToken, async (req, res) => {
  try {
    const { commissionId, adminId, reason } = req.body
    if (!commissionId || !adminId) {
      return res.status(400).json({ success: false, message: 'Commission ID and Admin ID are required' })
    }

    const commission = await ibEngine.reverseCommission(commissionId, adminId, reason)
    res.json({
      success: true,
      message: 'Commission reversed successfully',
      commission
    })
  } catch (error) {
    console.error('Error reversing commission:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// GET /api/ib/admin/commissions - Get all commissions
router.get('/admin/commissions', verifyAdminToken, async (req, res) => {
  try {
    const { status, limit = 50, offset = 0 } = req.query

    let query = {}
    if (status) query.status = status
    
    // Filter by admin's users (both ADMIN and SUPER_ADMIN)
    const commUserIds = await getAdminUserIds(req.admin)
    if (commUserIds) query.ibUserId = { $in: commUserIds }

    const commissions = await IBCommission.find(query)
      .populate('ibUserId', 'firstName email referralCode')
      .populate('traderUserId', 'firstName email')
      .populate('tradeId', 'tradeId symbol side quantity')
      .sort({ createdAt: -1 })
      .skip(parseInt(offset))
      .limit(parseInt(limit))

    const total = await IBCommission.countDocuments(query)

    // Calculate totals
    let totalsMatch = { status: 'CREDITED' }
    if (commUserIds) totalsMatch.ibUserId = { $in: commUserIds }
    const totals = await IBCommission.aggregate([
      { $match: totalsMatch },
      {
        $group: {
          _id: null,
          totalCommission: { $sum: '$commissionAmount' },
          totalTrades: { $sum: 1 }
        }
      }
    ])

    res.json({
      success: true,
      commissions,
      total,
      summary: {
        totalCommission: totals[0]?.totalCommission || 0,
        totalTrades: totals[0]?.totalTrades || 0
      }
    })
  } catch (error) {
    console.error('Error fetching commissions:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// ==================== PLAN ROUTES ====================

// GET /api/ib/plans - Get all active plans (optionally scoped by adminId)
router.get('/plans', async (req, res) => {
  try {
    const query = { isActive: true }
    if (req.query.adminId) query.adminId = req.query.adminId
    const plans = await IBPlan.find(query).sort({ createdAt: -1 })
    res.json({ success: true, plans })
  } catch (error) {
    console.error('Error fetching plans:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// GET /api/ib/admin/plans - Get all plans (admin-scoped)
router.get('/admin/plans', verifyAdminToken, async (req, res) => {
  try {
    const plans = await IBPlan.find({ adminId: req.admin._id }).sort({ createdAt: -1 })
    
    // Transform plans to include levelCommissions format for frontend compatibility
    const transformedPlans = plans.map(plan => {
      const levelCommissions = {}
      if (plan.levels && Array.isArray(plan.levels)) {
        plan.levels.forEach(l => {
          levelCommissions[`level${l.level}`] = l.rate
        })
      }
      return {
        ...plan.toObject(),
        levelCommissions,
        commissionSources: plan.source
      }
    })
    
    res.json({ success: true, plans: transformedPlans })
  } catch (error) {
    console.error('Error fetching plans:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// POST /api/ib/admin/plans - Create new plan
router.post('/admin/plans', verifyAdminToken, async (req, res) => {
  try {
    const { name, description, maxLevels, commissionType, levelCommissions, commissionSources, minWithdrawalAmount, isDefault } = req.body

    if (!name) {
      return res.status(400).json({ success: false, message: 'Plan name is required' })
    }

    // Convert levelCommissions object to levels array for IBPlanNew.js compatibility
    const levels = []
    const lc = levelCommissions || { level1: 5, level2: 3, level3: 2, level4: 1, level5: 0.5 }
    for (let i = 1; i <= (maxLevels || 3); i++) {
      levels.push({ level: i, rate: lc[`level${i}`] || 0 })
    }

    const plan = await IBPlan.create({
      name,
      adminId: req.admin._id,
      maxLevels: maxLevels || 3,
      commissionType: commissionType || 'PER_LOT',
      levels,
      source: commissionSources || { spread: true, tradeCommission: true, swap: false }
    })

    // If this is default, unset other defaults for this admin only
    if (isDefault) {
      await IBPlan.updateMany(
        { _id: { $ne: plan._id }, adminId: req.admin._id },
        { $set: { isDefault: false } }
      )
    }

    res.json({ success: true, message: 'Plan created successfully', plan })
  } catch (error) {
    console.error('Error creating plan:', error)
    // Handle duplicate key error
    if (error.code === 11000) {
      return res.status(400).json({ success: false, message: 'A plan with this name already exists' })
    }
    res.status(400).json({ success: false, message: error.message })
  }
})

// PUT /api/ib/admin/plans/:planId - Update plan
router.put('/admin/plans/:planId', verifyAdminToken, async (req, res) => {
  try {
    const { planId } = req.params
    const { name, description, maxLevels, commissionType, levelCommissions, commissionSources, minWithdrawalAmount, isActive, isDefault } = req.body

    const plan = await IBPlan.findOne({ _id: planId, adminId: req.admin._id })
    if (!plan) throw new Error('Plan not found')

    if (name) plan.name = name
    if (maxLevels) plan.maxLevels = maxLevels
    if (commissionType) plan.commissionType = commissionType
    if (isActive !== undefined) plan.isActive = isActive

    // The UI edits rates as { level1: n, level2: n, ... }; the schema stores
    // levels: [{ level, rate }]. Writing the object straight onto the document
    // is what made every rate edit a no-op. Rebuild the array the way POST does,
    // across however many levels the plan is now configured for.
    if (levelCommissions) {
      const depth = plan.maxLevels || 3
      const rebuilt = []
      for (let i = 1; i <= depth; i++) {
        rebuilt.push({ level: i, rate: Number(levelCommissions[`level${i}`]) || 0 })
      }
      plan.levels = rebuilt
    } else if (maxLevels) {
      // Depth changed on its own: keep the rates that exist, pad the rest with 0
      // rather than leaving the new levels absent and silently unpaid.
      const existing = new Map((plan.levels || []).map(l => [l.level, l.rate]))
      const rebuilt = []
      for (let i = 1; i <= plan.maxLevels; i++) {
        rebuilt.push({ level: i, rate: existing.get(i) || 0 })
      }
      plan.levels = rebuilt
    }

    if (commissionSources) plan.source = commissionSources

    await plan.save()

    // If this is default, unset other defaults for this admin only
    if (isDefault) {
      await IBPlan.updateMany(
        { _id: { $ne: plan._id }, adminId: req.admin._id },
        { $set: { isDefault: false } }
      )
    }

    res.json({ success: true, message: 'Plan updated successfully', plan })
  } catch (error) {
    console.error('Error updating plan:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// DELETE /api/ib/admin/plans/:planId - Delete plan
router.delete('/admin/plans/:planId', verifyAdminToken, async (req, res) => {
  try {
    const { planId } = req.params
    
    // Check if any IBs are using this plan
    const ibsUsingPlan = await User.countDocuments({ ibPlanId: planId })
    if (ibsUsingPlan > 0) {
      return res.status(400).json({ 
        success: false, 
        message: `Cannot delete plan. ${ibsUsingPlan} IBs are using this plan.` 
      })
    }

    await IBPlan.findOneAndDelete({ _id: planId, adminId: req.admin._id })
    res.json({ success: true, message: 'Plan deleted successfully' })
  } catch (error) {
    console.error('Error deleting plan:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// POST /api/ib/admin/transfer-referrals - Transfer users to a different IB
router.post('/admin/transfer-referrals', verifyAdminToken, async (req, res) => {
  try {
    const { userIds, targetIBId } = req.body

    if (!userIds || !Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({ success: false, message: 'No users selected' })
    }

    if (!targetIBId) {
      return res.status(400).json({ success: false, message: 'Target IB not specified' })
    }

    // Find the target IB user
    const targetIB = await User.findById(targetIBId)
    if (!targetIB) {
      return res.status(404).json({ success: false, message: 'Target IB not found' })
    }

    // Verify target is an active IB
    if (!targetIB.isIB || targetIB.ibStatus !== 'ACTIVE') {
      return res.status(400).json({ success: false, message: 'Target user is not an active IB' })
    }

    let transferredCount = 0

    // Update each user's parentIBId to point to new IB
    for (const userId of userIds) {
      try {
        const result = await User.findByIdAndUpdate(userId, { 
          parentIBId: targetIBId,
          referredBy: targetIB.referralCode
        }, { new: true })
        if (result) {
          transferredCount++
          console.log(`Transferred user ${userId} to IB ${targetIBId}`)
        }
      } catch (err) {
        console.error(`Error transferring user ${userId}:`, err)
      }
    }

    console.log(`[Admin] Transferred ${transferredCount} users to IB ${targetIB.email}`)

    res.json({ 
      success: true, 
      message: `Successfully transferred ${transferredCount} users`,
      transferredCount
    })
  } catch (error) {
    console.error('Error transferring referrals:', error)
    res.status(500).json({ success: false, message: 'Error transferring referrals', error: error.message })
  }
})

// GET /api/ib/admin/dashboard - Admin dashboard stats
router.get('/admin/dashboard', verifyAdminToken, async (req, res) => {
  try {
    const { from, to, ibUserId } = req.query

    let userFilter = { isIB: true }
    let walletFilter = {}
    let commissionFilter = { status: 'CREDITED' }
    let referralFilter = {}

    // Filter by admin's users (both ADMIN and SUPER_ADMIN)
    const dashUserIds = await getAdminUserIds(req.admin)
    if (dashUserIds) {
      userFilter._id = { $in: dashUserIds }
      walletFilter.ibUserId = { $in: dashUserIds }
      commissionFilter.ibUserId = { $in: dashUserIds }
      referralFilter.referredBy = { $in: dashUserIds }
    } else {
      referralFilter.referredBy = { $ne: null }
    }

    // An IB filter has to stay inside the tenant, or one broker could read
    // another broker's commission totals by passing their IB's id.
    if (ibUserId) {
      if (!mongoose.Types.ObjectId.isValid(ibUserId)) {
        return res.status(400).json({ success: false, message: 'Invalid IB id' })
      }
      if (dashUserIds && !dashUserIds.some(id => String(id) === String(ibUserId))) {
        return res.status(403).json({ success: false, message: 'That IB does not belong to you' })
      }
      const scoped = new mongoose.Types.ObjectId(ibUserId)
      walletFilter.ibUserId = scoped
      commissionFilter.ibUserId = scoped
      referralFilter.referredBy = scoped
    }

    // Date range: `to` covers the whole day the admin picked.
    const range = {}
    if (from) range.$gte = new Date(from)
    if (to) {
      const end = new Date(to)
      // A bare YYYY-MM-DD means "that whole day"; the admin UI sends an exact
      // instant for the end of its own local day, which needs no rounding.
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(to))) end.setHours(23, 59, 59, 999)
      range.$lte = end
    }
    if (range.$gte || range.$lte) {
      commissionFilter.createdAt = range
      referralFilter.createdAt = range
    }

    const startOfToday = new Date()
    startOfToday.setHours(0, 0, 0, 0)
    
    const totalIBs = await User.countDocuments(userFilter)
    const activeIBs = await User.countDocuments({ ...userFilter, ibStatus: 'ACTIVE' })
    const pendingIBs = await User.countDocuments({ ...userFilter, ibStatus: 'PENDING' })

    const commissionStats = await IBCommission.aggregate([
      { $match: commissionFilter },
      {
        $group: {
          _id: null,
          totalCommission: { $sum: '$commissionAmount' },
          totalTrades: { $sum: 1 }
        }
      }
    ])

    const walletStats = await IBWallet.aggregate([
      { $match: walletFilter },
      {
        $group: {
          _id: null,
          totalBalance: { $sum: '$balance' },
          totalEarned: { $sum: '$totalEarned' },
          totalWithdrawn: { $sum: '$totalWithdrawn' }
        }
      }
    ])

    // Today's commission ignores the picked range (it is the "today" line under
    // the total) but keeps the IB filter.
    const todayStats = await IBCommission.aggregate([
      { $match: { ...commissionFilter, createdAt: { $gte: startOfToday } } },
      { $group: { _id: null, totalCommission: { $sum: '$commissionAmount' } } }
    ])

    // Pending withdrawals are a current state, not something that happened in a
    // date range, so no range is applied here.
    const pendingStats = await IBWallet.aggregate([
      { $match: { ...walletFilter, pendingWithdrawal: { $gt: 0 } } },
      { $group: { _id: null, totalPending: { $sum: '$pendingWithdrawal' }, count: { $sum: 1 } } }
    ])

    const totalReferrals = await User.countDocuments(referralFilter)

    res.json({
      success: true,
      stats: {
        totalIBs,
        activeIBs,
        pendingIBs,
        totalReferrals,
        totalCommissionPaid: commissionStats[0]?.totalCommission || 0,
        totalTradesWithCommission: commissionStats[0]?.totalTrades || 0,
        todayCommission: todayStats[0]?.totalCommission || 0,
        pendingWithdrawalAmount: pendingStats[0]?.totalPending || 0,
        pendingWithdrawalCount: pendingStats[0]?.count || 0,
        totalIBWalletBalance: walletStats[0]?.totalBalance || 0,
        totalIBEarnings: walletStats[0]?.totalEarned || 0,
        totalIBWithdrawals: walletStats[0]?.totalWithdrawn || 0
      }
    })
  } catch (error) {
    console.error('Error fetching dashboard:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// ==================== IB LEVEL ROUTES ====================

// GET /api/ib/levels - Get all IB levels (public)
router.get('/levels', async (req, res) => {
  try {
    let levels = await IBLevel.getAllLevels()
    if (levels.length === 0) {
      await IBLevel.initializeDefaultLevels()
      levels = await IBLevel.getAllLevels()
    }
    res.json({ success: true, levels })
  } catch (error) {
    console.error('Error fetching levels:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// GET /api/ib/admin/levels - Get all IB levels (admin)
router.get('/admin/levels', verifyAdminToken, async (req, res) => {
  try {
    let levels = await IBLevel.find().sort({ order: 1 })
    if (levels.length === 0) {
      await IBLevel.initializeDefaultLevels()
      levels = await IBLevel.find().sort({ order: 1 })
    }
    res.json({ success: true, levels })
  } catch (error) {
    console.error('Error fetching levels:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// POST /api/ib/admin/levels - Create new IB level
router.post('/admin/levels', verifyAdminToken, async (req, res) => {
  try {
    const { name, order, referralTarget, commissionRate, commissionType, downlineCommission, color, icon } = req.body

    if (!name || order === undefined) {
      return res.status(400).json({ success: false, message: 'Name and order are required' })
    }

    // Check if order already exists
    const existingOrder = await IBLevel.findOne({ order })
    if (existingOrder) {
      return res.status(400).json({ success: false, message: 'A level with this order already exists' })
    }

    const level = await IBLevel.create({
      name,
      order,
      referralTarget: referralTarget || 0,
      commissionRate: commissionRate || 0,
      commissionType: commissionType || 'PER_LOT',
      downlineCommission: downlineCommission || { level1: 0, level2: 0, level3: 0, level4: 0, level5: 0 },
      color: color || '#10B981',
      icon: icon || 'award'
    })

    res.json({ success: true, message: 'Level created successfully', level })
  } catch (error) {
    console.error('Error creating level:', error)
    if (error.code === 11000) {
      return res.status(400).json({ success: false, message: 'A level with this name already exists' })
    }
    res.status(400).json({ success: false, message: error.message })
  }
})

// PUT /api/ib/admin/levels/:levelId - Update IB level
router.put('/admin/levels/:levelId', verifyAdminToken, async (req, res) => {
  try {
    const { levelId } = req.params
    const { name, order, referralTarget, commissionRate, commissionType, downlineCommission, color, icon, isActive } = req.body

    const level = await IBLevel.findById(levelId)
    if (!level) {
      return res.status(404).json({ success: false, message: 'Level not found' })
    }

    // Check if new order conflicts with existing level
    if (order !== undefined && order !== level.order) {
      const existingOrder = await IBLevel.findOne({ order, _id: { $ne: levelId } })
      if (existingOrder) {
        return res.status(400).json({ success: false, message: 'A level with this order already exists' })
      }
    }

    if (name !== undefined) level.name = name
    if (order !== undefined) level.order = order
    if (referralTarget !== undefined) level.referralTarget = referralTarget
    if (commissionRate !== undefined) level.commissionRate = commissionRate
    if (commissionType !== undefined) level.commissionType = commissionType
    if (downlineCommission !== undefined) level.downlineCommission = downlineCommission
    if (color !== undefined) level.color = color
    if (icon !== undefined) level.icon = icon
    if (isActive !== undefined) level.isActive = isActive

    await level.save()

    res.json({ success: true, message: 'Level updated successfully', level })
  } catch (error) {
    console.error('Error updating level:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// DELETE /api/ib/admin/levels/:levelId - Delete IB level
router.delete('/admin/levels/:levelId', verifyAdminToken, async (req, res) => {
  try {
    const { levelId } = req.params

    // Check if any IBs are using this level
    const ibsUsingLevel = await User.countDocuments({ ibLevelId: levelId })
    if (ibsUsingLevel > 0) {
      return res.status(400).json({ 
        success: false, 
        message: `Cannot delete level. ${ibsUsingLevel} IBs are at this level.` 
      })
    }

    await IBLevel.findByIdAndDelete(levelId)
    res.json({ success: true, message: 'Level deleted successfully' })
  } catch (error) {
    console.error('Error deleting level:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// PUT /api/ib/admin/user-level/:userId - Manually change user's IB level
router.put('/admin/user-level/:userId', verifyAdminToken, async (req, res) => {
  try {
    const { userId } = req.params
    const { levelId } = req.body

    const user = await User.findById(userId)
    if (!user || !user.isIB) {
      return res.status(404).json({ success: false, message: 'IB not found' })
    }

    const level = await IBLevel.findById(levelId)
    if (!level) {
      return res.status(404).json({ success: false, message: 'Level not found' })
    }

    user.ibLevelId = level._id
    user.ibLevelOrder = level.order
    await user.save()

    res.json({ 
      success: true, 
      message: `User level changed to ${level.name}`,
      user: {
        _id: user._id,
        firstName: user.firstName,
        ibLevelId: user.ibLevelId,
        ibLevelOrder: user.ibLevelOrder
      }
    })
  } catch (error) {
    console.error('Error changing user level:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// PUT /api/ib/toggle-auto-upgrade/:userId - Toggle auto-upgrade for user
router.put('/toggle-auto-upgrade/:userId', async (req, res) => {
  try {
    const { userId } = req.params
    const { enabled } = req.body

    const user = await User.findById(userId)
    if (!user || !user.isIB) {
      return res.status(404).json({ success: false, message: 'IB not found' })
    }

    user.autoUpgradeEnabled = enabled !== undefined ? enabled : !user.autoUpgradeEnabled
    await user.save()

    res.json({ 
      success: true, 
      message: `Auto-upgrade ${user.autoUpgradeEnabled ? 'enabled' : 'disabled'}`,
      autoUpgradeEnabled: user.autoUpgradeEnabled
    })
  } catch (error) {
    console.error('Error toggling auto-upgrade:', error)
    res.status(400).json({ success: false, message: error.message })
  }
})

// POST /api/ib/admin/init-levels - Initialize default levels
router.post('/admin/init-levels', verifyAdminToken, async (req, res) => {
  try {
    await IBLevel.initializeDefaultLevels()
    const levels = await IBLevel.getAllLevels()
    res.json({ success: true, message: 'Default levels initialized', levels })
  } catch (error) {
    console.error('Error initializing levels:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// ==================== SETTINGS ROUTES ====================

// GET /api/ib/admin/settings - Get IB settings (admin-scoped)
router.get('/admin/settings', verifyAdminToken, async (req, res) => {
  try {
    const settings = await IBSettings.getSettings(req.admin._id)
    res.json({ success: true, settings })
  } catch (error) {
    console.error('Error fetching IB settings:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// PUT /api/ib/admin/settings - Update IB settings (admin-scoped)
router.put('/admin/settings', verifyAdminToken, async (req, res) => {
  try {
    const settings = await IBSettings.getSettings(req.admin._id)
    const { 
      ibRequirements, 
      commissionSettings, 
      isEnabled, 
      allowNewApplications, 
      autoApprove 
    } = req.body

    if (ibRequirements) {
      settings.ibRequirements = { ...settings.ibRequirements, ...ibRequirements }
    }
    if (commissionSettings) {
      settings.commissionSettings = { ...settings.commissionSettings, ...commissionSettings }
    }
    if (isEnabled !== undefined) settings.isEnabled = isEnabled
    if (allowNewApplications !== undefined) settings.allowNewApplications = allowNewApplications
    if (autoApprove !== undefined) settings.autoApprove = autoApprove

    await settings.save()
    res.json({ success: true, settings })
  } catch (error) {
    console.error('Error updating IB settings:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

export default router
