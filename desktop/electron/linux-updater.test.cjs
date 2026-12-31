'use strict'

const { EventEmitter } = require('node:events')
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { RELEASES_URL, configureLinuxUpdater, isAppImageRuntime } = require('./linux-updater.cjs')

function runtime(overrides = {}) {
  const updater = new EventEmitter()
  let downloads = 0
  let installs = 0
  updater.checkForUpdates = async () => ({ isUpdateAvailable: true })
  updater.downloadUpdate = async () => { downloads += 1; return [] }
  updater.quitAndInstall = () => { installs += 1 }
  const opened = []
  const menuTemplates = []
  const windows = [{}]
  const dialogs = []
  const dialogResponse = overrides.dialogResponse ?? 0
  const dialog = {
    async showMessageBox(...args) {
      const options = args.at(-1)
      dialogs.push(options)
      return { response: typeof dialogResponse === 'function' ? dialogResponse(options) : dialogResponse }
    },
  }
  const shell = { async openExternal(url) { opened.push(url) } }
  const Menu = {
    buildFromTemplate(template) { menuTemplates.push(template); return template },
    setApplicationMenu(menu) { this.menu = menu },
  }
  const BrowserWindow = { getAllWindows: () => windows }
  const app = { isPackaged: true, getVersion: () => '0.1.3-beta.1' }
  const scheduled = []
  const updaterHandle = configureLinuxUpdater({
    app, BrowserWindow, dialog, Menu, shell, updater,
    publicKey: 'unit-test-public-key',
    verifyUpdate: async args => {
      if (overrides.verifyUpdate) return overrides.verifyUpdate(args)
      return { sha512: 'signed-digest', size: 42, signatureRecord: { signature: 'signed-record' } }
    },
    platform: overrides.platform ?? 'linux',
    appImagePath: overrides.appImagePath ?? '/tmp/PDAO-Wallet.AppImage',
    schedule: (callback, delay) => {
      scheduled.push({ callback, delay })
      return { unref() {} }
    },
  })
  return {
    app, updater, updaterHandle, downloads: () => downloads, installs: () => installs,
    opened, menuTemplates, Menu, dialogs, scheduled,
  }
}

async function flush() {
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
}

describe('Linux desktop updater policy', () => {
  it('runs the installed menu action and reports the current version', async () => {
    const state = runtime()
    let checks = 0
    state.updater.checkForUpdates = async () => { checks += 1; return { isUpdateAvailable: false } }
    state.Menu.menu[0].submenu[0].click()
    await flush()
    assert.equal(checks, 1)
    assert.equal(state.dialogs.at(-1).message, 'You are using the latest version.')
    assert.equal(state.downloads(), 0)
    assert.equal(state.installs(), 0)
  })

  it('reports a failed manual check from the installed menu without downloading', async () => {
    const state = runtime()
    state.updater.checkForUpdates = async () => { throw new Error('offline') }
    state.Menu.menu[0].submenu[0].click()
    await flush()
    assert.equal(state.dialogs.at(-1).message, 'Update check could not be completed.')
    assert.equal(state.downloads(), 0)
    assert.equal(state.installs(), 0)
  })

  it('reports the result when a manual click joins the scheduled check', async () => {
    const state = runtime()
    let complete
    let checks = 0
    state.updater.checkForUpdates = () => { checks += 1; return new Promise(resolve => { complete = resolve }) }
    state.scheduled[0].callback()
    state.Menu.menu[0].submenu[0].click()
    complete({ isUpdateAvailable: false })
    await flush()
    assert.equal(checks, 1)
    assert.equal(state.dialogs.at(-1)?.message, 'You are using the latest version.')
  })

  it('enables automatic updates only for packaged Linux AppImages', () => {
    assert.equal(isAppImageRuntime({ platform: 'linux', isPackaged: true, appImagePath: '/opt/wallet.AppImage' }), true)
    assert.equal(isAppImageRuntime({ platform: 'linux', isPackaged: false, appImagePath: '/opt/wallet.AppImage' }), false)
    assert.equal(isAppImageRuntime({ platform: 'linux', isPackaged: true, appImagePath: '' }), false)
    assert.equal(isAppImageRuntime({ platform: 'win32', isPackaged: true, appImagePath: '/opt/wallet.AppImage' }), false)
  })

  it('uses manual consent and verifies the AppImage twice before installation', async () => {
    const verificationCalls = []
    const state = runtime({ verifyUpdate: async args => {
      verificationCalls.push(args)
      return { sha512: 'signed-digest', size: 42, signatureRecord: { signature: 'signed-record' } }
    } })
    assert.equal(state.updaterHandle.enabled, true)
    assert.equal(state.updater.autoDownload, false)
    assert.equal(state.updater.autoInstallOnAppQuit, false)
    assert.equal(state.updater.allowDowngrade, false)
    assert.equal(state.updater.disableDifferentialDownload, true)
    assert.equal(state.scheduled[0].delay, 15_000)

    state.updater.emit('update-available', { version: '0.1.4-beta.1' })
    await flush()
    assert.equal(state.downloads(), 1)

    state.updater.emit('update-downloaded', {
      version: '0.1.4-beta.1', downloadedFile: '/tmp/PDAO-Wallet-Linux-0.1.4-beta.1-x64.AppImage',
    })
    await flush()
    assert.equal(verificationCalls.length, 2)
    assert.equal(state.installs(), 1)
    assert.equal(verificationCalls[1].signatureRecord.signature, 'signed-record')
    assert.equal(state.dialogs.length, 2)
  })

  it('does not download an update when the user chooses Later', async () => {
    const state = runtime({ dialogResponse: options => options.buttons?.[0] === 'Download update' ? 1 : 0 })
    state.updater.emit('update-available', { version: '0.1.4-beta.1' })
    await flush()
    assert.equal(state.downloads(), 0)
    assert.equal(state.installs(), 0)
  })

  it('refuses installation if the downloaded AppImage changes after the first signature check', async () => {
    const verificationCalls = []
    const state = runtime({ verifyUpdate: async args => {
      verificationCalls.push(args)
      return verificationCalls.length === 1
        ? { sha512: 'signed-digest', size: 42, signatureRecord: { signature: 'signed-record' } }
        : { sha512: 'changed-digest', size: 42, signatureRecord: { signature: 'changed-record' } }
    } })
    state.updater.emit('update-downloaded', {
      version: '0.1.4-beta.1', downloadedFile: '/tmp/PDAO-Wallet-Linux-0.1.4-beta.1-x64.AppImage',
    })
    await flush()
    assert.equal(verificationCalls.length, 2)
    assert.equal(state.installs(), 0)
    assert.match(state.dialogs.at(-1).title, /not installed/)
  })

  it('never installs an AppImage when signature verification fails', async () => {
    const state = runtime({ verifyUpdate: async () => { throw new Error('bad signature') } })
    state.updater.emit('update-downloaded', {
      version: '0.1.4-beta.1', downloadedFile: '/tmp/PDAO-Wallet-Linux-0.1.4-beta.1-x64.AppImage',
    })
    await flush()
    assert.equal(state.installs(), 0)
    assert.match(state.dialogs.at(-1).title, /not installed/)
  })

  it('keeps DEB and other installs out of the updater and offers the official releases page', async () => {
    const state = runtime({ appImagePath: '' })
    assert.equal(state.updaterHandle.enabled, false)
    assert.equal(state.updaterHandle.appMenu, state.Menu.menu)
    const releaseMenuItem = state.menuTemplates[0][0].submenu[0]
    assert.equal(releaseMenuItem.label, 'Get the latest Linux release…')
    await releaseMenuItem.click()
    assert.deepEqual(state.opened, [RELEASES_URL])
  })
})
