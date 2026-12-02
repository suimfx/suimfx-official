import { useState, useEffect } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { X, Mail, Lock, Eye, EyeOff, User, Phone, AlertCircle } from 'lucide-react'
import { API_URL, API_BASE_URL } from '../config/api'
import { useBranding } from '../context/BrandingContext'

const BrandedSignup = () => {
  const { slug } = useParams()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const referralCode = searchParams.get('ref')
  const { refreshBranding } = useBranding()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [brandInfo, setBrandInfo] = useState(null)
  const [brandLoading, setBrandLoading] = useState(true)
  const [brandError, setBrandError] = useState('')
  const [formData, setFormData] = useState({
    firstName: '',
    lastName: '',
    email: '',
    phone: '',
    password: '',
    confirmPassword: ''
  })
  // Signup email OTP (per-tenant; only shown when this broker requires it)
  const [otpStep, setOtpStep] = useState(false)
  const [otpCode, setOtpCode] = useState('')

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
      document.title = `${brandInfo.brandName} - Sign Up`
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
        // Deliberately not stored: attribution travels with the request that
        // needs it, never in storage that outlives the visit.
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

  // The actual account creation (shared by the OTP and no-OTP paths).
  const doSignup = async (otpVerified) => {
    const response = await fetch(`${API_URL}/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstName: formData.firstName,
        lastName: formData.lastName,
        email: formData.email,
        phone: formData.phone,
        password: formData.password,
        adminSlug: slug,
        adminId: brandInfo?.adminId,
        referralCode: referralCode || undefined,
        otpVerified
      })
    })
    const data = await response.json()
    if (!response.ok) {
      throw new Error(data.message || 'Signup failed')
    }
    localStorage.setItem('token', data.token)
    localStorage.setItem('user', JSON.stringify(data.user))
    await refreshBranding()
    navigate('/dashboard')
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    setLoading(true)
    setError('')

    if (formData.password !== formData.confirmPassword) {
      setError('Passwords do not match')
      setLoading(false)
      return
    }

    try {
      // Ask backend whether this broker requires signup email OTP.
      const otpRes = await fetch(`${API_URL}/auth/send-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: formData.email,
          firstName: formData.firstName,
          adminSlug: slug,
          referralCode: referralCode || undefined
        })
      })
      const otpData = await otpRes.json()
      if (!otpRes.ok) {
        throw new Error(otpData.message || 'Could not start signup')
      }
      if (otpData.otpRequired) {
        // Show the code entry step; account is created after verification.
        setOtpStep(true)
        setLoading(false)
        return
      }
      // No OTP for this broker → create the account directly.
      await doSignup(false)
    } catch (err) {
      setError(err.message)
      setLoading(false)
    }
  }

  const handleVerifyAndSignup = async (e) => {
    e.preventDefault()
    setLoading(true)
    setError('')
    try {
      const vRes = await fetch(`${API_URL}/auth/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: formData.email, otp: otpCode.trim() })
      })
      const vData = await vRes.json()
      if (!vData.success) {
        throw new Error(vData.message || 'Invalid code')
      }
      await doSignup(true)
    } catch (err) {
      setError(err.message)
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
            to="/user/signup"
            className="text-accent-green hover:underline"
          >
            Go to main signup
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
              <img src={`${API_BASE_URL}${brandInfo.logo}`} alt={brandInfo.brandName || 'Logo'} className="h-24 sm:h-28 max-w-[240px] mx-auto mb-2 object-contain" />
            )}
            {brandInfo.brandName && (
              <h2 className="text-accent-green text-lg font-bold">{brandInfo.brandName}</h2>
            )}
          </div>
        )}

        <div className="flex bg-dark-600 rounded-full p-1 w-fit mb-8">
          <button className="px-6 py-2 rounded-full text-sm font-medium bg-brand text-white">
            Sign up
          </button>
          <Link
            to={`/${slug}/login`}
            className="px-6 py-2 rounded-full text-sm font-medium text-gray-400 hover:text-white transition-colors"
          >
            Sign in
          </Link>
        </div>

        <h1 className="text-2xl font-semibold text-white mb-6">{otpStep ? 'Verify your email' : 'Create account'}</h1>

        {otpStep ? (
          <form onSubmit={handleVerifyAndSignup} className="space-y-4">
            <p className="text-gray-400 text-sm text-center">
              Enter the code we sent to<br /><span className="text-white">{formData.email}</span>
            </p>
            <input
              type="text"
              inputMode="numeric"
              autoFocus
              maxLength={6}
              placeholder="______"
              value={otpCode}
              onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, ''))}
              className="w-full bg-gray-800/60 border border-gray-700 rounded-lg px-4 py-3 text-white text-center text-2xl tracking-[0.5em] placeholder-gray-600 focus:outline-none focus:border-white"
            />
            {error && <p className="text-red-500 text-sm">{error}</p>}
            <button
              type="submit"
              disabled={loading || otpCode.length < 4}
              className="w-full bg-brand text-white font-medium py-3 rounded-lg hover:opacity-90 transition-opacity disabled:opacity-50"
            >
              {loading ? 'Verifying...' : 'Verify & Create account'}
            </button>
            <button
              type="button"
              onClick={() => { setOtpStep(false); setOtpCode(''); setError('') }}
              className="w-full text-gray-400 text-sm hover:text-white transition-colors"
            >
              ← Back
            </button>
          </form>
        ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="relative">
              <User size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-500" />
              <input
                type="text"
                name="firstName"
                placeholder="First name"
                value={formData.firstName}
                onChange={handleChange}
                required
                className="w-full bg-dark-600 border border-gray-700 rounded-lg pl-11 pr-4 py-3 text-white placeholder-gray-500 focus:outline-none focus:border-gray-600 transition-colors"
              />
            </div>
            <div className="relative">
              <input
                type="text"
                name="lastName"
                placeholder="Last name"
                value={formData.lastName}
                onChange={handleChange}
                required
                className="w-full bg-dark-600 border border-gray-700 rounded-lg px-4 py-3 text-white placeholder-gray-500 focus:outline-none focus:border-gray-600 transition-colors"
              />
            </div>
          </div>

          <div className="relative">
            <Mail size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-500" />
            <input
              type="email"
              name="email"
              placeholder="Enter your email"
              value={formData.email}
              onChange={handleChange}
              required
              className="w-full bg-dark-600 border border-gray-700 rounded-lg pl-11 pr-4 py-3 text-white placeholder-gray-500 focus:outline-none focus:border-gray-600 transition-colors"
            />
          </div>

          <div className="relative">
            <Phone size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-500" />
            <input
              type="tel"
              name="phone"
              placeholder="Phone number"
              value={formData.phone}
              onChange={handleChange}
              className="w-full bg-dark-600 border border-gray-700 rounded-lg pl-11 pr-4 py-3 text-white placeholder-gray-500 focus:outline-none focus:border-gray-600 transition-colors"
            />
          </div>

          <div className="relative">
            <Lock size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-500" />
            <input
              type={showPassword ? 'text' : 'password'}
              name="password"
              placeholder="Create password"
              value={formData.password}
              onChange={handleChange}
              required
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

          <div className="relative">
            <Lock size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-500" />
            <input
              type={showPassword ? 'text' : 'password'}
              name="confirmPassword"
              placeholder="Confirm password"
              value={formData.confirmPassword}
              onChange={handleChange}
              required
              className="w-full bg-dark-600 border border-gray-700 rounded-lg pl-11 pr-4 py-3 text-white placeholder-gray-500 focus:outline-none focus:border-gray-600 transition-colors"
            />
          </div>

          {error && (
            <p className="text-red-500 text-sm">{error}</p>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full bg-brand text-white font-medium py-3 rounded-lg hover:opacity-90 transition-opacity mt-2 disabled:opacity-50"
          >
            {loading ? 'Creating account...' : 'Sign up'}
          </button>
        </form>
        )}

        <p className="text-center text-gray-500 text-sm mt-6">
          Already have an account?{' '}
          <Link to={`/${slug}/login`} className="text-white hover:underline">Sign in</Link>
        </p>
      </div>
    </div>
  )
}

export default BrandedSignup
