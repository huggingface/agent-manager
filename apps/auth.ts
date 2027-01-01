// Public client used by huggingface_hub/utils/_oauth_device.py and Reachy.
export const deviceClient = '26be6b09-91c5-47da-9861-d2d2bb7a7e36'
const scope = 'openid profile read-repos contribute-repos'
export const mobileCallback = 'agentmanager://oauth/callback'
export class Notice extends Error {}
export type Grant = { access: string, client?: string, refresh?: string, expires?: number }
type Params = Record<string, string>
export type Exchange = (endpoint: 'device' | 'token', form: string) => Promise<Record<string, unknown>>
export type Browser = (url: string) => Promise<void>

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)))
export async function challenge(verifier: string) {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
}

function grant(data: Record<string, unknown>, client: string, previous?: string): Grant {
  const access = data.access_token ?? data.accessToken
  if (typeof access !== 'string' || !access) throw new Notice('Sign in again or use an HF access token.')
  const expires = Number(data.expires_in)
  return { access, client, refresh: typeof data.refresh_token === 'string' ? data.refresh_token : previous,
    expires: expires > 0 ? Date.now() + expires * 1000 : undefined }
}

export const exchange: Exchange = async (endpoint, body) => {
  const res = await fetch('https://huggingface.co/oauth/' + endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
    redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15000),
  })
  if (res.status >= 500 || res.status === 429) throw Error()
  return res.json()
}

type Pending = { expires: number, interval: number, next: number, uri: string,
  code?: string, device?: string, state?: string, redirect?: string, verifier?: string, result?: string }

export class Login {
  private exchange: Exchange
  private client: string
  private pending?: Pending

  constructor(client: string, transport: Exchange) {
    this.client = client
    this.exchange = transport
  }

  private post(params: Params, endpoint: 'device' | 'token' = 'token') {
    return this.exchange(endpoint, new URLSearchParams(params).toString())
  }

  async begin(redirect?: string) {
    this.cancel()
    if (this.client && redirect) {
      const state = random()
      const verifier = random()
      const query = new URLSearchParams({ response_type: 'code', client_id: this.client, redirect_uri: redirect,
        scope, state, code_challenge_method: 'S256', code_challenge: await challenge(verifier) })
      this.pending = { uri: 'https://huggingface.co/oauth/authorize?' + query, state, verifier, redirect,
        expires: Date.now() + 300000, next: 0, interval: 1000 }
    } else {
      const data = await this.post({ client_id: deviceClient, scope }, 'device')
      const { verification_uri: uri, user_code: code, device_code: device } = data
      if (typeof uri !== 'string' || !/^https:\/\/(hf\.co|huggingface\.co)\/oauth\/device$/.test(uri) ||
          typeof code !== 'string' || typeof device !== 'string' || !(Number(data.expires_in) > 0)) {
        throw new Notice('Device login is unavailable. Try an HF access token.')
      }
      const interval = Math.max(5, Number(data.interval) || 5) * 1000
      this.pending = { device, code, uri, expires: Date.now() + Number(data.expires_in) * 1000,
        next: Date.now() + interval, interval }
    }
    return this.pending.code
  }

  callback(raw: string) {
    const p = this.pending
    if (!p?.redirect || p.result !== undefined || Date.now() >= p.expires ||
        raw.split('?')[0] !== p.redirect || raw.includes('#')) return false
    const q = new URL(raw).searchParams
    if (q.getAll('state').length !== 1 || q.get('state') !== p.state || q.getAll('code').length > 1) return false
    if (!q.has('error') && !q.get('code')) return false
    p.result = q.has('error') ? '' : q.get('code')!
    return true
  }

  cancel() { this.pending = undefined }
  get uri() { return this.pending?.uri }

  async poll(): Promise<Grant | number> {
    const p = this.pending
    if (!p || Date.now() >= p.expires) throw new Notice('The sign-in request expired. Please try again.')
    if (p.redirect && p.verifier) {
      if (p.result === undefined) return p.interval
      this.cancel()
      if (!p.result) throw new Notice('Sign-in was cancelled.')
      return grant(await this.post({ grant_type: 'authorization_code', redirect_uri: p.redirect,
        code_verifier: p.verifier, code: p.result, client_id: this.client }), this.client)
    }
    if (Date.now() < p.next) return p.next - Date.now()
    let data
    try {
      data = await this.post({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: deviceClient, device_code: p.device! })
    } catch {
      data = { error: 'slow_down' }
    }
    if (data.error === 'slow_down') p.interval += 5000
    if (data.error === 'authorization_pending' || data.error === 'slow_down') {
      p.next = Date.now() + p.interval
      return p.interval
    }
    this.cancel()
    if (data.error) throw new Notice('The code expired or access was denied. Please try again.')
    return grant(data, deviceClient)
  }

  async refresh(old: Grant) {
    if (!old.client || !old.refresh) throw new Notice('Your session expired. Sign in again.')
    return grant(await this.post({ grant_type: 'refresh_token', client_id: old.client,
      refresh_token: old.refresh }), old.client, old.refresh)
  }
}
