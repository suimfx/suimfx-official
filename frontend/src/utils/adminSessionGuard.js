/**
 * Send an admin back to the login page when their session has expired.
 *
 * getAdminHeaders() only redirects when the token is MISSING. An EXPIRED one is
 * still a string, so it sails through and every call comes back 401 — leaving
 * the admin on a dashboard that looks alive but reads zero everywhere, with a
 * Book Management banner reporting no hedging venue because its own status
 * check was rejected. Nothing told them they were logged out.
 *
 * Twenty screens build their own headers rather than going through adminFetch,
 * so this watches fetch itself instead of being threaded through each of them.
 */

// /admin/login is the portal both brokers and employees use; /admin is the
// super-admin one and links across to it. Sending everyone to the shared door
// is right for the many and one click from right for the few.
const LOGIN_PATH = '/admin/login'

// Only act on an admin screen, and never on either login page, or a rejected
// sign-in attempt would bounce in a loop.
const LOGIN_PATHS = ['/admin', '/admin/login']
const onAdminScreen = () =>
  window.location.pathname.startsWith('/admin') && !LOGIN_PATHS.includes(window.location.pathname)

let redirecting = false

export function installAdminSessionGuard () {
  if (typeof window === 'undefined' || !window.fetch) return
  const originalFetch = window.fetch.bind(window)

  window.fetch = async (...args) => {
    const response = await originalFetch(...args)

    // A 401 only means "session over" when we actually had a session to lose.
    if (
      response.status === 401 &&
      !redirecting &&
      onAdminScreen() &&
      localStorage.getItem('adminToken')
    ) {
      redirecting = true
      try {
        localStorage.removeItem('adminToken')
        localStorage.removeItem('adminUser')
      } catch (_) { /* private mode — the redirect still gets them out */ }
      window.location.href = `${LOGIN_PATH}?expired=1`
    }

    return response
  }
}
