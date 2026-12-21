'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, mkdir, writeFile } = require('node:fs/promises')
const { writeFileSync } = require('node:fs')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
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
    launchMode: 'extracted-AppImage',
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
    // The builder's older AppImage runtime requires this argument first and
    // does not consistently support the newer extract-and-run environment
    // switch. Extract the actual package using its documented runtime command.
    await promisify(execFile)(executablePath, ['--appimage-extract'], {
      cwd: directory, timeout: 60000, maxBuffer: 16 * 1024 * 1024,
    })
    const appDirectory = path.join(directory, 'squashfs-root')
    application = await electron.launch({
      executablePath: path.join(appDirectory, 'AppRun'),
      args: [`--user-data-dir=${path.join(directory, 'profile')}`],
      env: { ...process.env, APPIMAGE: executablePath, APPDIR: appDirectory, ARGV0: executablePath },
      chromiumSandbox: true,
      timeout: 90000,
    })
    // Cancel native update prompts from the outset, including the scheduled
    // check. Otherwise an older candidate can leave a dialog open before the
    // explicit menu test, suppressing its next update-available prompt.
    await application.evaluate(({ dialog }) => {
      dialog.showMessageBox = async (...args) => ({ response: args.at(-1).cancelId ?? 0 })
    })
    const page = await application.firstWindow({ timeout: 90000 })
    await page.setViewportSize({ width: 1200, height: 900 })
    await page.waitForURL('https://pdaowallet.com/', { timeout: 90000 })
    await page.getByRole('button', { name: 'Import wallet', exact: true }).waitFor({ state: 'visible', timeout: 90000 })
    const runtime = await application.evaluate(({ app, BrowserWindow, Menu }) => {
      const window = BrowserWindow.getAllWindows()[0]
      const preferences = window.webContents.getLastWebPreferences()
      const requireApp = process.getBuiltinModule('module').createRequire(`${app.getAppPath()}/package.json`)
      const updater = requireApp('electron-updater').autoUpdater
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
    const wallets = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Wallets', exact: true })
    await wallets.waitFor({ state: 'visible', timeout: 60000 })
    await wallets.click()
    await page.getByRole('button', { name: 'Restore with recovery phrase', exact: true }).waitFor({ state: 'visible', timeout: 60000 })
    report.checks.guestWalletWorkspace = true
    await page.screenshot({ path: path.join(directory, 'wallets.png') })
    const configuration = await application.evaluate(async ({ app }) => {
      const requireApp = process.getBuiltinModule('module').createRequire(`${app.getAppPath()}/package.json`)
      const updater = requireApp('electron-updater').autoUpdater
      const config = await updater.configOnDisk.value
      return { provider: config.provider, url: config.url, channel: config.channel }
    })
    assert.deepEqual(configuration, {
      provider: 'generic', channel: 'beta',
      url: 'https://github.com/x-pact-pro/PDAO-Wallet/releases/download/linux-update-feed/',
    })
    report.checks.packagedLinuxChannelConfiguration = true
    const update = await application.evaluate(async ({ app }) => {
      const requireApp = process.getBuiltinModule('module').createRequire(`${app.getAppPath()}/package.json`)
      const updater = requireApp('electron-updater').autoUpdater
      let result
      try { result = await updater.checkForUpdates() }
      catch (error) { return { unavailable: true, code: error.code || 'UPDATE_CHECK_FAILED' } }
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
    report.update = update
    report.checks.liveLinuxChannelDiscovery = !update.unavailable
    if (!update.unavailable) {
      assert.equal(update.provider, 'GenericProvider')
      assert.equal(update.feedUrl, configuration.url)
      assert.equal(update.downloadStarted, false)
      assert.match(update.version, /^\d+\.\d+\.\d+-beta\.\d+$/)
      assert(update.files.some(file => file.startsWith(`https://github.com/x-pact-pro/PDAO-Wallet/releases/download/v${update.version}/`) && file.endsWith('.AppImage')))
      report.checks.noAutomaticDownload = true
    }
    const manualPrompt = await application.evaluate(async ({ dialog, Menu }) => {
      // Let an earlier automatically cancelled prompt finish its cleanup.
      await new Promise(resolve => setImmediate(resolve))
      const original = dialog.showMessageBox
      let timer
      try {
        return await new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Manual update menu did not report an outcome')), 30000)
          dialog.showMessageBox = async (...args) => {
            const options = args.at(-1)
            resolve({ message: options.message, buttons: options.buttons })
            return { response: options.cancelId ?? 0 }
          }
          Menu.getApplicationMenu().items[0].submenu.items[0].click()
        })
      } finally {
        clearTimeout(timer)
        dialog.showMessageBox = original
      }
    })
    assert(manualPrompt.message === 'You are using the latest version.' ||
      manualPrompt.message === 'Update check could not be completed.' ||
      /^PDAO Wallet .+ is available\.$/.test(manualPrompt.message))
    report.manualPrompt = manualPrompt
    report.checks.manualUpdateMenuReportsOutcome = true
    // Channel creation/recovery must remain possible when the remote feed is
    // absent. Publication separately requires an exact live metadata readback.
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
