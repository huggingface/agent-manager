import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, safeStorage, screen, session, shell, Tray } from 'electron'
import type { IpcMainEvent, IpcMainInvokeEvent, MenuItemConstructorOptions, WebContents } from 'electron'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { autoUpdater } from 'electron-updater'
import { readSettings, save, upsert, type Settings, type Space } from './store'
import { headersFor, inside, webUrl } from './policy'

import { Hub } from '../../apps/hub.ts'
import { exchange } from '../../apps/auth.ts'
import { redirect, stop } from './loopback'

declare const HF_OAUTH_CLIENT_ID: string
let prefill = ''
const hub = new Hub({
  client: HF_OAUTH_CLIENT_ID, exchange, redirect, stop,
  browser: url => shell.openExternal(url),
  async read() {
    if (!state.encrypted) return ''
    if (!canEncrypt()) throw Error()
    return safeStorage.decryptString(Buffer.from(state.encrypted, 'base64'))
  },
  async write(value) {
    if (value && !canEncrypt()) return false
    state.encrypted = value ? safeStorage.encryptString(value).toString('base64') : undefined
    persist()
    return true
  },
  async probe(origin, jwt) {
    const response = await fetch(origin + '/api/health', {
      headers: { Authorization: 'Bearer ' + jwt }, credentials: 'omit',
      redirect: 'manual', signal: AbortSignal.timeout(12000),
    })
    await response.body?.cancel()
    return response.status
  },
  async open(id, origin, jwt, exp) {
    connect(upsert(state, origin, id), jwt, exp)
  },
  async clear() {
    workspace?.destroy()
    const spaces = state.spaces
    state.spaces = []
    delete state.active
    persist()
    menus()
    await Promise.all(spaces.map(s => session.fromPartition('persist:am-space-' + s.id).clearData()))
  },
})

const asset = (file: string) => path.join(__dirname, '../assets', file)
const icon = asset('icon.png')
const config = path.join(app.getPath('userData'), 'spaces.json')
const mac = process.platform === 'darwin'
const secure = { sandbox: true, contextIsolation: true, nodeIntegration: false }
let state: Settings
let tray: Tray
let workspace: BrowserWindow | undefined
let launcher: BrowserWindow | undefined
let finder: BrowserWindow | undefined
let quitting = false
const persist = () => save(config, state)
const active = () => state.spaces.find(s => s.id === state.active)

function canEncrypt() {
  return safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
}

function local(file: string, width: number, height: number, parent?: BrowserWindow) {
  const win = new BrowserWindow({
    width, height, parent, icon, autoHideMenuBar: true, resizable: !parent,
    webPreferences: { ...secure, preload: path.join(__dirname, 'launcher.js') },
  })
  win.webContents.on('will-navigate', e => e.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  void win.loadFile(asset(file))
  return win
}

function switcher() {
  if (!launcher) {
    launcher = local('index.html', 580, 680)
    launcher.on('closed', () => { launcher = undefined; hub.cancel() })
  }
  launcher.show()
  launcher.focus()
}

function show() {
  if (!workspace) return switcher()
  if (workspace.isMinimized()) workspace.restore()
  workspace.show()
  workspace.focus()
}

function rememberBounds() {
  if (!workspace || workspace.isDestroyed()) return
  state.bounds = { ...workspace.getNormalBounds(), maximized: workspace.isMaximized() }
  persist()
}

function badge(count = 0) {
  if (process.platform === 'win32') {
    workspace?.setOverlayIcon(count ? nativeImage.createFromPath(icon) : null, count + ' need attention')
  } else app.setBadgeCount(count)
}

function openExternal(value: string) {
  const url = webUrl(value)
  if (url) void shell.openExternal(url.href).catch(() => {})
}

function navigation(contents: WebContents, origin: string, popup = false) {
  function guard(event: Electron.Event, url: string) {
    if (!inside(url, origin, popup)) {
      event.preventDefault()
      openExternal(url)
    }
  }
  contents.on('will-navigate', guard)
  contents.on('will-redirect', (e, url, _inPlace, main) => { if (main) guard(e, url) })
  contents.setWindowOpenHandler(({ url }) => {
    if (inside(url, origin) || url === 'about:blank') {
      return { action: 'allow', overrideBrowserWindowOptions: {
        width: 750, height: 780, parent: workspace, autoHideMenuBar: true,
        webPreferences: { ...secure, session: contents.session, preload: undefined },
      } }
    }
    openExternal(url)
    return { action: 'deny' }
  })
  contents.on('did-create-window', win => navigation(win.webContents, origin, true))
}

function connect(space: Space, token: string, exp: number) {
  rememberBounds()
  workspace?.destroy()
  state.active = space.id
  persist()

  const partition = session.fromPartition('persist:am-space-' + space.id)
  partition.setPermissionRequestHandler((_wc, _permission, respond) => respond(false))
  partition.setPermissionCheckHandler(() => false)
  const b = state.bounds
  const visible = b && screen.getAllDisplays().some(({ workArea: a }) =>
    b.x + 80 > a.x && b.x < a.x + a.width - 80 && b.y >= a.y && b.y < a.y + a.height - 40)
  const win = new BrowserWindow({
    ...(visible ? b : { width: 1280, height: 880 }), icon, minWidth: 640, minHeight: 460,
    webPreferences: { ...secure, session: partition, preload: path.join(__dirname, 'badge.js') },
  })
  workspace = win
  if (b?.maximized) win.maximize()
  const wc = win.webContents
  navigation(wc, space.origin)
  const expired = () => {
    if (win !== workspace) return
    rememberBounds()
    switcher()
    win.destroy()
    void dialog.showMessageBox(launcher!, { message: 'Space access expired or unavailable',
      detail: 'Open the Space again to renew access. Check your Hugging Face permissions if this continues.' })
  }
  const expiry = setTimeout(expired, Math.max(0, exp * 1000 - Date.now()))
  wc.on('did-navigate', (_event, url, status) => {
    if (webUrl(url)?.origin === space.origin && [401, 403, 404].includes(status)) expired()
  })
  partition.webRequest.onBeforeSendHeaders((request, done) => {
    const trusted = workspace === win && request.webContentsId === wc.id &&
      (request.resourceType === 'mainFrame' ||
       (request.initiatorOrigin === space.origin && webUrl(wc.getURL())?.origin === space.origin))
    done({ requestHeaders: headersFor(request.url, request.requestHeaders, space.origin, token, trusted) })
  })
  win.on('close', e => {
    rememberBounds()
    if (!quitting && mac) { e.preventDefault(); win.hide() }
  })
  win.on('closed', () => {
    partition.webRequest.onBeforeSendHeaders(null)
    clearTimeout(expiry)
    token = ''
    workspace = undefined
    badge()
  })
  wc.on('did-start-navigation', (_e, _url, _inPage, main) => { if (main) badge() })
  wc.on('did-fail-load', (_e, code, _desc, _url, main) => {
    if (main && code !== -3 && workspace === win) {
      void dialog.showMessageBox(win, {
        message: 'Space unavailable', detail: 'Check your connection or allow the Space time to wake.',
        buttons: ['Retry', 'Switch Space'],
      }).then(({ response }) => {
        if (workspace === win) response === 0 ? wc.reload() : switcher()
      })
    }
  })
  launcher?.close()
  menus()
  void win.loadURL(space.origin).catch(() => {})
}

function find() {
  if (!workspace) return
  if (!finder) {
    finder = local('find.html', 400, 120, workspace)
    finder.on('closed', () => {
      finder = undefined
      workspace?.webContents.stopFindInPage('clearSelection')
    })
  }
  finder.focus()
}

function toggle() {
  const win = launcher ?? workspace
  if (win?.isVisible() && !win.isMinimized()) win.hide()
  else if (launcher) switcher()
  else show()
}

function menus() {
  const spaces: MenuItemConstructorOptions[] = [
    { label: 'Switch Space…', accelerator: 'CmdOrCtrl+Shift+S', click: switcher },
    { type: 'separator' },
    ...state.spaces.map(s => ({ label: s.label.replaceAll('&', '&&'), click: () => {
      prefill = s.label
      if (launcher) launcher.reload()
      switcher()
    } })),
  ]
  const controls: MenuItemConstructorOptions[] = [
    { label: 'Show / hide', click: toggle }, ...spaces,
    { type: 'separator' }, { label: 'Reload Space', click: () => workspace?.reload() }, { role: 'quit' },
  ]
  tray.setContextMenu(Menu.buildFromTemplate(controls))
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Agent Manager', submenu: [
      { role: 'about' },
      { label: 'Check for updates on startup', type: 'checkbox', checked: state.updates !== false,
        enabled: signedRelease(), click: item => { state.updates = item.checked; persist() } },
      { role: 'quit' },
    ] },
    { label: 'Spaces', submenu: spaces },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      { role: 'reload' }, { label: 'Find…', accelerator: 'CmdOrCtrl+F', click: find },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' },
    ] },
    { label: 'Window', submenu: [
      { role: 'minimize' }, { role: 'zoom' }, { role: 'close', accelerator: 'CmdOrCtrl+W' },
      ...(mac ? [{ role: 'front' as const }] : []),
    ] },
  ]))
}

function signedRelease() {
  return mac && app.isPackaged && require('../package.json').signedRelease === true
}

function trusted(event: IpcMainInvokeEvent | IpcMainEvent, win: BrowserWindow | undefined, file: string) {
  return win && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame &&
    event.senderFrame.url === pathToFileURL(asset(file)).href
}

function registerIPC() {
  ipcMain.on('attention', (e, count) => {
    if (workspace && e.sender === workspace.webContents && e.senderFrame === e.sender.mainFrame &&
        webUrl(e.senderFrame.url)?.origin === active()?.origin && Number.isSafeInteger(count) && count >= 0) {
      badge(Math.min(count, 999))
    }
  })
  ipcMain.on('find', (e, query) => {
    if (trusted(e, finder, 'find.html') && typeof query === 'string' && query) workspace?.webContents.findInPage(query)
  })
  const check = (e: IpcMainInvokeEvent) => {
    if (!trusted(e, launcher, 'index.html')) throw Error('Invalid sender')
  }
  ipcMain.handle('launcher', async (e, action, value) => {
    check(e)
    if (typeof action !== 'string' || (value !== undefined && typeof value !== 'string')) throw Error()
    const result = await hub.run(action, value)
    if (action === 'restore' && prefill) {
      result.prefill = prefill
      prefill = ''
    }
    return result
  })
}

app.on('before-quit', () => { quitting = true; rememberBounds() })
app.on('window-all-closed', () => setImmediate(() => { if (!mac && !workspace && !launcher) app.quit() }))
app.whenReady().then(() => {
  state = readSettings(config)
  registerIPC()
  if (mac) app.dock?.setIcon(icon)
  const trayIcon = mac ? nativeImage.createFromPath(asset('trayTemplate.png')) :
    nativeImage.createFromPath(icon).resize({ width: 18, height: 18 })
  if (mac) trayIcon.setTemplateImage(true)
  tray = new Tray(trayIcon)
  tray.setToolTip('Agent Manager')
  if (!mac) tray.on('click', toggle)
  menus()
  switcher()
  app.on('activate', show)
  if (signedRelease() && state.updates !== false) {
    autoUpdater.logger = null
    autoUpdater.on('error', () => {})
    void autoUpdater.checkForUpdatesAndNotify().catch(() => {})
  }
})
