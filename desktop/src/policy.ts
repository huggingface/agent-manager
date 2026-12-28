const spacePattern = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.hf\.space\/?$/i

export function spaceOrigin(raw: string): string {
  const value = raw.trim()
  if (!spacePattern.test(value)) throw Error('Enter an HTTPS Space origin without a path.')
  return new URL(value).origin
}

export function webUrl(value: string) {
  try {
    const url = new URL(value)
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url
  } catch {}
  return undefined
}

export function inside(value: string, origin: string, popup = false) {
  const url = webUrl(value)
  if (!url) return false
  if (url.origin === origin) return true
  if (url.origin === 'https://huggingface.co') {
    return /^\/(login|join|oauth|authorize|settings\/oauth|spaces)(\/|$)/.test(url.pathname) || popup
  }
  // A board sign-in popup can return to its own Space.
  return popup && spacePattern.test(url.origin)
}

type Headers = Record<string, string>

// Run on every hop, including redirects. Only the active top-level workspace
// gets credentials. Keep existing application-level Authorization headers.
export function headersFor(url: string, headers: Headers, origin: string, token: string, trusted: boolean) {
  const next = { ...headers }
  const auth = 'Bearer ' + token
  for (const key of Object.keys(next)) {
    if (key.toLowerCase() === 'authorization' && next[key] === auth) delete next[key]
  }
  if (trusted && token && !Object.keys(next).some(k => k.toLowerCase() === 'authorization')) {
    try {
      const target = new URL(url)
      if (target.protocol === 'wss:') target.protocol = 'https:'
      if (target.protocol === 'https:' && target.origin === origin && !target.username && !target.password) {
        next.Authorization = auth
      }
    } catch {}
  }
  return next
}

export function sumTabBarBadges(texts: Iterable<string | null | undefined>): number {
  let total = 0
  for (const raw of texts) {
    const match = /^\s*(\d+)\+?\s*$/.exec(raw ?? '')
    if (!match) continue
    const value = Number(match[1])
    if (Number.isSafeInteger(value) && value > 0) total += value
  }
  return total
}
