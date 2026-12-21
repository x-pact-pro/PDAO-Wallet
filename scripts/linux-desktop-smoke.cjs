'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, mkdir, writeFile } = require('node:fs/promises')
const { writeFileSync } = require('node:fs')
const path = require('node:path')
const { _electron: electron } = require('playwright')

async function main() {
  const [input, output] = process.argv.slice(2)
  assert(input && output && process.argv.length === 4)
  const executablePath = path.resolve(input)
  const directory = path.resolve(output)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const expected = require('../desktop/electron/package.json').version
  const sha256 = createHash('sha256').update(await readFile(executablePath)).digest('hex')
  const report = { status: 'running', version: expected, sha256, checks: {},
    environment: 'GitHub-hosted Ubuntu 24.04 with Xvfb',
    notCovered: ['owner desktop', 'Auth0 sign-in', 'funded transactions', 'installation of a newer update'] }
  // Preserve evidence even if the automation driver rejects a launch-side
  // promise before returning control to the normal catch/finally block.
  process.on('uncaughtExceptionMonitor', error => {
    report.status = 'failed'
    report.error = { name: error.name, message: String(error.message).slice(0, 1200) }
    writeFileSync(path.join(directory, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
  })
  let application
  try {
    application = await electron.launch({
      executablePath,
      args: ['--appimage-extract-and-run', `--user-data-dir=${path.join(directory, 'profile')}`],
      chromiumSandbox: true,
      timeout: 90000,
    })
    const page = await application.firstWindow({ timeout: 90000 })
    await page.waitForURL('https://pdaowallet.com/', { timeout: 90000 })
    await page.getByRole('button', { name: 'Import wallet', exact: true }).waitFor({ state: 'visible', timeout: 90000 })
    const runtime = await application.evaluate(({ app, BrowserWindow, Menu }) => {
      const window = BrowserWindow.getAllWindows()[0]
      const preferences = window.webContents.getLastWebPreferences()
      const updater = require(`${app.getAppPath()}/node_modules/electron-updater`).autoUpdater
      return {
        version: app.getVersion(), packaged: app.isPackaged, appImage: Boolean(process.env.APPIMAGE),
        sandbox: preferences.sandbox, contextIsolation: preferences.contextIsolation,
        nodeIntegration: preferences.nodeIntegration, webSecurity: preferences.webSecurity,
        insecureContent: preferences.allowRunningInsecureContent,
        disabledSandboxArgument: process.argv.includes('--no-sandbox'),
        menu: Menu.getApplicationMenu().items[0].submenu.items.map(item => item.label),
        autoDownload: updater.autoDownload, autoInstallOnAppQuit: updater.autoInstallOnAppQuit,
        allowDowngrade: updater.allowDowngrade,
      }
    })
    assert.equal(runtime.version, expected)
    for (const key of ['packaged', 'appImage', 'sandbox', 'contextIsolation', 'webSecurity']) assert.equal(runtime[key], true, key)
    for (const key of ['nodeIntegration', 'insecureContent', 'disabledSandboxArgument', 'autoDownload', 'autoInstallOnAppQuit', 'allowDowngrade']) assert.equal(runtime[key], false, key)
    assert(runtime.menu.includes('Check for Updates…'))
    report.runtime = runtime
    report.checks.firstLaunch = true
    report.checks.sandboxAndIsolation = true
    const renderer = await page.evaluate(() => ({ nodeRequire: typeof window.require, nodeProcess: typeof window.process }))
    assert.deepEqual(renderer, { nodeRequire: 'undefined', nodeProcess: 'undefined' })
    report.checks.noRendererNodeAccess = true
    await page.screenshot({ path: path.join(directory, 'welcome.png') })
    await page.getByRole('button', { name: 'Continue without signing in', exact: true }).click()
    await page.getByRole('button', { name: 'Wallets', exact: true }).waitFor({ state: 'visible', timeout: 60000 })
    await page.getByRole('button', { name: 'Wallets', exact: true }).click()
    await page.getByRole('button', { name: 'Restore with recovery phrase', exact: true }).waitFor({ state: 'visible', timeout: 60000 })
    report.checks.guestWalletWorkspace = true
    await page.screenshot({ path: path.join(directory, 'wallets.png') })
    const update = await application.evaluate(async ({ app }) => {
      const updater = require(`${app.getAppPath()}/node_modules/electron-updater`).autoUpdater
      const result = await updater.checkForUpdates()
      const provider = await updater.clientPromise
      return {
        version: result.updateInfo.version,
        available: result.isUpdateAvailable,
        downloadStarted: Boolean(result.downloadPromise),
        provider: provider.constructor.name,
        feedUrl: provider.baseUrl.href,
        files: result.updateInfo.files.map(file => file.url),
      }
    })
    assert.equal(update.provider, 'GenericProvider')
    assert.equal(update.feedUrl, 'https://github.com/x-pact-pro/PDAO-Wallet/releases/download/linux-update-feed/')
    assert.equal(update.downloadStarted, false)
    assert.match(update.version, /^\d+\.\d+\.\d+-beta\.\d+$/)
    assert(update.files.some(file => file.startsWith(`https://github.com/x-pact-pro/PDAO-Wallet/releases/download/v${update.version}/`) && file.endsWith('.AppImage')))
    report.update = update
    report.checks.liveLinuxChannelDiscovery = true
    report.checks.noAutomaticDownload = true
    report.status = 'passed'
  } catch (error) {
    report.status = 'failed'
    report.error = { name: error.name, message: String(error.message).slice(0, 1200) }
    process.exitCode = 1
  } finally {
    await application?.close().catch(() => {})
    await writeFile(path.join(directory, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
    console.log(JSON.stringify(report))
  }
}

main().catch(error => {
  console.error(String(error.message).slice(0, 1000))
  process.exitCode = 1
})
