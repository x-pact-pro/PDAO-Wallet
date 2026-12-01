'use strict'
const { app, BrowserWindow, shell, session } = require('electron')
const path = require('node:path')
const fs = require('node:fs')

const ALLOWED_ORIGINS = new Set([
  'https://pdaowallet.com',
  'https://www.pdaowallet.com',
  'https://auth.pdaowallet.com',
  'https://main.d1yr54h1b2l04l.amplifyapp.com',
  'https://main.d2iwf2bo6lci0r.amplifyapp.com'
])
function isAllowedExternal(url) {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && ALLOWED_ORIGINS.has(parsed.origin)
  } catch { return false }
}
function createWindow() {
  const win = new BrowserWindow({
    width: 1200, height: 900, minWidth: 900, minHeight: 620,
    title: 'PDAO Wallet — Linux Beta',
    show: false,
    webPreferences: {
      partition: 'persist:pdao-wallet-linux',
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false
    }
  })
  win.once('ready-to-show', () => win.show())
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternal(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) {
      event.preventDefault()
      if (isAllowedExternal(url)) shell.openExternal(url)
    }
  })
  win.webContents.session.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(false)
  })
  win.webContents.session.setPermissionCheckHandler((_wc, permission) => false)
  win.loadFile(path.join(__dirname, '..', 'dist-linux', 'index.html'))
}
app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  createWindow()
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow() })
})
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
