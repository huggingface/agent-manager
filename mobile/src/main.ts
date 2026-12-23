import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { App } from '@capacitor/app'
import { Browser } from '@capacitor/browser'
import { Keyboard } from '@capacitor/keyboard'
import { Preferences } from '@capacitor/preferences'
import { StatusBar, Style } from '@capacitor/status-bar'
import { PushNotifications } from '@capacitor/push-notifications'
import { fromLink, hubFor, retryDelay, route, spaceOrigin, type Space } from './policy.ts'
import './style.css'

interface SpacePlugin {
  probe(options: { origin: string }): Promise<{ status: number, authenticated: boolean }>
  token(options: { origin: string, clear?: boolean }): Promise<void>
  open(options: { origin: string, url: string }): Promise<void>
  close(): Promise<void>
  addListener(event: 'closed', cb: (result: { failed: boolean }) => void): Promise<PluginListenerHandle>
  addListener(event: 'external', cb: (result: { url: string }) => void): Promise<PluginListenerHandle>
}
const native = registerPlugin<SpacePlugin>('Space')
const el = (id: string) => document.getElementById(id)!
const originInput = el('origin') as HTMLInputElement
const key = 'spaces'
let spaces: Space[] = []
let current: Space | undefined
let mode: 'auto' | 'hub' | 'direct' = 'auto'
let viewing = false
let generation = 0
let timer: number | undefined

function reset() {
  ++generation
  clearTimeout(timer)
  current = undefined
  viewing = false
  el('waiting').hidden = true
  el('setup').hidden = false
  el('error').textContent = ''
}

function waiting(attempt: number, waking: boolean) {
  el('status').textContent = waking ? 'Waking Space…' : 'Can’t reach Space'
  const delay = retryDelay(attempt)
  el('detail').textContent = 'Retrying ' + current!.label + ' in ' + delay / 1000 + ' seconds.'
  timer = window.setTimeout(() => connect(current!, mode, attempt + 1), delay)
}

async function connect(space: Space, choice: typeof mode = 'auto', attempt = 0) {
  clearTimeout(timer)
  const id = ++generation
  current = space
  mode = choice
  el('setup').hidden = true
  el('waiting').hidden = false
  el('status').textContent = 'Connecting…'
  el('detail').textContent = space.origin
  el('error').textContent = ''
  try {
    const { status, authenticated } = await native.probe({ origin: space.origin })
    if (id !== generation) return
    const result = route(status)
    if (result === 'offline' || result === 'waking') return waiting(attempt, result === 'waking')
    const hub = mode === 'hub' || (mode === 'auto' && (result === 'login' || authenticated))
    viewing = true
    const target = hub ? hubFor(space.origin) : space.origin
    const url = mode === 'hub' && target.includes('/spaces/')
      ? 'https://huggingface.co/login?next=' + encodeURIComponent(new URL(target).pathname)
      : target
    await native.open({ origin: space.origin, url })
  } catch {
    if (id !== generation) return
    viewing = false
    waiting(attempt, false)
  }
}

function button(text: string, run: () => Promise<void>) {
  const b = document.createElement('button')
  b.textContent = text
  b.onclick = () => run().catch(() => { el('error').textContent = 'Could not complete that action. Check device storage.' })
  return b
}

async function save(next: Space[]) {
  await Preferences.set({ key, value: JSON.stringify(next) })
  spaces = next
  render()
}

function render() {
  el('spaces').replaceChildren(...spaces.map(space => {
    const row = document.createElement('article')
    const open = button(space.label, () => connect(space))
    const host = document.createElement('small')
    host.textContent = new URL(space.origin).hostname
    open.append(host)
    const origin = space.origin
    row.append(open, button('Sign in', () => connect(space, 'hub')),
      button('Direct', () => connect(space, 'direct')),
      button('Wake token', () => native.token({ origin })),
      button('Forget', async () => {
        if (!confirm('Remove this Space and its wake token? Your Hugging Face web login stays signed in.')) return
        await native.token({ origin, clear: true })
        await save(spaces.filter(s => s !== space))
      }))
    return row
  }))
}

function link(raw: string) {
  const origin = fromLink(raw)
  if (!origin || viewing) return
  reset()
  // Require a tap even for saved Spaces. The scheme is callable by other apps.
  originInput.value = origin
  const saved = spaces.find(s => s.origin === origin)
  const label = el('label') as HTMLInputElement
  label.value = saved?.label ?? ''
  originInput.scrollIntoView({ block: 'center' })
}

function resume() {
  if (current && !viewing) void connect(current, mode)
}

async function start() {
  if (Capacitor.isNativePlatform()) {
    const theme = matchMedia('(prefers-color-scheme: dark)')
    const style = () => StatusBar.setStyle({ style: theme.matches ? Style.Dark : Style.Light }).catch(() => {})
    theme.addEventListener('change', style)
    void style()
    await native.addListener('closed', ({ failed }) => {
      viewing = false
      if (failed && current) waiting(0, false)
      else reset()
    })
    await native.addListener('external', ({ url }) => {
      if (/^https?:\/\//i.test(url)) void Browser.open({ url })
    })
    await App.addListener('backButton', () => {
      if (viewing) void native.close()
      else if (current) reset()
      else void App.minimizeApp()
    })
    await App.addListener('appStateChange', ({ isActive }) => { if (isActive) resume() })
    await App.addListener('appUrlOpen', ({ url }) => void link(url))
    window.addEventListener('online', resume)
    if (import.meta.env.VITE_ENABLE_PUSH === 'true') {
      el('push').hidden = false
      await PushNotifications.addListener('pushNotificationActionPerformed', ({ notification }) => {
        if (typeof notification.data?.link === 'string') void link(notification.data.link)
      })
      el('push').onclick = async () => {
        if ((await PushNotifications.requestPermissions()).receive === 'granted') await PushNotifications.register()
      }
    }
  }
  const { value } = await Preferences.get({ key })
  spaces = JSON.parse(value ?? '[]').filter((s: Space) => s && typeof s.origin === 'string' &&
    spaceOrigin(s.origin) === s.origin && typeof s.label === 'string')
  render()
  if (Capacitor.isNativePlatform()) {
    const launch = await App.getLaunchUrl()
    if (launch) link(launch.url)
  }
}

document.querySelector('form')!.onsubmit = async event => {
  event.preventDefault()
  const origin = spaceOrigin(originInput.value)
  if (!origin) {
    el('error').textContent = 'Enter an HTTPS hf.space URL without a path, query or credentials.'
    return
  }
  void Keyboard.hide().catch(() => {})
  const label = (el('label') as HTMLInputElement).value.trim() || new URL(origin).hostname
  const space = { origin, label }
  try {
    await save([space, ...spaces.filter(s => s.origin !== origin)])
    document.querySelector('form')!.reset()
    await connect(space)
  } catch { el('error').textContent = 'Could not save this Space.' }
}
el('retry').onclick = resume
el('switch').onclick = reset
el('help').onclick = () => void Browser.open({ url: 'https://huggingface.co/docs/hub/spaces-overview' })
void start().catch(() => { el('error').textContent = 'Could not load your saved Spaces.' })
