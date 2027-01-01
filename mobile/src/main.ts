import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { App } from '@capacitor/app'
import { Browser } from '@capacitor/browser'
import { Keyboard } from '@capacitor/keyboard'
import { StatusBar, Style } from '@capacitor/status-bar'
import { PushNotifications } from '@capacitor/push-notifications'
import { mobileCallback } from '../../apps/auth.ts'
import { Hub } from '../../apps/hub.ts'
import { mount } from '../../apps/ui.ts'
import { fromLink } from './policy.ts'
import '../../apps/style.css'

declare const HF_OAUTH_CLIENT_ID: string
interface SpacePlugin {
  vault(options: { value?: string }): Promise<{ value?: string }>
  browser(options: { url: string }): Promise<void>
  oauth(options: { endpoint: string, form: string }): Promise<{ body: string }>
  probe(options: { origin: string, jwt: string }): Promise<{ status: number }>
  open(options: { origin: string, jwt: string }): Promise<void>
  close(): Promise<void>
  addListener(event: 'closed', cb: (result: { failed: boolean }) => void): Promise<PluginListenerHandle>
  addListener(event: 'external', cb: (result: { url: string }) => void): Promise<PluginListenerHandle>
}

const native = registerPlugin<SpacePlugin>('Space')
const device = Capacitor.isNativePlatform()
let callback: ((url: string) => boolean) | undefined
let viewing = false
let expiry: number
const hub = new Hub({
  client: HF_OAUTH_CLIENT_ID,
  async redirect(receive) { callback = receive; return mobileCallback },
  stop() { callback = undefined },
  async browser(url) {
    if (device) return native.browser({ url })
    window.open(url, '_blank', 'noopener')
  },
  async exchange(endpoint, form) {
    const { body } = await native.oauth({ endpoint, form })
    return JSON.parse(body)
  },
  async read() { return device ? (await native.vault({})).value || '' : '' },
  async write(value) {
    if (!device) return false
    await native.vault({ value })
    return true
  },
  async probe(origin, jwt) { return (await native.probe({ origin, jwt })).status },
  async open(_id, origin, jwt, exp) {
    void Keyboard.hide().catch(() => {})
    await native.open({ origin, jwt })
    viewing = true
    expiry = window.setTimeout(() => void native.close(), Math.max(0, exp * 1000 - Date.now()))
  },
  async clear() { if (viewing) await native.close() },
})

async function registerPush() {
  if ((await PushNotifications.requestPermissions()).receive === 'granted') await PushNotifications.register()
}

const push = device && import.meta.env.VITE_ENABLE_PUSH === 'true'
const ui = mount(hub.run.bind(hub), push ? registerPush : undefined)

function link(url: string) {
  if (viewing || callback?.(url)) return
  const target = fromLink(url)
  if (target) ui.link(target)
}

async function start() {
  const theme = matchMedia('(prefers-color-scheme: dark)')
  const style = () => StatusBar.setStyle({ style: theme.matches ? Style.Dark : Style.Light }).catch(() => {})
  theme.addEventListener('change', style)
  void style()
  await native.addListener('closed', ({ failed }) => {
    viewing = false
    clearTimeout(expiry)
    ui.closed(failed)
  })
  await native.addListener('external', ({ url }) => {
    if (/^https?:\/\//i.test(url)) void Browser.open({ url })
  })
  await App.addListener('backButton', () => {
    if (viewing) void native.close()
    else if (!ui.back()) void App.minimizeApp()
  })
  await App.addListener('appStateChange', ({ isActive }) => { if (isActive && !viewing) ui.resume() })
  await App.addListener('appUrlOpen', ({ url }) => link(url))
  window.addEventListener('online', ui.resume)
  if (push) {
    await PushNotifications.addListener('pushNotificationActionPerformed', ({ notification }) => {
      if (typeof notification.data?.link === 'string') link(notification.data.link)
    })
  }
  const launch = await App.getLaunchUrl()
  if (launch) link(launch.url)
}
if (device) void start()
