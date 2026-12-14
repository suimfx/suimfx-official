import { useState, useEffect } from 'react'
import AdminLayout from '../components/AdminLayout'
import { 
  TrendingUp,
  TrendingDown,
  Search,
  RefreshCw,
  ChevronDown,
  Eye,
  XCircle,
  CheckCircle,
  Clock,
  Plus,
  Edit,
  X,
  Trash2
} from 'lucide-react'
import priceService from '../services/priceService'
import binanceApiService from '../services/binanceApi'
import priceStreamService from '../services/priceStream'
import { API_URL } from '../config/api'
import { getAdminHeaders } from '../utils/adminApi'

const AdminTradeManagement = () => {
  const [searchTerm, setSearchTerm] = useState('')
  const [filterStatus, setFilterStatus] = useState('all')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [dateFieldMode, setDateFieldMode] = useState('opened') // 'opened' | 'closed' — matches API dateField
  const [accountTypeFilter, setAccountTypeFilter] = useState('real') // 'real' or 'demo'
  const [trades, setTrades] = useState([])
  const [stats, setStats] = useState({ total: 0, open: 0, volume: 0, pnl: 0 })
  const [loading, setLoading] = useState(true)
  const [showCreateModal, setShowCreateModal] = useState(false)
  const [showEditModal, setShowEditModal] = useState(false)
  // Editing a trade rewrites a real balance, so the change is shown back
  // before it is applied: field, old value, new value.
  const [pendingEdit, setPendingEdit] = useState(null)
  const [showCloseModal, setShowCloseModal] = useState(false)
  const [selectedTrade, setSelectedTrade] = useState(null)
  const [users, setUsers] = useState([])
  const [tradingAccounts, setTradingAccounts] = useState([])
  const [createForm, setCreateForm] = useState({
    userId: '',
    tradingAccountId: '',
    symbol: 'XAUUSD',
    side: 'BUY',
    orderType: 'MARKET',
    quantity: 0.01,
    openPrice: 0,
    stopLoss: '',
    takeProfit: ''
  })
  const [editForm, setEditForm] = useState({
    openPrice: 0,
    closePrice: '',
    quantity: 0,
    stopLoss: '',
    takeProfit: '',
    realizedPnl: 0
  })
  const [marketPrices, setMarketPrices] = useState({})
  const [loadingPrices, setLoadingPrices] = useState(false)
  const [closeFormPrice, setCloseFormPrice] = useState(0)
  const [livePrices, setLivePrices] = useState({})
  
  // Pagination
  const [currentPage, setCurrentPage] = useState(1)
  const [totalTrades, setTotalTrades] = useState(0)
  const tradesPerPage = 20

  useEffect(() => {
    fetchTrades()
    fetchUsers()
  }, [filterStatus, currentPage, accountTypeFilter, dateFrom, dateTo, dateFieldMode])

  // Fetch live prices for open trades via WebSocket for institutional-grade streaming
  useEffect(() => {
    const unsubscribe = priceStreamService.subscribe('adminTradeManagement', (prices, updated, timestamp) => {
      // Only update if we have valid prices (prevent flickering to zero)
      if (!prices || Object.keys(prices).length === 0) return
      
      // Merge prices to prevent losing existing data
      setLivePrices(prev => {
        const merged = { ...prev }
        Object.entries(prices).forEach(([symbol, price]) => {
          if (price && price.bid) {
            merged[symbol] = price
          }
        })
        return merged
      })
    })
    
    // Subscribe to SL/TP triggered events - auto-refresh trades when SL/TP closes a trade
    const unsubscribeSlTp = priceStreamService.subscribeSlTp('adminTradeManagement', (data) => {
      console.log('[AdminTrade] SL/TP triggered, refreshing trades:', data)
      // Refresh trades list when any trade is closed by SL/TP
      fetchTrades()
    })
    
    return () => {
      unsubscribe()
      unsubscribeSlTp()
    }
  }, [])

  // Fallback: Fetch prices via API if WebSocket prices are empty
  useEffect(() => {
    const fetchPricesForTrades = async () => {
      const openTrades = trades.filter(t => t.status === 'OPEN')
      if (openTrades.length === 0) return
      
      // Get unique symbols from open trades
      const symbols = [...new Set(openTrades.map(t => t.symbol))]
      
      // Check if we already have prices for all symbols
      const missingSymbols = symbols.filter(s => !livePrices[s]?.bid)
      if (missingSymbols.length === 0) return
      
      try {
        const res = await fetch(`${API_URL}/prices/batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbols })
        })
        const data = await res.json()
        if (data.success && data.prices) {
          setLivePrices(prev => {
            const merged = { ...prev }
            Object.entries(data.prices).forEach(([symbol, price]) => {
              if (price && price.bid) {
                merged[symbol] = price
              }
            })
            return merged
          })
        }
      } catch (e) {
        console.error('Error fetching prices:', e)
      }
    }
    
    // Fetch immediately and then every 3 seconds
    fetchPricesForTrades()
    const interval = setInterval(fetchPricesForTrades, 3000)
    return () => clearInterval(interval)
  }, [trades])

  // Calculate floating PnL for open trades - matching user's TradingPage calculation
  const calculateFloatingPnl = (trade) => {
    if (trade.status !== 'OPEN') return trade.realizedPnl || 0
    const prices = livePrices[trade.symbol]
    if (!prices || !prices.bid) return trade._lastPnl || 0
    
    const currentPrice = trade.side === 'BUY' ? prices.bid : prices.ask
    if (!currentPrice || currentPrice <= 0) return trade._lastPnl || 0
    
    // Use actual contract size from trade (same as user sees)
    // XAUUSD = 100, XAGUSD = 5000, Crypto = 1, Forex = 100000
    const contractSize = trade.contractSize || getDefaultContractSize(trade.symbol)
    
    const pnl = trade.side === 'BUY'
      ? (currentPrice - trade.openPrice) * trade.quantity * contractSize
      : (trade.openPrice - currentPrice) * trade.quantity * contractSize
    
    // Subtract commission and swap like user's page does
    const finalPnl = pnl - (trade.commission || 0) - (trade.swap || 0)
    trade._lastPnl = finalPnl
    return finalPnl
  }

  // Get default contract size based on symbol (matches backend tradeEngine)
  const getDefaultContractSize = (symbol) => {
    if (symbol === 'XAUUSD') return 100
    if (symbol === 'XAGUSD') return 5000
    if (['BTCUSD', 'ETHUSD', 'LTCUSD', 'XRPUSD', 'BCHUSD', 'BNBUSD', 'SOLUSD', 'ADAUSD', 'DOGEUSD', 'DOTUSD', 'MATICUSD', 'AVAXUSD', 'LINKUSD'].includes(symbol)) return 1
    return 100000 // Forex default
  }

  const fetchUsers = async () => {
    try {
      const res = await fetch(`${API_URL}/admin/users`, { headers: getAdminHeaders() })
      const data = await res.json()
      if (data.users) setUsers(data.users)
    } catch (error) {
      console.error('Error fetching users:', error)
    }
  }

  const fetchTradingAccounts = async (userId) => {
    try {
      const res = await fetch(`${API_URL}/trading-accounts/user/${userId}`, { headers: getAdminHeaders() })
      const data = await res.json()
      if (data.accounts) setTradingAccounts(data.accounts)
    } catch (error) {
      console.error('Error fetching accounts:', error)
    }
  }

  const fetchMarketPrice = async (symbol, side = null) => {
    setLoadingPrices(true)
    try {
      // Use backend API directly for all symbols - more reliable
      const response = await fetch(`${API_URL}/prices/${symbol}`)
      const data = await response.json()
      
      if (data.success && data.price && data.price.bid && data.price.ask) {
        const priceData = data.price
        setMarketPrices(prev => ({ ...prev, [symbol]: priceData }))
        
        // Auto-set price for market orders
        const currentSide = side || createForm.side
        if (createForm.orderType === 'MARKET') {
          const marketPrice = currentSide === 'BUY' ? priceData.ask : priceData.bid
          setCreateForm(prev => ({ ...prev, openPrice: marketPrice }))
        }
        
        console.log(`Fetched ${symbol} price: Bid=${priceData.bid}, Ask=${priceData.ask}`)
      } else {
        console.warn('No price data received for', symbol, data)
        // Try batch endpoint as fallback
        const batchRes = await fetch(`${API_URL}/prices/batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbols: [symbol] })
        })
        const batchData = await batchRes.json()
        if (batchData.success && batchData.prices && batchData.prices[symbol]) {
          const priceData = batchData.prices[symbol]
          setMarketPrices(prev => ({ ...prev, [symbol]: priceData }))
          
          const currentSide = side || createForm.side
          if (createForm.orderType === 'MARKET') {
            const marketPrice = currentSide === 'BUY' ? priceData.ask : priceData.bid
            setCreateForm(prev => ({ ...prev, openPrice: marketPrice }))
          }
        }
      }
    } catch (error) {
      console.error('Error fetching price:', error)
    }
    setLoadingPrices(false)
  }

  const handleCreateTrade = async () => {
    try {
      const res = await fetch(`${API_URL}/admin/trade/create`, {
        method: 'POST',
        headers: getAdminHeaders(),
        body: JSON.stringify({
          ...createForm,
          quantity: parseFloat(createForm.quantity),
          openPrice: parseFloat(createForm.openPrice),
          stopLoss: createForm.stopLoss ? parseFloat(createForm.stopLoss) : null,
          takeProfit: createForm.takeProfit ? parseFloat(createForm.takeProfit) : null
        })
      })
      const data = await res.json()
      if (data.success) {
        alert('Trade created successfully!')
        setShowCreateModal(false)
        fetchTrades()
        setCreateForm({
          userId: '', tradingAccountId: '', symbol: 'XAUUSD', side: 'BUY',
          orderType: 'MARKET', quantity: 0.01, openPrice: 0, stopLoss: '', takeProfit: ''
        })
      } else {
        alert(data.message || 'Failed to create trade')
      }
    } catch (error) {
      alert('Error creating trade')
    }
  }

  // Full edit trade - admin can change any field
  const num = (v) => (v === '' || v === null || v === undefined ? null : parseFloat(v))

  const buildEditDiff = () => {
    if (!selectedTrade) return []
    const fields = [
      ['Open price', 'openPrice', selectedTrade.openPrice],
      ['Close price', 'closePrice', selectedTrade.closePrice],
      ['Lots', 'quantity', selectedTrade.quantity],
      ['Stop loss', 'stopLoss', selectedTrade.stopLoss],
      ['Take profit', 'takeProfit', selectedTrade.takeProfit],
      ['Realised P&L', 'realizedPnl', selectedTrade.realizedPnl],
    ]
    const show = (v) => (v === null || v === undefined || v === '' ? '-' : String(v))
    return fields
      .map(([label, key, current]) => ({ label, from: show(current ?? null), to: show(num(editForm[key])) }))
      .filter((d) => d.from !== d.to)
  }

  const handleEditTrade = async () => {
    if (!selectedTrade) return
    try {
      const res = await fetch(`${API_URL}/admin/trade/edit/${selectedTrade._id}`, {
        method: 'PUT',
        headers: getAdminHeaders(),
        body: JSON.stringify({
          openPrice: parseFloat(editForm.openPrice),
          closePrice: editForm.closePrice ? parseFloat(editForm.closePrice) : null,
          quantity: parseFloat(editForm.quantity),
          stopLoss: editForm.stopLoss ? parseFloat(editForm.stopLoss) : null,
          takeProfit: editForm.takeProfit ? parseFloat(editForm.takeProfit) : null,
          realizedPnl: editForm.realizedPnl ? parseFloat(editForm.realizedPnl) : null
        })
      })
      const data = await res.json()
      if (data.success) {
        alert('Trade updated successfully!')
        setShowEditModal(false)
        fetchTrades()
      } else {
        alert(data.message || 'Failed to update trade')
      }
    } catch (error) {
      alert('Error updating trade')
    }
  }

  const handleCloseTrade = async () => {
    if (!selectedTrade) return
    try {
      // Get current market price for the symbol
      const priceData = livePrices[selectedTrade.symbol]
      let marketPrice = null
      if (priceData) {
        // Use bid for BUY trades (selling), ask for SELL trades (buying back)
        marketPrice = selectedTrade.side === 'BUY' ? priceData.bid : priceData.ask
      }

      const res = await fetch(`${API_URL}/admin/trade/close/${selectedTrade._id}`, {
        method: 'POST',
        headers: getAdminHeaders(),
        body: JSON.stringify({ 
          closePrice: closeFormPrice || null,
          marketPrice: marketPrice 
        })
      })
      const data = await res.json()
      if (data.success) {
        let message = `Trade closed by Admin! P&L: $${data.realizedPnl?.toFixed(2)}`
        if (data.followersClosed > 0) {
          message += ` | ${data.followersClosed} follower trades also closed`
        }
        alert(message)
        setShowCloseModal(false)
        setCloseFormPrice(0)
        fetchTrades()
      } else {
        alert(data.message || 'Failed to close trade')
      }
    } catch (error) {
      alert('Error closing trade')
    }
  }

  const openEditModal = (trade) => {
    setSelectedTrade(trade)
    setEditForm({
      openPrice: trade.openPrice || 0,
      closePrice: trade.closePrice || '',
      quantity: trade.quantity || 0,
      stopLoss: trade.stopLoss || '',
      takeProfit: trade.takeProfit || '',
      realizedPnl: trade.realizedPnl || 0
    })
    setShowEditModal(true)
  }

  const openCloseModal = async (trade) => {
    setSelectedTrade(trade)
    setShowCloseModal(true)
    // Fetch current market price for closing
    try {
      const cryptoSymbols = ['BTCUSD', 'ETHUSD', 'BTCUSDT', 'ETHUSDT']
      let priceData = null
      if (cryptoSymbols.includes(trade.symbol)) {
        const prices = await binanceApiService.getAllPrices([trade.symbol])
        priceData = prices[trade.symbol]
      } else {
        priceData = await priceService.getSymbolPrice(trade.symbol)
      }
      if (priceData) {
        const closePrice = trade.side === 'BUY' ? priceData.bid : priceData.ask
        setCloseFormPrice(closePrice)
      }
    } catch (e) {
      console.error('Error fetching close price:', e)
    }
  }

  // Calculate PnL when admin changes prices
  const calculatePnL = () => {
    if (!selectedTrade || !editForm.closePrice) return
    const contractSize = selectedTrade.contractSize || 100
    const pnl = selectedTrade.side === 'BUY'
      ? (parseFloat(editForm.closePrice) - parseFloat(editForm.openPrice)) * parseFloat(editForm.quantity) * contractSize
      : (parseFloat(editForm.openPrice) - parseFloat(editForm.closePrice)) * parseFloat(editForm.quantity) * contractSize
    setEditForm(prev => ({ ...prev, realizedPnl: Math.round(pnl * 100) / 100 }))
  }

  const fetchTrades = async () => {
    setLoading(true)
    try {
      const offset = (currentPage - 1) * tradesPerPage
      const statusParam = filterStatus !== 'all' ? `&status=${filterStatus.toUpperCase()}` : ''
      const fromParam = dateFrom ? `&dateFrom=${encodeURIComponent(dateFrom)}` : ''
      const toParam = dateTo ? `&dateTo=${encodeURIComponent(dateTo)}` : ''
      const fieldParam = `&dateField=${encodeURIComponent(dateFieldMode)}`
      const res = await fetch(`${API_URL}/admin/trade/all?limit=${tradesPerPage}&offset=${offset}${statusParam}${fromParam}${toParam}${fieldParam}`, { headers: getAdminHeaders() })
      const data = await res.json()
      if (data.trades) {
        setTrades(data.trades)
        setTotalTrades(data.total || data.trades.length)

        // Use backend aggregates (across ALL matching trades, not just current page).
        // Fall back to current-page reduce only if the API hasn't been updated yet.
        const agg = data.aggregates
        if (agg && agg.real && agg.demo) {
          const bucket = accountTypeFilter === 'real' ? agg.real : agg.demo
          setStats({
            total: bucket.totalCount || 0,
            open: bucket.openCount || 0,
            volume: bucket.totalVolume || 0,
            pnl: bucket.totalRealizedPnl || 0,
            realTotal: agg.real.totalCount || 0,
            demoTotal: agg.demo.totalCount || 0
          })
        } else {
          const realTrades = data.trades.filter(t => !(t.tradingAccountId?.isDemo || t.accountType === 'ChallengeAccount' || t.isChallengeAccount))
          const demoTrades = data.trades.filter(t => t.tradingAccountId?.isDemo || t.accountType === 'ChallengeAccount' || t.isChallengeAccount)
          const tradesForStats = accountTypeFilter === 'real' ? realTrades : demoTrades
          const openTrades = tradesForStats.filter(t => t.status === 'OPEN')
          const closedTrades = tradesForStats.filter(t => t.status === 'CLOSED')
          const totalVolume = tradesForStats.reduce((sum, t) => sum + (t.quantity * t.contractSize * t.openPrice), 0)
          const totalPnl = closedTrades.reduce((sum, t) => sum + (t.realizedPnl || 0), 0)
          setStats({
            total: tradesForStats.length,
            open: openTrades.length,
            volume: totalVolume,
            pnl: totalPnl,
            realTotal: realTrades.length,
            demoTotal: demoTrades.length
          })
        }
      }
    } catch (error) {
      console.error('Error fetching trades:', error)
    }
    setLoading(false)
  }

  const getStatusColor = (status) => {
    switch (status?.toUpperCase()) {
      case 'OPEN': return 'bg-green-500/20 text-green-500'
      case 'CLOSED': return 'bg-gray-500/20 text-gray-400'
      case 'PENDING': return 'bg-yellow-500/20 text-yellow-500'
      case 'CANCELLED': return 'bg-red-500/20 text-red-500'
      default: return 'bg-gray-500/20 text-gray-400'
    }
  }

  const fmtTradeTime = (d) => d
    ? new Date(d).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '-'

  const filteredTrades = trades.filter(trade => {
    const matchesSearch = trade.tradeId?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      trade.symbol?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      trade.userId?.firstName?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      trade.userId?.email?.toLowerCase().includes(searchTerm.toLowerCase())
    
    // Filter by account type (real vs demo)
    const isDemo = trade.tradingAccountId?.isDemo || trade.accountType === 'ChallengeAccount' || trade.isChallengeAccount
    const matchesAccountType = accountTypeFilter === 'real' ? !isDemo : isDemo
    
    return matchesSearch && matchesAccountType
  })

  const getStatusIcon = (status) => {
    switch (status?.toUpperCase()) {
      case 'OPEN': return <CheckCircle size={14} />
      case 'CLOSED': return <XCircle size={14} />
      case 'PENDING': return <Clock size={14} />
      default: return null
    }
  }

  return (
    <AdminLayout title="Trade Management" subtitle="Monitor and manage all trading activities">
      {/* Stats */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <div className="bg-dark-800 rounded-xl p-5 border border-gray-800">
          <p className="text-gray-500 text-sm mb-1">Total Trades</p>
          <p className="text-white text-2xl font-bold">{stats.total.toLocaleString()}</p>
          <p className="text-gray-500 text-xs mt-1">
            {accountTypeFilter === 'real' ? 'Real Accounts' : 'Demo Accounts'}
          </p>
        </div>
        <div className="bg-dark-800 rounded-xl p-5 border border-gray-800">
          <p className="text-gray-500 text-sm mb-1">Open Positions</p>
          <p className="text-white text-2xl font-bold">{stats.open}</p>
          <p className="text-gray-500 text-xs mt-1">
            {accountTypeFilter === 'real' ? 'Real Accounts' : 'Demo Accounts'}
          </p>
        </div>
        <div className="bg-dark-800 rounded-xl p-5 border border-gray-800">
          <p className="text-gray-500 text-sm mb-1">Total Volume</p>
          <p className="text-white text-2xl font-bold">${(stats.volume / 1000000).toFixed(2)}M</p>
        </div>
        <div className="bg-dark-800 rounded-xl p-5 border border-gray-800">
          <p className="text-gray-500 text-sm mb-1">Platform P&L</p>
          <p className={`text-2xl font-bold ${stats.pnl >= 0 ? 'text-green-500' : 'text-red-500'}`}>
            {stats.pnl >= 0 ? '+' : ''}${stats.pnl.toFixed(2)}
          </p>
        </div>
      </div>

      {/* Account Type Tabs */}
      <div className="flex gap-2 mb-4">
        <button
          onClick={() => { setAccountTypeFilter('real'); setCurrentPage(1) }}
          className={`px-4 py-2 rounded-lg font-medium transition-colors flex items-center gap-2 ${
            accountTypeFilter === 'real' 
              ? 'bg-green-500/20 text-green-500 border border-green-500/30' 
              : 'bg-dark-700 text-gray-400 hover:text-white'
          }`}
        >
          <TrendingUp size={18} />
          Real Account Trades
        </button>
        <button
          onClick={() => { setAccountTypeFilter('demo'); setCurrentPage(1) }}
          className={`px-4 py-2 rounded-lg font-medium transition-colors flex items-center gap-2 ${
            accountTypeFilter === 'demo' 
              ? 'bg-blue-500/20 text-blue-500 border border-blue-500/30' 
              : 'bg-dark-700 text-gray-400 hover:text-white'
          }`}
        >
          <TrendingUp size={18} />
          Demo Account Trades
        </button>
      </div>

      {/* Trades Table — toolbar matches All Trades + date row + actions */}
      <div className="bg-dark-800 rounded-xl border border-gray-800 overflow-hidden">
        <div className="flex flex-wrap items-end gap-x-5 gap-y-4 p-4 sm:p-5 border-b border-gray-800">
          <div className="min-w-0 shrink-0">
            <h2 className="text-white font-bold text-lg tracking-tight">All Trades</h2>
            <p className="text-gray-500 text-xs mt-1">
              {accountTypeFilter === 'real' ? 'Real accounts' : 'Demo & challenge accounts'}
            </p>
          </div>

          <div className="flex flex-wrap items-end gap-4">
            <label className="flex flex-col gap-1.5 shrink-0">
              <span className="text-xs text-gray-500">From:</span>
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => { setDateFrom(e.target.value); setCurrentPage(1) }}
                className="w-[148px] sm:w-[158px] bg-[#0d0d0f] border border-gray-600 rounded-lg px-3 py-2.5 text-white text-sm focus:outline-none focus:border-gray-500 [color-scheme:dark]"
                title="From date"
              />
            </label>
            <label className="flex flex-col gap-1.5 shrink-0">
              <span className="text-xs text-gray-500">To:</span>
              <input
                type="date"
                value={dateTo}
                onChange={(e) => { setDateTo(e.target.value); setCurrentPage(1) }}
                className="w-[148px] sm:w-[158px] bg-[#0d0d0f] border border-gray-600 rounded-lg px-3 py-2.5 text-white text-sm focus:outline-none focus:border-gray-500 [color-scheme:dark]"
                title="To date"
              />
            </label>
            <label className="flex flex-col gap-1.5 shrink-0 min-w-[120px]">
              <span className="text-xs text-gray-500">Date by:</span>
              <div className="relative">
                <select
                  value={dateFieldMode}
                  onChange={(e) => { setDateFieldMode(e.target.value); setCurrentPage(1) }}
                  className="appearance-none w-full cursor-pointer bg-[#0d0d0f] border border-gray-600 rounded-lg pl-3 pr-9 py-2.5 text-white text-sm focus:outline-none focus:border-gray-500"
                  title="Use open time or close time for the range"
                >
                  <option value="opened">Open date</option>
                  <option value="closed">Close date</option>
                </select>
                <ChevronDown size={16} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none" />
              </div>
            </label>
            {(dateFrom || dateTo) && (
              <button
                type="button"
                onClick={() => { setDateFrom(''); setDateTo(''); setCurrentPage(1) }}
                className="text-xs text-gray-400 hover:text-white underline underline-offset-2 pb-2 self-end"
              >
                Clear dates
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-end gap-3 sm:gap-4 lg:ml-auto">
            <button
              type="button"
              onClick={() => {
                setShowCreateModal(true)
                fetchMarketPrice('XAUUSD')
              }}
              className="px-2 py-2.5 text-white font-medium hover:text-gray-300 transition-colors shrink-0 whitespace-nowrap"
            >
              + Create Trade
            </button>
            <div className="relative w-full min-[480px]:w-52 sm:w-56 shrink-0">
              <Search size={18} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none" />
              <input
                type="text"
                placeholder="Search trades."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full bg-[#0d0d0f] border border-gray-600 rounded-lg pl-10 pr-4 py-2.5 text-white text-sm placeholder-gray-500 focus:outline-none focus:border-gray-500"
              />
            </div>
            <div className="relative shrink-0 w-full min-[480px]:w-auto">
              <select
                value={filterStatus}
                onChange={(e) => { setFilterStatus(e.target.value); setCurrentPage(1) }}
                className="appearance-none w-full min-[480px]:w-[148px] cursor-pointer bg-[#0d0d0f] border border-gray-600 rounded-lg pl-4 pr-10 py-2.5 text-white text-sm focus:outline-none focus:border-gray-500"
              >
                <option value="all">All Status</option>
                <option value="open">Open</option>
                <option value="closed">Closed</option>
                <option value="pending">Pending</option>
              </select>
              <ChevronDown size={16} className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none" />
            </div>
          </div>
        </div>

        {loading ? (
          <div className="text-center py-12 text-gray-500">Loading trades...</div>
        ) : filteredTrades.length === 0 ? (
          <div className="text-center py-12 text-gray-500">
            <p className="text-lg mb-2">No {accountTypeFilter === 'real' ? 'real' : 'demo'} trades found</p>
            <p className="text-sm text-gray-600">
              {accountTypeFilter === 'real' 
                ? 'No trades from real accounts matching your criteria' 
                : 'No trades from demo accounts matching your criteria'}
            </p>
          </div>
        ) : (
          <>
            {/* Mobile Card View */}
            <div className="block lg:hidden p-4 space-y-3">
              {filteredTrades.map((trade) => (
                <div key={trade._id} className="bg-dark-700 rounded-xl p-4 border border-gray-700">
                  <div className="flex items-center justify-between mb-3">
                    <div className="flex items-center gap-2">
                      <span className="text-white font-medium">{trade.symbol}</span>
                      <span className={`px-2 py-0.5 rounded text-xs font-medium ${
                        trade.side === 'BUY' ? 'bg-green-500/20 text-green-500' : 'bg-red-500/20 text-red-500'
                      }`}>
                        {trade.side}
                      </span>
                      {trade.closedBy === 'ADMIN' && (
                        <span className="px-2 py-0.5 rounded text-xs bg-yellow-500/20 text-yellow-500">Admin Close</span>
                      )}
                    </div>
                    <span className={`flex items-center gap-1 px-2 py-1 rounded-full text-xs ${getStatusColor(trade.status)}`}>
                      {getStatusIcon(trade.status)}
                      {trade.status}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2 text-sm mb-3">
                    <div>
                      <p className="text-gray-500">User</p>
                      <p className="text-white truncate">{trade.userId?.firstName || trade.userId?.email}</p>
                      <p className="text-gray-500 text-xs font-mono truncate">ID: {trade.userId?._id || 'N/A'}</p>
                    </div>
                    <div>
                      <p className="text-gray-500">Lots</p>
                      <p className="text-white">{trade.quantity}</p>
                    </div>
                    <div>
                      <p className="text-gray-500">Open</p>
                      <p className="text-white">${trade.openPrice?.toFixed(5)}</p>
                      <p className="text-gray-500 text-xs">{fmtTradeTime(trade.createdAt)}</p>
                    </div>
                    <div>
                      <p className="text-gray-500">Close</p>
                      {trade.closePrice ? (
                        <>
                          <p className="text-white">${trade.closePrice?.toFixed(5)}</p>
                          <p className="text-gray-500 text-xs">{fmtTradeTime(trade.closedAt)}</p>
                        </>
                      ) : (
                        <p className="text-gray-600">Still open</p>
                      )}
                    </div>
                    <div>
                      <p className="text-gray-500">Live P&L</p>
                      <p className={`font-semibold ${calculateFloatingPnl(trade) >= 0 ? 'text-green-500' : 'text-red-500'}`}>
                        {calculateFloatingPnl(trade) >= 0 ? '+' : ''}${calculateFloatingPnl(trade).toFixed(2)}
                      </p>
                    </div>
                  </div>
                  {/* Action Buttons */}
                  <div className="flex gap-2 pt-3 border-t border-gray-600">
                    <button
                      onClick={() => openEditModal(trade)}
                      className="flex-1 py-2 bg-blue-500/20 hover:bg-blue-500/30 text-blue-500 rounded-lg text-sm font-medium flex items-center justify-center gap-1"
                    >
                      <Edit size={14} /> Edit
                    </button>
                    {trade.status === 'OPEN' && (
                      <button
                        onClick={() => openCloseModal(trade)}
                        className="flex-1 py-2 bg-red-500/20 hover:bg-red-500/30 text-red-500 rounded-lg text-sm font-medium flex items-center justify-center gap-1"
                      >
                        <XCircle size={14} /> Close
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {/* Desktop Table */}
            <div className="hidden lg:block overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-gray-700">
                    <th className="text-left text-gray-500 text-sm font-medium py-3 px-4">Trade ID</th>
                    <th className="text-left text-gray-500 text-sm font-medium py-3 px-4">User</th>
                    <th className="text-left text-gray-500 text-sm font-medium py-3 px-4">Symbol</th>
                    <th className="text-left text-gray-500 text-sm font-medium py-3 px-4">Side</th>
                    <th className="text-left text-gray-500 text-sm font-medium py-3 px-4">Lots</th>
                    <th className="text-left text-gray-500 text-sm font-medium py-3 px-4">Open</th>
                    <th className="text-left text-gray-500 text-sm font-medium py-3 px-4">Close</th>
                    <th className="text-left text-gray-500 text-sm font-medium py-3 px-4">P&L</th>
                    <th className="text-left text-gray-500 text-sm font-medium py-3 px-4">Status</th>
                    <th className="text-left text-gray-500 text-sm font-medium py-3 px-4">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredTrades.map((trade) => (
                    <tr key={trade._id} className="border-b border-gray-800 hover:bg-dark-700/50">
                      <td className="py-4 px-4 text-white font-mono text-sm">{trade.tradeId}</td>
                      <td className="py-4 px-4">
                        <p className="text-white">{trade.userId?.firstName || trade.userId?.email}</p>
                        <p className="text-gray-500 text-xs font-mono">{trade.userId?._id || 'N/A'}</p>
                      </td>
                      <td className="py-4 px-4 text-white font-medium">{trade.symbol}</td>
                      <td className="py-4 px-4">
                        <span className={`flex items-center gap-1 ${trade.side === 'BUY' ? 'text-green-500' : 'text-red-500'}`}>
                          {trade.side === 'BUY' ? <TrendingUp size={14} /> : <TrendingDown size={14} />}
                          {trade.side}
                        </span>
                      </td>
                      <td className="py-4 px-4 text-white">{trade.quantity}</td>
                      <td className="py-4 px-4">
                        <p className="text-gray-300">${trade.openPrice?.toFixed(5)}</p>
                        <p className="text-gray-500 text-xs whitespace-nowrap">{fmtTradeTime(trade.createdAt)}</p>
                      </td>
                      <td className="py-4 px-4">
                        {trade.closePrice ? (
                          <>
                            <p className="text-gray-300">${trade.closePrice?.toFixed(5)}</p>
                            <p className="text-gray-500 text-xs whitespace-nowrap">{fmtTradeTime(trade.closedAt)}</p>
                          </>
                        ) : (
                          <p className="text-gray-600">Still open</p>
                        )}
                      </td>
                      <td className={`py-4 px-4 font-medium ${calculateFloatingPnl(trade) >= 0 ? 'text-green-500' : 'text-red-500'}`}>
                        {calculateFloatingPnl(trade) >= 0 ? '+' : ''}${calculateFloatingPnl(trade).toFixed(2)}
                      </td>
                      <td className="py-4 px-4">
                        <div className="flex flex-col gap-1">
                          <span className={`flex items-center gap-1 px-2 py-1 rounded-full text-xs w-fit ${getStatusColor(trade.status)}`}>
                            {getStatusIcon(trade.status)}
                            {trade.status}
                          </span>
                          {trade.closedBy === 'ADMIN' && (
                            <span className="text-xs text-yellow-500">Admin Close</span>
                          )}
                        </div>
                      </td>
                      <td className="py-4 px-4">
                        <div className="flex items-center gap-1">
                          <button 
                            onClick={() => openEditModal(trade)}
                            className="p-2 hover:bg-blue-500/20 rounded-lg transition-colors text-gray-400 hover:text-blue-500" 
                            title="Edit Trade"
                          >
                            <Edit size={16} />
                          </button>
                          {trade.status === 'OPEN' && (
                            <button 
                              onClick={() => openCloseModal(trade)}
                              className="p-2 hover:bg-red-500/20 rounded-lg transition-colors text-gray-400 hover:text-red-500" 
                              title="Close Trade"
                            >
                              <XCircle size={16} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            
            {/* Pagination */}
            {totalTrades > tradesPerPage && (
              <div className="p-4 border-t border-gray-800 flex items-center justify-between">
                <p className="text-gray-400 text-sm">
                  Showing {((currentPage - 1) * tradesPerPage) + 1} - {Math.min(currentPage * tradesPerPage, totalTrades)} of {totalTrades} trades
                </p>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                    disabled={currentPage === 1}
                    className="px-3 py-1 bg-dark-700 hover:bg-dark-600 text-white rounded-lg disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    Previous
                  </button>
                  <span className="text-white px-3">
                    Page {currentPage} of {Math.ceil(totalTrades / tradesPerPage)}
                  </span>
                  <button
                    onClick={() => setCurrentPage(p => Math.min(Math.ceil(totalTrades / tradesPerPage), p + 1))}
                    disabled={currentPage >= Math.ceil(totalTrades / tradesPerPage)}
                    className="px-3 py-1 bg-dark-700 hover:bg-dark-600 text-white rounded-lg disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Create Trade Modal */}
      {showCreateModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-dark-800 rounded-2xl w-full max-w-lg max-h-[90vh] flex flex-col">
            <div className="p-6 border-b border-gray-800 flex items-center justify-between flex-shrink-0">
              <h2 className="text-xl font-bold text-white">Create Trade</h2>
              <button onClick={() => setShowCreateModal(false)} className="text-gray-400 hover:text-white">
                <X size={24} />
              </button>
            </div>
            <div className="p-6 space-y-4 overflow-y-auto flex-1">
              <div>
                <label className="block text-gray-400 text-sm mb-1">User</label>
                <select
                  value={createForm.userId}
                  onChange={(e) => {
                    setCreateForm({ ...createForm, userId: e.target.value, tradingAccountId: '' })
                    if (e.target.value) fetchTradingAccounts(e.target.value)
                  }}
                  className="w-full px-3 py-2 bg-dark-700 border border-gray-700 rounded-lg text-white"
                >
                  <option value="">Select User</option>
                  {users.map(u => (
                    <option key={u._id} value={u._id}>{u.firstName} - {u.email}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-gray-400 text-sm mb-1">Trading Account</label>
                <select
                  value={createForm.tradingAccountId}
                  onChange={(e) => setCreateForm({ ...createForm, tradingAccountId: e.target.value })}
                  className="w-full px-3 py-2 bg-dark-700 border border-gray-700 rounded-lg text-white"
                >
                  <option value="">Select Account</option>
                  {tradingAccounts.map(a => (
                    <option key={a._id} value={a._id}>{a.accountId} - ${a.balance?.toFixed(2)}</option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-gray-400 text-sm mb-1">Symbol</label>
                  <select
                    value={createForm.symbol}
                    onChange={(e) => {
                      const symbol = e.target.value
                      setCreateForm({ ...createForm, symbol })
                      fetchMarketPrice(symbol)
                    }}
                    className="w-full px-3 py-2 bg-dark-700 border border-gray-700 rounded-lg text-white"
                  >
                    <option value="XAUUSD">XAUUSD</option>
                    <option value="EURUSD">EURUSD</option>
                    <option value="GBPUSD">GBPUSD</option>
                    <option value="BTCUSD">BTCUSD</option>
                    <option value="ETHUSD">ETHUSD</option>
                  </select>
                </div>
                <div>
                  <label className="block text-gray-400 text-sm mb-1">Order Type</label>
                  <select
                    value={createForm.orderType}
                    onChange={(e) => {
                      const orderType = e.target.value
                      setCreateForm({ ...createForm, orderType })
                      if (orderType === 'MARKET') {
                        fetchMarketPrice(createForm.symbol)
                      }
                    }}
                    className="w-full px-3 py-2 bg-dark-700 border border-gray-700 rounded-lg text-white"
                  >
                    <option value="MARKET">Market Order</option>
                    <option value="LIMIT">Limit Order</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-gray-400 text-sm mb-1">Side</label>
                  <select
                    value={createForm.side}
                    onChange={(e) => {
                      const side = e.target.value
                      setCreateForm({ ...createForm, side })
                      if (createForm.orderType === 'MARKET') {
                        const price = marketPrices[createForm.symbol]
                        if (price) {
                          setCreateForm(prev => ({ 
                            ...prev, 
                            side,
                            openPrice: side === 'BUY' ? price.ask : price.bid 
                          }))
                        }
                      }
                    }}
                    className="w-full px-3 py-2 bg-dark-700 border border-gray-700 rounded-lg text-white"
                  >
                    <option value="BUY">BUY</option>
                    <option value="SELL">SELL</option>
                  </select>
                </div>
                <div>
                  <label className="block text-gray-400 text-sm mb-1">Quantity (Lots)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={createForm.quantity}
                    onChange={(e) => setCreateForm({ ...createForm, quantity: e.target.value })}
                    className="w-full px-3 py-2 bg-dark-700 border border-gray-700 rounded-lg text-white"
                  />
                </div>
              </div>
              
              {/* Market Price Display */}
              {loadingPrices ? (
                <div className="bg-dark-700 rounded-lg p-3 flex items-center justify-center">
                  <RefreshCw size={16} className="animate-spin text-gray-400 mr-2" />
                  <span className="text-gray-400 text-sm">Fetching live price...</span>
                </div>
              ) : marketPrices[createForm.symbol] ? (
                <div className="bg-dark-700 rounded-lg p-3 flex justify-between items-center">
                  <div>
                    <p className="text-gray-400 text-xs">Live Market Price</p>
                    <p className="text-white font-medium">{createForm.symbol}</p>
                  </div>
                  <div className="text-right">
                    <p className="text-red-500">Bid: {marketPrices[createForm.symbol].bid?.toFixed(5)}</p>
                    <p className="text-green-500">Ask: {marketPrices[createForm.symbol].ask?.toFixed(5)}</p>
                  </div>
                </div>
              ) : (
                <div className="bg-yellow-500/10 border border-yellow-500/30 rounded-lg p-3">
                  <p className="text-yellow-500 text-sm">Click on symbol to fetch live price</p>
                </div>
              )}

              <div>
                <label className="block text-gray-400 text-sm mb-1">
                  {createForm.orderType === 'MARKET' ? 'Execution Price (auto)' : 'Limit Price'}
                </label>
                <input
                  type="number"
                  step="0.00001"
                  value={createForm.openPrice}
                  onChange={(e) => setCreateForm({ ...createForm, openPrice: e.target.value })}
                  disabled={createForm.orderType === 'MARKET'}
                  className={`w-full px-3 py-2 bg-dark-700 border border-gray-700 rounded-lg text-white ${
                    createForm.orderType === 'MARKET' ? 'opacity-60 cursor-not-allowed' : ''
                  }`}
                />
                {createForm.orderType === 'MARKET' && (
                  <p className="text-gray-500 text-xs mt-1">Price auto-filled from market ({createForm.side === 'BUY' ? 'Ask' : 'Bid'})</p>
                )}
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-gray-400 text-sm mb-1">Stop Loss (optional)</label>
                  <input
                    type="number"
                    step="0.00001"
                    value={createForm.stopLoss}
                    onChange={(e) => setCreateForm({ ...createForm, stopLoss: e.target.value })}
                    className="w-full px-3 py-2 bg-dark-700 border border-gray-700 rounded-lg text-white"
                  />
                </div>
                <div>
                  <label className="block text-gray-400 text-sm mb-1">Take Profit (optional)</label>
                  <input
                    type="number"
                    step="0.00001"
                    value={createForm.takeProfit}
                    onChange={(e) => setCreateForm({ ...createForm, takeProfit: e.target.value })}
                    className="w-full px-3 py-2 bg-dark-700 border border-gray-700 rounded-lg text-white"
                  />
                </div>
              </div>
              <div className="flex gap-3 pt-4">
                <button
                  onClick={() => setShowCreateModal(false)}
                  className="flex-1 py-2 bg-dark-700 hover:bg-dark-600 text-white rounded-lg"
                >
                  Cancel
                </button>
                <button
                  onClick={handleCreateTrade}
                  className="flex-1 py-2 bg-primary-500 hover:bg-primary-600 text-white rounded-lg"
                >
                  Create Trade
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Full Edit Trade Modal */}
      {pendingEdit && selectedTrade && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-[60] p-4">
          <div className="bg-dark-800 rounded-xl border border-dark-500 w-full max-w-md">
            <div className="p-5 border-b border-dark-500">
              <h3 className="text-white text-lg font-semibold">Confirm trade edit</h3>
              <p className="text-gray-400 text-sm mt-1">
                {selectedTrade.tradeId} &middot; {selectedTrade.symbol} &middot; {selectedTrade.side}
              </p>
            </div>
            <div className="p-5 space-y-2">
              {pendingEdit.map((d) => (
                <div key={d.label} className="flex items-center justify-between text-sm">
                  <span className="text-gray-400">{d.label}</span>
                  <span className="text-white">
                    <span className="text-gray-500 line-through mr-2">{d.from}</span>
                    {d.to}
                  </span>
                </div>
              ))}
              <div className="bg-yellow-500/10 border border-yellow-500/30 rounded-lg p-3 mt-4">
                <p className="text-yellow-500 text-xs">
                  This rewrites the trade and the account balance that follows from it. The user is not notified.
                </p>
              </div>
            </div>
            <div className="flex gap-3 p-5 pt-0">
              <button
                onClick={() => setPendingEdit(null)}
                className="flex-1 py-2 bg-dark-700 hover:bg-dark-600 text-white rounded-lg"
              >
                Back
              </button>
              <button
                onClick={() => { setPendingEdit(null); handleEditTrade() }}
                className="flex-1 py-2 bg-blue-500 hover:bg-blue-600 text-white rounded-lg font-medium"
              >
                Yes, apply
              </button>
            </div>
          </div>
        </div>
      )}

      {showEditModal && selectedTrade && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-dark-800 rounded-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
            <div className="p-6 border-b border-gray-800 flex items-center justify-between sticky top-0 bg-dark-800">
              <h2 className="text-xl font-bold text-white">Edit Trade</h2>
              <button onClick={() => setShowEditModal(false)} className="text-gray-400 hover:text-white">
                <X size={24} />
              </button>
            </div>
            <div className="p-6 space-y-4">
              <div className="bg-dark-700 rounded-lg p-3">
                <div className="flex justify-between items-center">
                  <div>
                    <p className="text-gray-400 text-sm">Trade ID: {selectedTrade.tradeId}</p>
                    <p className="text-white font-medium">{selectedTrade.symbol} {selectedTrade.side}</p>
                  </div>
                  <span className={`px-2 py-1 rounded-full text-xs ${getStatusColor(selectedTrade.status)}`}>
                    {selectedTrade.status}
                  </span>
                </div>
                <p className="text-gray-400 text-sm mt-1">User: {selectedTrade.userId?.firstName || selectedTrade.userId?.email}</p>
                <p className="text-gray-500 text-xs font-mono">User ID: {selectedTrade.userId?._id || 'N/A'}</p>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-gray-400 text-sm mb-1">Quantity (Lots)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={editForm.quantity}
                    onChange={(e) => setEditForm({ ...editForm, quantity: e.target.value })}
                    className="w-full px-3 py-2 bg-dark-700 border border-gray-700 rounded-lg text-white"
                  />
                </div>
                <div>
                  <label className="block text-gray-400 text-sm mb-1">Open Price</label>
                  <input
                    type="number"
                    step="0.00001"
                    value={editForm.openPrice}
                    onChange={(e) => setEditForm({ ...editForm, openPrice: e.target.value })}
                    className="w-full px-3 py-2 bg-dark-700 border border-gray-700 rounded-lg text-white"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-gray-400 text-sm mb-1">Stop Loss</label>
                  <input
                    type="number"
                    step="0.00001"
                    value={editForm.stopLoss}
                    onChange={(e) => setEditForm({ ...editForm, stopLoss: e.target.value })}
                    className="w-full px-3 py-2 bg-dark-700 border border-gray-700 rounded-lg text-white"
                    placeholder="Optional"
                  />
                </div>
                <div>
                  <label className="block text-gray-400 text-sm mb-1">Take Profit</label>
                  <input
                    type="number"
                    step="0.00001"
                    value={editForm.takeProfit}
                    onChange={(e) => setEditForm({ ...editForm, takeProfit: e.target.value })}
                    className="w-full px-3 py-2 bg-dark-700 border border-gray-700 rounded-lg text-white"
                    placeholder="Optional"
                  />
                </div>
              </div>

              {/* Close Price & PnL - for closed trades or to close open trades */}
              <div className="border-t border-gray-700 pt-4 mt-4">
                <p className="text-gray-400 text-sm mb-3">Close Trade Settings (for closed trades or to set P&L)</p>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-gray-400 text-sm mb-1">Close Price</label>
                    <input
                      type="number"
                      step="0.00001"
                      value={editForm.closePrice}
                      onChange={(e) => setEditForm({ ...editForm, closePrice: e.target.value })}
                      className="w-full px-3 py-2 bg-dark-700 border border-gray-700 rounded-lg text-white"
                      placeholder="Enter close price"
                    />
                  </div>
                  <div>
                    <label className="block text-gray-400 text-sm mb-1">Realized P&L</label>
                    <input
                      type="number"
                      step="0.01"
                      value={editForm.realizedPnl}
                      onChange={(e) => setEditForm({ ...editForm, realizedPnl: e.target.value })}
                      className={`w-full px-3 py-2 bg-dark-700 border border-gray-700 rounded-lg ${
                        parseFloat(editForm.realizedPnl) >= 0 ? 'text-green-500' : 'text-red-500'
                      }`}
                    />
                  </div>
                </div>
                {/* Calculate Button - moved below for better UX */}
                <button
                  type="button"
                  onClick={() => {
                    if (!selectedTrade || !editForm.closePrice) {
                      alert('Please enter a close price first')
                      return
                    }
                    // Use actual contract size from trade (matches user's view)
                    const contractSize = selectedTrade.contractSize || getDefaultContractSize(selectedTrade.symbol)
                    const pnl = selectedTrade.side === 'BUY'
                      ? (parseFloat(editForm.closePrice) - parseFloat(editForm.openPrice)) * parseFloat(editForm.quantity) * contractSize
                      : (parseFloat(editForm.openPrice) - parseFloat(editForm.closePrice)) * parseFloat(editForm.quantity) * contractSize
                    // Subtract commission and swap
                    const finalPnl = pnl - (selectedTrade.commission || 0) - (selectedTrade.swap || 0)
                    setEditForm(prev => ({ ...prev, realizedPnl: Math.round(finalPnl * 100) / 100 }))
                  }}
                  className="w-full mt-3 px-4 py-3 bg-blue-500 hover:bg-blue-600 text-white rounded-lg text-sm font-medium cursor-pointer flex items-center justify-center gap-2"
                >
                  <RefreshCw size={16} />
                  Calculate P&L from Close Price
                </button>
              </div>

              <div className="bg-yellow-500/10 border border-yellow-500/30 rounded-lg p-3">
                <p className="text-yellow-500 text-sm">⚠️ Changes will be saved silently without notifying the user.</p>
              </div>

              <div className="flex gap-3 pt-4">
                <button
                  onClick={() => setShowEditModal(false)}
                  className="flex-1 py-2 bg-dark-700 hover:bg-dark-600 text-white rounded-lg"
                >
                  Cancel
                </button>
                <button
                  onClick={() => {
                    const diff = buildEditDiff()
                    if (!diff.length) {
                      alert('Nothing to save - no field was changed.')
                      return
                    }
                    setPendingEdit(diff)
                  }}
                  className="flex-1 py-2 bg-blue-500 hover:bg-blue-600 text-white rounded-lg"
                >
                  Save Changes
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Close Trade Modal */}
      {showCloseModal && selectedTrade && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-dark-800 rounded-2xl w-full max-w-md max-h-[90vh] overflow-y-auto">
            <div className="p-6 border-b border-gray-800 flex items-center justify-between">
              <h2 className="text-xl font-bold text-white">Close Trade</h2>
              <button onClick={() => setShowCloseModal(false)} className="text-gray-400 hover:text-white">
                <X size={24} />
              </button>
            </div>
            <div className="p-6 space-y-4">
              <div className="bg-dark-700 rounded-lg p-4">
                <p className="text-gray-400 text-sm mb-2">Trade Details</p>
                <p className="text-white font-medium">{selectedTrade.tradeId}</p>
                <p className="text-white">{selectedTrade.symbol} {selectedTrade.side} {selectedTrade.quantity} lots</p>
                <p className="text-gray-400">Open Price: ${selectedTrade.openPrice}</p>
              </div>
              <div>
                <label className="block text-gray-400 text-sm mb-2">Close Price (Current Market)</label>
                <input
                  type="number"
                  step="0.00001"
                  value={closeFormPrice}
                  onChange={(e) => setCloseFormPrice(parseFloat(e.target.value) || 0)}
                  className="w-full bg-dark-700 border border-gray-700 rounded-lg px-4 py-2 text-white"
                />
              </div>
              {closeFormPrice > 0 && (
                <div className="bg-dark-700 rounded-lg p-3">
                  <p className="text-gray-400 text-sm">Estimated P&L:</p>
                  {(() => {
                    const contractSize = selectedTrade.contractSize || getDefaultContractSize(selectedTrade.symbol)
                    const rawPnl = selectedTrade.side === 'BUY' 
                      ? (closeFormPrice - selectedTrade.openPrice) * selectedTrade.quantity * contractSize
                      : (selectedTrade.openPrice - closeFormPrice) * selectedTrade.quantity * contractSize
                    const finalPnl = rawPnl - (selectedTrade.commission || 0) - (selectedTrade.swap || 0)
                    return (
                      <p className={`text-lg font-bold ${finalPnl >= 0 ? 'text-green-500' : 'text-red-500'}`}>
                        ${finalPnl.toFixed(2)}
                      </p>
                    )
                  })()}
                </div>
              )}
              <div className="bg-yellow-500/10 border border-yellow-500/30 rounded-lg p-3">
                <p className="text-yellow-500 text-sm">This will close the trade as "Admin Close". The user will see this in their trade history.</p>
              </div>
              <div className="flex gap-3 pt-4">
                <button
                  onClick={() => { setShowCloseModal(false); setCloseFormPrice(0); }}
                  className="flex-1 py-2 bg-dark-700 hover:bg-dark-600 text-white rounded-lg"
                >
                  Cancel
                </button>
                <button
                  onClick={handleCloseTrade}
                  className="flex-1 py-2 bg-red-500 hover:bg-red-600 text-white rounded-lg"
                >
                  Close Trade
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </AdminLayout>
  )
}

export default AdminTradeManagement
