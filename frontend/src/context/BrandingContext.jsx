import { createContext, useContext, useState, useEffect, useCallback } from 'react'
import { useLocation } from 'react-router-dom'
import { API_URL, API_BASE_URL } from '../config/api'
import defaultLogo from '../assets/suimfxLogo.png'
import { buildWlSessionHash, originForCustomDomain } from '../utils/wlSessionHandoff'
import { isPlatformHost, normalizeHost } from '../utils/whiteLabelHost'

const BrandingContext = createContext()

const DEFAULT_TITLE = 'Forexmt24'
const DEFAULT_FAVICON = '/suimfxLogo.png'

export const useBranding = () => {
  const context = useContext(BrandingContext)
  if (!context) {
    throw new Error('useBranding must be used within a BrandingProvider')
  }
  return context
}

/** Super Admin / Admin / Subadmin portal — always Forexmt24 tab title & favicon, never white-label. */
function isAdminAppPath (pathname) {
  return pathname.startsWith('/admin') || pathname.startsWith('/subadmin')
}

/** Do not hard-redirect off platform while user is still on login/signup (avoids wrong URL before client navigate). */
function isUserAuthPath (pathname) {
  if (pathname.startsWith('/user/login') || pathname.startsWith('/user/signup') || pathname.startsWith('/user/forgot-password')) {
    return true
  }
  if (/^\/[^/]+\/(login|signup)$/.test(pathname)) return true
  if (pathname === '/employee-login' || /^\/[^/]+\/employee-login$/.test(pathname)) return true
  return false
}

/** The charge setting travels beside the brand, not inside it: a platform user
 *  has no brand and must still obey the platform's setting. */
async function fetchChargeVisibility () {
  const token = localStorage.getItem('token')
  if (!token) return null
  try {
    const res = await fetch(`${API_URL}/auth/my-branding`, {
      headers: { Authorization: `Bearer ${token}` }
    })
    const data = await res.json()
    return data?.chargeVisibility || null
  } catch {
    return null
  }
}

async function fetchMyBrandingAsUser () {
  const token = localStorage.getItem('token')
  if (!token) return null
  try {
    const res = await fetch(`${API_URL}/auth/my-branding`, {
      headers: { Authorization: `Bearer ${token}` }
    })
    const data = await res.json()
    if (!data.success || !data.branding) return null
    const b = data.branding
    if (!b.brandName && !b.logo && !b.customDomain) return null
    return {
      brandName: b.brandName || '',
      logo: b.logo ? `${API_BASE_URL}${b.logo}` : null,
      adminSlug: b.urlSlug || '',
      customDomain: b.customDomain || null,
      // Display only: which charges this broker itemises in the client's trade
      // views. Anything absent defaults to shown.
      chargeVisibility: b.chargeVisibility || {}
    }
  } catch {
    return null
  }
}

function applyFavicon (href) {
  const rels = ['icon', 'shortcut icon']
  rels.forEach((rel) => {
    let link = document.querySelector(`link[rel="${rel}"]`)
    if (!link) {
      link = document.createElement('link')
      link.rel = rel
      link.type = 'image/png'
      document.head.appendChild(link)
    }
    link.href = href
  })
}

export const BrandingProvider = ({ children }) => {
  const location = useLocation()
  const [branding, setBranding] = useState(null)
  const [brandingLoaded, setBrandingLoaded] = useState(false)
  // Kept apart from the brand on purpose: branding is null for a platform
  // user, and this setting must still reach them.
  const [chargeVisibility, setChargeVisibility] = useState({})

  const loadBranding = useCallback(async () => {
    try {
      const hostname = window.location.hostname

      if (hostname === 'localhost' || hostname === '127.0.0.1') {
        const mb = await fetchMyBrandingAsUser()
        setBranding(mb || null)
        setChargeVisibility(await fetchChargeVisibility() || {})
        return
      }

      const res = await fetch(`${API_URL}/admin-mgmt/branding?domain=${encodeURIComponent(hostname)}`)
      const data = await res.json()

      if (data.success && data.brand) {
        const brand = {
          brandName: data.brand.brandName,
          logo: data.brand.logo ? `${API_BASE_URL}${data.brand.logo}` : null,
          adminSlug: data.brand.urlSlug,
          adminId: data.brand.adminId,
          customDomain: data.brand.customDomain,
          chargeVisibility: data.brand.chargeVisibility || {}
        }
        setBranding(brand)
        setChargeVisibility(brand.chargeVisibility || {})
        // Not stored: the brand is resolved from the host on every load, and
        // a copy in storage only survives to mislead a later visit.
      } else if (isPlatformHost(hostname)) {
        const mb = await fetchMyBrandingAsUser()
        setBranding(mb || null)
        setChargeVisibility(await fetchChargeVisibility() || {})
      } else {
        setBranding(null)
      }
    } catch (error) {
      console.error('Branding detection failed:', error)
      setBranding(null)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      await loadBranding()
      if (!cancelled) setBrandingLoaded(true)
    })()
    return () => { cancelled = true }
  }, [loadBranding])

  /** Call after user login/signup so custom-domain redirect + title run with new token */
  const refreshBranding = useCallback(async () => {
    setBrandingLoaded(false)
    await loadBranding()
    setBrandingLoaded(true)
  }, [loadBranding])

  // Logged-in white-label users: leave *.suimfx.com and use their admin custom domain for all routes
  useEffect(() => {
    if (!brandingLoaded) return
    const hostname = window.location.hostname
    if (hostname === 'localhost' || hostname === '127.0.0.1') return
    if (!isPlatformHost(hostname)) return
    const token = localStorage.getItem('token')
    if (!token) return
    if (isAdminAppPath(window.location.pathname)) return
    if (isUserAuthPath(window.location.pathname)) return

    const cd = branding?.customDomain?.trim()
    if (!cd) return
    if (normalizeHost(hostname) === normalizeHost(cd)) return

    const targetOrigin = originForCustomDomain(cd)
    if (!targetOrigin) return

    const wl = buildWlSessionHash()
    const url = `${targetOrigin}${window.location.pathname}${window.location.search}${wl}`
    window.location.replace(url)
  }, [brandingLoaded, branding])

  // Title & favicon: on platform host (suimfx.com) admin paths always show Forexmt24.
  // On custom domains, admin/employee dashboards use the admin's branding.
  useEffect(() => {
    if (!brandingLoaded) return
    const onPlatform = isPlatformHost(window.location.hostname)
    if (isAdminAppPath(location.pathname) && onPlatform) {
      document.title = DEFAULT_TITLE
      applyFavicon(DEFAULT_FAVICON)
      return
    }
    const name = (branding?.brandName || '').trim()
    if (name) {
      document.title = name
    } else if (branding && (branding.logo || branding.customDomain)) {
      document.title = 'Dashboard'
    } else {
      document.title = DEFAULT_TITLE
    }
    if (branding?.logo) {
      applyFavicon(branding.logo)
    } else {
      applyFavicon(DEFAULT_FAVICON)
    }
  }, [branding, brandingLoaded, location.pathname])

  const setBrandingFromSlug = (brandData) => {
    setBranding(brandData)
  }

  const clearBranding = () => {
    setBranding(null)
    localStorage.removeItem('adminSlug')
    localStorage.removeItem('adminId')
    document.title = DEFAULT_TITLE
    applyFavicon(DEFAULT_FAVICON)
  }

  return (
    <BrandingContext.Provider value={{ branding, chargeVisibility, brandingLoaded, defaultLogo, setBrandingFromSlug, clearBranding, refreshBranding }}>
      {children}
    </BrandingContext.Provider>
  )
}

export default BrandingContext
