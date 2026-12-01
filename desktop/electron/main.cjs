'use strict'
const { app, BrowserWindow, shell, session } = require('electron')

const WALLET_URL = 'https://pdaowallet.com/'
const APP_ORIGINS = new Set(['https://pdaowallet.com', 'https://www.pdaowallet.com', 'https://auth.pdaowallet.com'])
function safeUrl(raw) {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' ? url : null
  } catch { return null }
}
function openSafeExternal(raw) {
  const url = safeUrl(raw)
  if (url) void shell.openExternal(url.href)
}
function makeWindow() {
  const win = new BrowserWindow({
    width: 1200, height: 900, minWidth: 920, minHeight: 640,
    title: 'PDAO Wallet — Linux Beta', show: false,
    backgroundColor: '#130e11',
    webPreferences: {
      partition: 'persist:pdao-wallet-linux',
      sandbox: true, contextIsolation: true,
      nodeIntegration: false, webSecurity: true,
      allowRunningInsecureContent: false
    }
  })
  win.once('ready-to-show', () => win.show())
  win.webContents.setWindowOpenHandler(({ url }) => {
    openSafeExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, raw) => {
    const url = safeUrl(raw)
    if (url && APP_ORIGINS.has(url.origin)) return
    event.preventDefault()
    openSafeExternal(raw)
  })
  void win.loadURL(WALLET_URL)
}
app.whenReady().then(() => {
  const walletSession = session.fromPartition('persist:pdao-wallet-linux')
  walletSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  walletSession.setPermissionCheckHandler(() => false)
  makeWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) makeWindow()
  })
})
app.on('window-all-closed', () => app.quit())
