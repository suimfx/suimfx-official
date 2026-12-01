import { useState } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import { Mail, Lock, Eye, EyeOff, Shield, UserCog, ArrowRight } from 'lucide-react'
import { API_URL } from '../config/api'
import suimfxLogo from '../assets/suimfxLogo.png'
import { useBranding } from '../context/BrandingContext'

const EmployeeLogin = () => {
  const navigate = useNavigate()
  // Resolved from the host, so a broker's own domain shows the broker's mark
  // here instead of the platform's. On the platform's own hosts there is no
  // tenant and this stays null, which is the fallback below.
  const { branding } = useBranding()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [formData, setFormData] = useState({
    email: '',
    password: ''
  })

  const handleChange = (e) => {
    setFormData({ ...formData, [e.target.name]: e.target.value })
    setError('')
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    setLoading(true)
    setError('')
    
    try {
      let res = await fetch(`${API_URL}/admin-mgmt/admin-login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(formData)
      })
      let data = await res.json()

      // Staff accounts live in Employee collection; older APIs only expose /employee/login
      if (!data.success && res.status === 401) {
        res = await fetch(`${API_URL}/employee/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(formData)
        })
        data = await res.json()
        if (data.success && data.employee) {
          const b = data.employerBranding || {}
          const adminLike = {
            _id: data.employee._id,
            email: data.employee.email,
            firstName: data.employee.firstName,
            lastName: data.employee.lastName,
            role: data.employee.role,
            sessionKind: data.sessionKind || 'employee',
            employerRole: data.employerRole,
            employerId: data.employerId,
            permissions: data.employee.permissions,
            urlSlug: b.urlSlug,
            brandName: b.brandName,
            logo: b.logo,
            customDomain: b.customDomain
          }
          localStorage.setItem('adminToken', data.token)
          localStorage.setItem('adminUser', JSON.stringify(adminLike))
          navigate('/admin/dashboard')
          setLoading(false)
          return
        }
      }

      if (data.success) {
        localStorage.setItem('adminToken', data.token)
        localStorage.setItem('adminUser', JSON.stringify(data.admin))
        navigate('/admin/dashboard')
      } else {
        setError(data.message || 'Invalid credentials')
      }
    } catch (err) {
      setError('Connection error. Please try again.')
    }
    setLoading(false)
  }

  return (
    <div className="min-h-screen bg-surface flex items-center justify-center px-4 py-8 sm:p-4 relative overflow-hidden">
      {/* Background Effects */}
      <div className="absolute inset-0">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,_var(--ui-glow-1)_0%,_transparent_50%)]" />
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_bottom_right,_var(--ui-glow-2)_0%,_transparent_50%)]" />
        <div className="absolute top-1/4 left-1/4 w-72 h-72 bg-brand-soft/10 rounded-full blur-[100px]" />
        <div className="absolute bottom-1/4 right-1/4 w-96 h-96 bg-brand-2/10 rounded-full blur-[120px]" />
      </div>
      
      {/* Employee Login Card */}
      <div className="relative w-full max-w-md">
        <div className="bg-surface-2/80 backdrop-blur-xl rounded-2xl border border-hair-soft p-5 sm:p-8 shadow-2xl">
          {/* Logo */}
          <div className="flex justify-center mb-6">
            <Link to="/">
              <img
                src={branding?.logo || suimfxLogo}
                alt={branding?.brandName || 'Forexmt24'}
                className="h-20 sm:h-24 w-auto object-contain"
              />
            </Link>
          </div>

          {/* Admin Badge */}
          <div className="flex justify-center mb-6">
            <span className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full text-sm font-medium bg-brand-soft/10 text-brand-soft border border-brand-soft/20">
              <UserCog size={14} />
              Admin Portal
            </span>
          </div>

          {/* Header */}
          <div className="text-center mb-6">
            <h1 className="text-xl sm:text-2xl font-bold text-ink mb-2">Admin Login</h1>
            <p className="text-ink-2">Access based on assigned permissions</p>
          </div>

          
          {/* Form */}
          <form onSubmit={handleSubmit} className="space-y-5">
            {/* Email */}
            <div>
              <label className="block text-sm font-medium text-ink-1 mb-2">Email Address</label>
              <div className="relative">
                <Mail size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-ink-3" />
                <input
                  type="email"
                  name="email"
                  placeholder="Enter your email"
                  value={formData.email}
                  onChange={handleChange}
                  className="w-full bg-surface-3/50 border border-hair rounded-xl pl-11 pr-4 py-3 sm:py-3.5 text-sm sm:text-base text-ink placeholder-ink-3 focus:outline-none focus:border-brand-soft focus:ring-1 focus:ring-brand-soft transition-all"
                />
              </div>
            </div>

            {/* Password */}
            <div>
              <label className="block text-sm font-medium text-ink-1 mb-2">Password</label>
              <div className="relative">
                <Lock size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-ink-3" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  name="password"
                  placeholder="Enter your password"
                  value={formData.password}
                  onChange={handleChange}
                  className="w-full bg-surface-3/50 border border-hair rounded-xl pl-11 pr-12 py-3 sm:py-3.5 text-sm sm:text-base text-ink placeholder-ink-3 focus:outline-none focus:border-brand-soft focus:ring-1 focus:ring-brand-soft transition-all"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-4 top-1/2 -translate-y-1/2 text-ink-3 hover:text-ink-1 transition-colors"
                >
                  {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </div>
            </div>

            {/* Error */}
            {/* Set by the session guard, so an admin who was bounced out knows
                why they are here instead of assuming the panel broke. */}
            {!error && new URLSearchParams(window.location.search).get('expired') && (
              <div className="bg-brand-soft/10 border border-brand-soft/20 rounded-lg p-3">
                <p className="text-brand-soft text-sm">Your session expired. Please sign in again.</p>
              </div>
            )}

            {error && (
              <div className="bg-danger/10 border border-danger/20 rounded-lg p-3">
                <p className="text-danger text-sm">{error}</p>
              </div>
            )}

            {/* Submit */}
            <button
              type="submit"
              disabled={loading}
              className="w-full bg-gradient-to-r from-brand to-brand-2 text-white font-semibold py-3 sm:py-3.5 rounded-xl hover:from-brand-2 hover:to-brand transition-all shadow-lg shadow-brand-soft/25 disabled:opacity-50 flex items-center justify-center gap-2 text-sm sm:text-base"
            >
              {loading ? 'Signing in...' : <>Sign In <ArrowRight size={18} /></>}
            </button>
          </form>
        </div>
      </div>
    </div>
  )
}

export default EmployeeLogin
