'use strict'
const { app, BrowserWindow, Menu, dialog, shell, session } = require('electron')
const { safeUrl, isAllowedNavigation } = require('./navigation-policy.cjs')
const { configureLinuxUpdater } = require('./linux-updater.cjs')

const WALLET_URL = 'https://pdaowallet.com/'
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
    if (isAllowedNavigation(raw)) return
    event.preventDefault()
    openSafeExternal(raw)
  })
  void win.loadURL(WALLET_URL)
}
app.whenReady().then(() => {
  const walletSession = session.fromPartition('persist:pdao-wallet-linux')
  walletSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  walletSession.setPermissionCheckHandler(() => false)
  if (process.platform === 'linux') {
    try {
      configureLinuxUpdater({ app, BrowserWindow, dialog, Menu, shell })
    } catch {
      dialog.showErrorBox('PDAO Wallet updates unavailable', 'The signed update service is not configured. Your installed wallet can still be used safely.')
    }
  }
  makeWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) makeWindow()
  })
})
app.on('window-all-closed', () => app.quit())
