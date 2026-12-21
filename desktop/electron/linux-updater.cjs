'use strict'

const { verifyUpdateArtifact } = require('./linux-update-signature.cjs')

const RELEASES_URL = 'https://github.com/x-pact-pro/PDAO-Wallet/releases'
const UPDATE_PUBLIC_KEY = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEACVDquc6otpEjX8ISR033/fFhT7fws8v06/qQ4wnulec=\n-----END PUBLIC KEY-----\n'

function isAppImageRuntime({ platform = process.platform, isPackaged, appImagePath = process.env.APPIMAGE } = {}) {
  return platform === 'linux' && isPackaged === true && typeof appImagePath === 'string' && appImagePath.length > 0
}

function appImagePublicKey() {
  return UPDATE_PUBLIC_KEY
}

function showDialog(dialog, BrowserWindow, options) {
  const window = BrowserWindow.getAllWindows()[0]
  return window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options)
}

function configureLinuxUpdater({
  app,
  BrowserWindow,
  dialog,
  Menu,
  shell,
  updater,
  verifyUpdate = verifyUpdateArtifact,
  publicKey = UPDATE_PUBLIC_KEY,
  platform = process.platform,
  appImagePath = process.env.APPIMAGE,
  fetchImpl,
  schedule = setTimeout,
}) {
  const appImage = isAppImageRuntime({ platform, isPackaged: app.isPackaged, appImagePath })
  if (appImage && publicKey.includes('REPLACE_WITH_')) throw new Error('The signed Linux AppImage update key is not configured.')
  const releaseMenuItem = appImage
    ? { label: 'Check for Updates…', click: () => { void checkForUpdates({ manual: true }) } }
    : { label: 'Get the latest Linux release…', click: () => { void shell.openExternal(RELEASES_URL) } }
  const appMenu = Menu.buildFromTemplate([{
    label: 'PDAO Wallet',
    submenu: [releaseMenuItem, { type: 'separator' }, { role: 'quit' }],
  }])
  Menu.setApplicationMenu(appMenu)

  if (!appImage) return Object.freeze({ enabled: false, appMenu })

  const activeUpdater = updater ?? require('electron-updater').autoUpdater
  activeUpdater.autoDownload = false
  activeUpdater.autoInstallOnAppQuit = false
  activeUpdater.allowPrerelease = app.getVersion().includes('-')
  activeUpdater.allowDowngrade = false
  activeUpdater.disableDifferentialDownload = true

  let checkPromise = null
  let manualCheckRequested = false
  let downloadPromptOpen = false
  let downloadInProgress = false
  let verifiedUpdate = null
  let latestAvailable = null

  async function checkForUpdates({ manual = false } = {}) {
    manualCheckRequested ||= manual
    if (checkPromise) return checkPromise
    checkPromise = (async () => {
      try {
        const result = await activeUpdater.checkForUpdates()
        if (manualCheckRequested && result && !result.isUpdateAvailable) {
          await showDialog(dialog, BrowserWindow, {
            type: 'info', title: 'PDAO Wallet', message: 'You are using the latest version.',
            detail: `Installed version: ${app.getVersion()}.`, buttons: ['OK'], defaultId: 0,
          })
        }
        return result
      } catch {
        if (manualCheckRequested) {
          await showDialog(dialog, BrowserWindow, {
            type: 'warning', title: 'PDAO Wallet', message: 'Update check could not be completed.',
            detail: 'Check your internet connection and try again.', buttons: ['OK'], defaultId: 0,
          })
        }
        return null
      } finally {
        manualCheckRequested = false
        checkPromise = null
      }
    })()
    return checkPromise
  }

  async function askToDownload(info) {
    if (downloadPromptOpen || downloadInProgress) return
    downloadPromptOpen = true
    latestAvailable = info
    try {
      const choice = await showDialog(dialog, BrowserWindow, {
        type: 'info', title: 'PDAO Wallet update available',
        message: `PDAO Wallet ${info.version} is available.`,
        detail: 'The update will be downloaded after you choose Download. Its signature is checked before installation.',
        buttons: ['Download update', 'Later'], cancelId: 1, defaultId: 1,
      })
      if (choice.response !== 0) return
      downloadInProgress = true
      await activeUpdater.downloadUpdate()
    } catch {
      await showDialog(dialog, BrowserWindow, {
        type: 'warning', title: 'PDAO Wallet', message: 'The update could not be downloaded.',
        detail: 'Your installed wallet is unchanged. You can try again later.', buttons: ['OK'], defaultId: 0,
      })
    } finally {
      downloadPromptOpen = false
      downloadInProgress = false
    }
  }

  activeUpdater.on('error', () => {})
  activeUpdater.on('update-available', info => { void askToDownload(info) })
  activeUpdater.on('update-downloaded', info => {
    void (async () => {
      try {
        const result = await verifyUpdate({
          filePath: info.downloadedFile,
          version: info.version,
          arch: process.arch,
          publicKey,
          fetchImpl,
        })
        verifiedUpdate = { filePath: info.downloadedFile, version: info.version, result }
        const choice = await showDialog(dialog, BrowserWindow, {
          type: 'info', title: 'PDAO Wallet update verified',
          message: `PDAO Wallet ${info.version} is ready to install.`,
          detail: 'The AppImage signature and file checksum are valid. Restart the wallet to install it.',
          buttons: ['Restart and install', 'Later'], cancelId: 1, defaultId: 1,
        })
        if (choice.response !== 0 || !verifiedUpdate) return
        const rechecked = await verifyUpdate({
          filePath: verifiedUpdate.filePath,
          version: verifiedUpdate.version,
          arch: process.arch,
          publicKey,
          signatureRecord: verifiedUpdate.result.signatureRecord,
        })
        if (rechecked.sha512 !== verifiedUpdate.result.sha512 || rechecked.size !== verifiedUpdate.result.size) {
          throw new Error('Downloaded AppImage changed after verification.')
        }
        activeUpdater.quitAndInstall(false, true)
      } catch {
        verifiedUpdate = null
        await showDialog(dialog, BrowserWindow, {
          type: 'error', title: 'PDAO Wallet update not installed',
          message: 'The downloaded update could not be verified.',
          detail: 'The current wallet remains installed. Do not install an update from another source.',
          buttons: ['OK'], defaultId: 0,
        })
      }
    })()
  })

  const timer = schedule(() => { void checkForUpdates() }, 15_000)
  timer?.unref?.()
  return Object.freeze({
    enabled: true,
    appMenu,
    checkForUpdates: () => checkForUpdates({ manual: true }),
    get verifiedVersion() { return verifiedUpdate?.version ?? null },
    get latestAvailableVersion() { return latestAvailable?.version ?? null },
  })
}

module.exports = { RELEASES_URL, appImagePublicKey, configureLinuxUpdater, isAppImageRuntime }
