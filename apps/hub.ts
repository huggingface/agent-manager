import { Login, Notice, type Exchange, type Browser, type Grant } from './auth.ts'

const hub = 'https://huggingface.co'
const template = 'lvwerra/agent-manager-template'
const idPattern = /^[\w-]+\/[\w-]+(?:\.[\w-]+)*$/
const validId = (id: string) => idPattern.test(id) && !id.includes('--') && id.split('/')[1].length <= 96
export function spaceHost(raw: string) {
  return /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.hf\.space\/?$/i.test(raw)
    ? new URL(raw).origin : null
}

export type Row = { id: string, private: boolean, stage: string, am: boolean, origin?: string }
type Metadata = { id: string, private: boolean, sdk: string, host?: string, subdomain?: string,
  cardData?: { title?: string }, runtime?: { stage?: string } }

export function docker(rows: Metadata[]): Row[] {
  return rows.filter(s => s.sdk === 'docker' && validId(s.id)).map(s => ({
    id: s.id, private: s.private === true, stage: s.runtime?.stage || 'UNKNOWN',
    am: /agent[ _-]?manager/i.test(s.id.split('/')[1] + ' ' + (s.cardData?.title ?? '')),
    origin: spaceHost(s.host || (s.subdomain ? 'https://' + s.subdomain + '.hf.space' : '')) ?? undefined,
  })).sort((a, b) => Number(b.private) - Number(a.private) || a.id.localeCompare(b.id))
}

export function parseSpace(raw: string, rows: Row[] = []) {
  const value = raw.trim()
  const id = value.replace(/^https:\/\/huggingface\.co\/spaces\//i, '').replace(/\/$/, '')
  if (validId(id)) return id
  const origin = spaceHost(value)
  const match = origin && rows.find(row => row.origin === origin)
  if (match) return match.id
  throw new Notice(origin ? 'This host is outside your list. Enter the Space as owner/name.' :
    'Enter owner/name or paste a Hugging Face Space link.')
}

export interface Platform {
  client: string
  exchange: Exchange
  browser: Browser
  redirect: (receive: (url: string) => boolean) => Promise<string>
  stop: () => void
  read: () => Promise<string>
  write: (value: string) => Promise<boolean>
  probe: (origin: string, jwt: string) => Promise<number>
  open: (id: string, origin: string, jwt: string, exp: number) => Promise<void>
  clear: () => Promise<void>
}

type User = { name: string, avatar?: string, temporary: boolean }
export type Result = { user?: User, error?: string, rows?: Row[], code?: string, delay?: number,
  status?: string, id?: string, duplicate?: boolean, prefill?: string }
export type Run = (action: string, value?: string) => Promise<Result>

class Denied extends Notice {
  status: number
  constructor(status: number) {
    super(status === 401 ? 'Sign in again or try an HF token with private Space access.' :
      status === 403 || status === 404 ? 'Check the Space name and your private repository permissions. Try another HF token.' :
      status === 409 ? 'That Space name is already taken. Choose another name.' : 'Hugging Face is unavailable. Try again shortly.')
    this.status = status
  }
}

async function request(path: string, access: string, body?: string) {
  const response = await fetch(hub + '/api/' + path, {
    headers: { Authorization: 'Bearer ' + access, ...(body && { 'Content-Type': 'application/json' }) },
    method: body ? 'POST' : 'GET', body, redirect: 'error', credentials: 'omit', cache: 'no-store',
    signal: AbortSignal.timeout(body ? 30000 : 15000),
  })
  if (!response.ok) throw new Denied(response.status)
  return body ? null : response.json()
}

export class Hub {
  private login: Login
  private platform: Platform
  private grant?: Grant
  private user?: User
  private rows: Row[] = []
  private orgs: string[] = []
  private target?: { id: string, since: number, creating: boolean, origin?: string | null }
  private refreshing?: Promise<Grant>
  private attempt = 0

  constructor(platform: Platform) {
    this.platform = platform
    this.login = new Login(platform.client, platform.exchange)
  }

  cancel() {
    this.attempt++
    this.login.cancel()
    this.platform.stop()
    this.target = undefined
  }

  private async identify(grant: Grant) {
    const attempt = this.attempt
    const profile = await request('whoami-v2', grant.access)
    if (attempt !== this.attempt) return {}
    if (typeof profile.name !== 'string' || !/^[\w-]+$/.test(profile.name)) throw new Notice('Use a personal Hugging Face account.')
    const temporary = !(await this.platform.write(JSON.stringify(grant)))
    const avatar = /^https:\/\/(cdn-avatars\.)?huggingface\.co\//.test(profile.avatarUrl) ? profile.avatarUrl : undefined
    this.orgs = (profile.orgs ?? []).map((org: {name: string}) => org.name).filter((s: string) => /^[\w-]+$/.test(s))
    this.grant = grant
    this.user = { name: profile.name, avatar, temporary }
    return { user: this.user }
  }

  private async access() {
    const old = this.grant
    if (!old) throw new Notice('Please sign in.')
    if (!old.expires || old.expires > Date.now() + (old.refresh ? 300000 : 0)) return old.access
    this.refreshing ??= this.login.refresh(old).then(async fresh => {
      if (this.grant !== old) throw Error()
      await this.platform.write(JSON.stringify(fresh))
      this.grant = fresh
      return fresh
    }).finally(() => { this.refreshing = undefined })
    return (await this.refreshing).access
  }

  private async discover(author: string) {
    const path = 'spaces?author=' + encodeURIComponent(author) + '&expand=runtime&expand=private&expand=sdk&expand=cardData&expand=subdomain'
    return docker(await request(path, await this.access()))
  }

  private async resolve(input: string) {
    const host = spaceHost(input.trim())
    if (host && !this.rows.some(s => s.origin === host)) {
      for (const author of [this.user!.name, ...this.orgs]) {
        if (author !== this.user!.name && !new URL(host).hostname.startsWith(author.toLowerCase() + '-')) continue
        const rows = await this.discover(author)
        if (rows.some(row => row.origin === host)) return parseSpace(input, rows)
      }
    }
    return parseSpace(input, this.rows)
  }

  private async watch(): Promise<Result> {
    const t = this.target
    if (!t) throw new Notice('Choose a Space.')
    const { id, creating } = t
    if (Date.now() - t.since > 1200000) throw new Notice('Still waiting. Check the Space logs on the Hub, then open it again.')
    const waiting = (status: string) => ({ id, status, delay: 5000 })
    let found = false
    try {
      const access = await this.access()
      const path = 'spaces/' + id
      const s: Metadata = await request(path, access)
      found = true
      if (s.id.toLowerCase() !== id.toLowerCase() || !s.private || s.sdk !== 'docker') {
        throw new Notice('Agent Manager requires a private Docker Space. Verify its visibility on the Hub.')
      }
      const stage = s.runtime?.stage
      if (stage === 'PAUSED' || /ERROR|STOPPED|ABUSE|DELET/.test(stage ?? '')) {
        throw new Notice('Space status is ' + stage + '. Check the logs or restart it on the Hub.')
      }
      if (stage !== 'SLEEPING' && stage !== 'RUNNING') return waiting('Building your Space…')
      const origin = spaceHost(s.host ?? '')
      if (!origin || (t.origin && origin !== t.origin)) {
        throw new Notice('The Space host changed or is invalid. Verify the name on the Hub.')
      }
      const { token, exp } = await request(path + '/jwt', access)
      if (typeof token !== 'string' || !/^[\w.-]+$/.test(token) || !(exp * 1000 > Date.now())) {
        throw new Notice('Could not obtain a Space session. Check your private repository permissions.')
      }
      if (t !== this.target) return {}
      const status = await this.platform.probe(origin, token)
      if (stage === 'SLEEPING') return waiting('Waking your Space…')
      if (!status || status === 202 || status === 429 || status >= 500) return waiting('Waiting for Agent Manager…')
      if (status !== 200) throw new Notice('Could not access Agent Manager. Check the Space and sign in with a token that can read it.')
      if (t === this.target) {
        try { await this.platform.open(s.id, origin, token, Number(exp)) }
        catch { throw new Notice('Could not start a secure Space session. Please reopen the Space.') }
      }
      return { id }
    } catch (e) {
      if (e instanceof Denied && !found && creating && [401, 404].includes(e.status)) return waiting('Waiting for your private duplicate…')
      if (e instanceof Denied && (e.status >= 500 || e.status === 429)) return waiting('Waiting for the Hub…')
      if (e instanceof Notice) throw e
      return waiting('Reconnecting…')
    }
  }

  private async dispatch(action: string, value: string): Promise<Result> {
    const platform = this.platform
    const attempt = this.attempt
    switch (action) {
      case 'cancel': this.cancel(); return {}
      case 'signout':
        this.cancel()
        await this.refreshing?.catch(() => {})
        await platform.write('')
        this.grant = this.user = undefined
        this.rows = []
        this.orgs = []
        await platform.clear()
        return {}
      case 'restore': {
        if (this.user) return { user: this.user }
        const saved = await platform.read()
        if (!saved) return {}
        this.grant = JSON.parse(saved)
        await this.access()
        return this.identify(this.grant!)
      }
      case 'tokens':
        await platform.browser(hub + '/settings/tokens/new?tokenType=read&name=Agent%20Manager')
        return {}
      case 'token':
        if (!/^hf_[a-zA-Z0-9_-]+$/.test(value.trim())) throw new Notice('Paste an HF token beginning with hf_.')
        return this.identify({ access: value.trim() })
      case 'login': {
        const redirect = platform.client ? await platform.redirect(url => this.login.callback(url)) : undefined
        const code = await this.login.begin(redirect)
        if (attempt !== this.attempt) return {}
        return { code, delay: code ? 5000 : 1000 }
      }
      case 'browser':
        if (this.login.uri) await platform.browser(this.login.uri)
        return {}
      case 'poll': {
        const result = await this.login.poll()
        if (typeof result === 'number') return { delay: result }
        platform.stop()
        if (attempt !== this.attempt) return {}
        return this.identify(result)
      }
    }
    if (!this.user) throw new Notice('Sign in with Hugging Face.')
    if (action === 'list') {
      this.rows = await this.discover(this.user.name)
      return { rows: this.rows }
    }
    if (action === 'open') {
      const id = await this.resolve(value)
      if (attempt !== this.attempt) return {}
      this.target = { id, since: Date.now(), creating: false, origin: spaceHost(value.trim()) }
    } else if (action === 'create' || action === 'duplicate') {
      const id = this.user.name + '/' + value.trim()
      if (!validId(id) || !/^[\w][\w.-]*[\w]$/.test(value.trim())) throw new Notice('Enter a valid Space name.')
      if (action === 'create') {
        try {
          await request('spaces/' + template + '/duplicate', await this.access(),
            JSON.stringify({ repository: id, visibility: 'private', hardware: 'cpu-basic' }))
        } catch (e) {
          if (e instanceof Denied && [401, 403].includes(e.status)) return { duplicate: true, id }
          throw e
        }
      } else await platform.browser(hub + '/spaces/' + template + '?duplicate=true')
      if (attempt !== this.attempt) return {}
      this.target = { id, since: Date.now(), creating: true }
    } else if (action !== 'watch') throw Error()
    return this.watch()
  }

  async run(action: string, value = ''): Promise<Result> {
    try { return await this.dispatch(action, value) }
    catch (e) {
      return { error: e instanceof Notice ? e.message : 'Could not connect. Check your connection and secure storage, then try again.' }
    }
  }
}
