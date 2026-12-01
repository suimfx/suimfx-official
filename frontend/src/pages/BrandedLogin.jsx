import { useState, useEffect } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { X, Mail, Lock, Eye, EyeOff, AlertCircle } from 'lucide-react'
import { API_URL, API_BASE_URL } from '../config/api'
import { useBranding } from '../context/BrandingContext'
import InstallAppButton from '../components/InstallAppButton'

const BrandedLogin = () => {
  const { slug } = useParams()
  const navigate = useNavigate()
  const { refreshBranding } = useBranding()
  const [activeTab, setActiveTab] = useState('signin')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [brandInfo, setBrandInfo] = useState(null)
  const [brandLoading, setBrandLoading] = useState(true)
  const [brandError, setBrandError] = useState('')
  const [formData, setFormData] = useState({
    email: '',
    password: ''
  })

  const [isMobile, setIsMobile] = useState(window.innerWidth < 768)

  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth < 768)
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  // Auto-redirect to dashboard if a valid (non-expired) JWT is already stored.
  // This is what makes the installed PWA "open straight to dashboard" for 13 days.
  useEffect(() => {
    const token = localStorage.getItem('token')
    if (!token) return
    try {
      const payload = JSON.parse(atob(token.split('.')[1]))
      if (payload?.exp && payload.exp * 1000 > Date.now()) {
        const target = window.innerWidth < 768 ? '/mobile' : '/dashboard'
        navigate(target, { replace: true })
      } else {
        localStorage.removeItem('token')
        localStorage.removeItem('user')
      }
    } catch {
      localStorage.removeItem('token')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    fetchBrandInfo()
  }, [slug])

  // Dynamic favicon & title from admin brand
  useEffect(() => {
    if (!brandInfo) return

    const originalTitle = document.title
    const linkEl = document.querySelector("link[rel~='icon']")
    const originalFavicon = linkEl ? linkEl.href : '/suimfxLogo.png'

    // Set title
    if (brandInfo.brandName) {
      document.title = `${brandInfo.brandName} - Sign In`
    }

    // Set favicon from admin logo
    if (brandInfo.logo) {
      const faviconUrl = `${API_BASE_URL}${brandInfo.logo}`
      if (linkEl) {
        linkEl.href = faviconUrl
      } else {
        const newLink = document.createElement('link')
        newLink.rel = 'icon'
        newLink.href = faviconUrl
        document.head.appendChild(newLink)
      }
    }

    return () => {
      document.title = originalTitle
      if (linkEl) linkEl.href = originalFavicon
    }
  }, [brandInfo])

  const fetchBrandInfo = async () => {
    try {
      const res = await fetch(`${API_URL}/admin-mgmt/brand/${slug}`)
      const data = await res.json()
      if (data.success) {
        setBrandInfo(data.brand)
        localStorage.setItem('adminSlug', slug)
        localStorage.setItem('adminId', data.brand.adminId)
      } else {
        setBrandError(data.message || 'Brand not found')
      }
    } catch (error) {
      setBrandError('Failed to load brand information')
    }
    setBrandLoading(false)
  }

  const handleChange = (e) => {
    setFormData({ ...formData, [e.target.name]: e.target.value })
    setError('')
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    setLoading(true)
    setError('')

    try {
      const response = await fetch(`${API_URL}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...formData,
          adminSlug: slug
        })
      })
      const data = await response.json()

      if (!response.ok) {
        throw new Error(data.message || 'Login failed')
      }

      localStorage.setItem('token', data.token)
      localStorage.setItem('user', JSON.stringify(data.user))
      await refreshBranding()

      if (isMobile) {
        navigate('/mobile')
      } else {
        navigate('/dashboard')
      }
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  if (brandLoading) {
    return (
      <div className="min-h-screen bg-dark-900 flex items-center justify-center">
        <div className="text-white">Loading...</div>
      </div>
    )
  }

  if (brandError) {
    return (
      <div className="min-h-screen bg-dark-900 flex items-center justify-center p-4">
        <div className="bg-dark-700 rounded-2xl p-8 w-full max-w-md border border-gray-800 text-center">
          <AlertCircle size={48} className="mx-auto text-red-500 mb-4" />
          <h1 className="text-xl font-semibold text-white mb-2">Invalid Link</h1>
          <p className="text-gray-400 mb-6">{brandError}</p>
          <Link
            to="/user/login"
            className="text-accent-green hover:underline"
          >
            Go to main login
          </Link>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-dark-900 flex items-center justify-center p-4 relative overflow-hidden">
      <div className="absolute bottom-0 left-0 w-96 h-96 bg-gradient-to-r from-cyan-500/20 to-transparent rounded-full blur-3xl" />
      <div className="absolute bottom-0 right-0 w-96 h-96 bg-gradient-to-l from-orange-500/20 via-purple-500/20 to-transparent rounded-full blur-3xl" />

      <div className="relative bg-dark-700 rounded-2xl p-8 w-full max-w-md border border-gray-800">
        <button className="absolute top-4 right-4 w-8 h-8 bg-dark-600 rounded-full flex items-center justify-center hover:bg-dark-500 transition-colors">
          <X size={16} className="text-gray-400" />
        </button>

        {(brandInfo?.logo || brandInfo?.brandName) && (
          <div className="text-center mb-6">
            {brandInfo.logo && (
              <img src={`${API_BASE_URL}${brandInfo.logo}`} alt={brandInfo.brandName || 'Logo'} className="h-14 mx-auto mb-2 object-contain" />
            )}
            {brandInfo.brandName && (
              <h2 className="text-accent-green text-lg font-bold">{brandInfo.brandName}</h2>
            )}
          </div>
        )}

        <div className="flex bg-dark-600 rounded-full p-1 w-fit mb-8">
          <Link
            to={`/${slug}/signup`}
            className="px-6 py-2 rounded-full text-sm font-medium text-gray-400 hover:text-white transition-colors"
          >
            Sign up
          </Link>
          <button
            onClick={() => setActiveTab('signin')}
            className={`px-6 py-2 rounded-full text-sm font-medium transition-colors ${activeTab === 'signin' ? 'bg-brand text-white' : 'text-gray-400 hover:text-white'
              }`}
          >
            Sign in
          </button>
        </div>

        <h1 className="text-2xl font-semibold text-white mb-6">Welcome back</h1>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="relative">
            <Mail size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-500" />
            <input
              type="email"
              name="email"
              placeholder="Enter your email"
              value={formData.email}
              onChange={handleChange}
              className="w-full bg-dark-600 border border-gray-700 rounded-lg pl-11 pr-4 py-3 text-white placeholder-gray-500 focus:outline-none focus:border-gray-600 transition-colors"
            />
          </div>

          <div className="relative">
            <Lock size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-500" />
            <input
              type={showPassword ? 'text' : 'password'}
              name="password"
              placeholder="Enter your password"
              value={formData.password}
              onChange={handleChange}
              className="w-full bg-dark-600 border border-gray-700 rounded-lg pl-11 pr-12 py-3 text-white placeholder-gray-500 focus:outline-none focus:border-gray-600 transition-colors"
            />
            <button
              type="button"
              onClick={() => setShowPassword(!showPassword)}
              className="absolute right-4 top-1/2 -translate-y-1/2 text-gray-500 hover:text-gray-300 transition-colors"
            >
              {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
            </button>
          </div>

          <div className="text-right">
            <Link to={`/${slug}/forgot-password`} className="text-sm text-gray-400 hover:text-white transition-colors">
              Forgot password?
            </Link>
          </div>

          {error && (
            <p className="text-red-500 text-sm">{error}</p>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full bg-white text-black font-medium py-3 rounded-lg hover:bg-gray-100 transition-colors mt-2 disabled:opacity-50"
          >
            {loading ? 'Signing in...' : 'Sign in'}
          </button>
        </form>

        <p className="text-center text-gray-500 text-sm mt-6">
          Don't have an account?{' '}
          <Link to={`/${slug}/signup`} className="text-white hover:underline">Sign up</Link>
        </p>

        {/* PWA install — only renders when browser supports it and app is not yet installed */}
        <div className="mt-4">
          <InstallAppButton
            brandName={brandInfo?.brandName}
            logoUrl={brandInfo?.logo ? `${API_BASE_URL}${brandInfo.logo}` : null}
          />
        </div>
      </div>
    </div>
  )
}

export default BrandedLogin
