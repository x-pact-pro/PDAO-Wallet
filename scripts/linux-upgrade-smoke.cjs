'use strict'

// Acceptance of already published packages. Never build or patch the app here.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const { _electron: electron } = require('playwright')
const { extractFile } = require('@electron/asar')
const { verifySignedArtifact } = require('../desktop/electron/linux-update-signature.cjs')
const { appImagePublicKey } = require('../desktop/electron/linux-updater.cjs')

const OLD = { version: '0.1.4-beta.1', sha256: '47c409464bf94318ce8dc3dfbdca5a8d2b4cd2b14e5c9648e31b3ff44f9e11b0' }
const NEXT = { version: '0.1.5-beta.1', sha256: '4dc75d775670ed5ea705e2cebee0aa396cae6ff95889cac2a343134f9a0b8a82', source: 'c0664753a88a027b747a9475d7b8eb78da6c5883' }
const filename = version => `PDAO-Wallet-Linux-${version}-x64.AppImage`
const sha256 = async file => createHash('sha256').update(await fs.readFile(file)).digest('hex')
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const execute = promisify(execFile)

async function until(read, timeout, label) {
  const deadline = Date.now() + timeout
  do {
    const value = await read()
    if (value) return value
    await pause(250)
  } while (Date.now() < deadline)
  throw new Error(`Timed out: ${label}`)
}

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

async function runningInstalledApp(installedDirectory, observe) {
  for (const pid of await fs.readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    try {
      const argv = (await fs.readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0')
      if (argv.some(arg => arg.startsWith('--type='))) continue
      const environment = (await fs.readFile(`/proc/${pid}/environ`, 'utf8')).split('\0')
      const appImage = environment.find(item => item.startsWith('APPIMAGE='))?.slice(9)
      const profileRoot = environment.find(item => item.startsWith('XDG_CONFIG_HOME='))?.slice(16)
      if (profileRoot !== path.join(path.dirname(installedDirectory), 'config')) continue
      const executable = await fs.readlink(`/proc/${pid}/exe`)
      const asar = path.join(path.dirname(executable), 'resources/app.asar')
      let version = null
      try { version = JSON.parse(extractFile(asar, 'package.json').toString()).version } catch {}
      // Observe only this disposable profile. Never retain the full environment
      // or command line: CI may supply credentials unrelated to this test.
      observe({ pid: Number(pid), executable: path.basename(executable), appImage: appImage || null, version })
      if (appImage === path.join(installedDirectory, filename(NEXT.version)) && version === NEXT.version) {
        return { pid: Number(pid), appImage, version }
      }
    } catch { /* Processes can disappear while /proc is being inspected. */ }
  }
  return null
}

async function main() {
  const [input, destination] = process.argv.slice(2)
  assert(input && destination && process.argv.length === 4)
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted', 'Run only on the disposable GitHub runner')
  const directory = path.resolve(destination)
  assert(directory.startsWith(`${path.resolve(process.env.RUNNER_TEMP)}/`))
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  const installed = path.join(directory, 'installed')
  await fs.mkdir(installed, { recursive: false, mode: 0o700 })
  const original = path.resolve(input)
  const previous = path.join(installed, filename(OLD.version))
  const current = path.join(installed, filename(NEXT.version))
  const report = {
    status: 'running', harness: process.env.GITHUB_SHA, environment: 'GitHub-hosted Ubuntu 24.04 / Xvfb / real AppImage FUSE runtime',
    previous: OLD, next: NEXT, checks: {},
    consent: 'Automation answers the two existing native approval dialogs; updater and signature verification are unchanged.',
    notCovered: ['owner hardware', 'Auth0 login', 'funded transactions', 'wallet recovery phrase correctness', 'human interaction with native dialogs'],
  }
  function checkpoint(phase) {
    report.phase = phase
    require('node:fs').writeFileSync(path.join(directory, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
    console.log(`Linux upgrade acceptance: ${phase}`)
  }
  checkpoint('validate_original_package')
  process.on('uncaughtExceptionMonitor', error => {
    report.status = 'failed'
    report.error = { name: error.name, message: String(error.message).slice(0, 1200) }
    require('node:fs').writeFileSync(path.join(directory, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
  })
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(directory, 'config'), XDG_CACHE_HOME: path.join(directory, 'cache') }
  const marker = { key: 'pdao-linux-upgrade-acceptance', value: 'public-storage-canary-v1' }
  let application
  let restarted
  let monitor
  try {
    assert.equal(await sha256(original), OLD.sha256)
    await verifySignedArtifact({ filePath: original, publicKey: appImagePublicKey(), signatureRecord: await readJson(`${original}.sig.json`) })
    await fs.copyFile(original, previous)
    await fs.chmod(previous, 0o755)
    checkpoint('launch_original_package')
    application = await electron.launch({ executablePath: previous, env, chromiumSandbox: true, timeout: 90000 })
    // Hold each real approval boundary until the external harness verifies its
    // preconditions. The downloaded package, verifier, installer and restart
    // implementation are never replaced or monkey-patched.
    const before = await application.evaluate(({ app, dialog }, output) => {
      const requireApp = process.getBuiltinModule('module').createRequire(`${app.getAppPath()}/package.json`)
      const io = requireApp('node:fs')
      const updater = requireApp('electron-updater').autoUpdater
      const state = { dialogs: [], downloaded: null, errors: [] }
      const save = () => {
        io.writeFileSync(`${output}/events.tmp`, JSON.stringify(state))
        io.renameSync(`${output}/events.tmp`, `${output}/events.json`)
      }
      dialog.showMessageBox = async (...args) => {
        const options = args.at(-1)
        const phase = options.buttons?.[0] === 'Download update' ? 'download'
          : options.buttons?.[0] === 'Restart and install' ? 'install' : 'other'
        state.dialogs.push({ phase, message: options.message, buttons: options.buttons, at: Date.now() })
        save()
        if (phase === 'other') return { response: options.cancelId ?? 0 }
        const deadline = Date.now() + 240000
        while (!io.existsSync(`${output}/approve-${phase}`)) {
          if (Date.now() > deadline) throw new Error('Acceptance approval timed out')
          await new Promise(resolve => setTimeout(resolve, 100))
        }
        return { response: 0 }
      }
      updater.on('update-downloaded', info => { state.downloaded = { path: info.downloadedFile, version: info.version }; save() })
      updater.on('error', error => { state.errors.push(error.code || 'UPDATE_ERROR'); save() })
      save()
      return { version: app.getVersion(), profile: app.getPath('userData'), autoDownload: updater.autoDownload,
        autoInstallOnAppQuit: updater.autoInstallOnAppQuit, packaged: app.isPackaged }
    }, directory)
    assert.equal(before.version, OLD.version)
    assert.equal(before.packaged, true)
    assert.equal(before.autoDownload, false)
    assert.equal(before.autoInstallOnAppQuit, false)
    assert(before.profile.startsWith(directory))
    const page = await application.firstWindow({ timeout: 90000 })
    await page.waitForURL('https://pdaowallet.com/', { timeout: 90000 })
    await page.getByRole('button', { name: 'Import wallet', exact: true }).waitFor({ timeout: 90000 })
    await page.evaluate(async canary => {
      localStorage.setItem(canary.key, canary.value)
      await new Promise((resolve, reject) => {
        const request = indexedDB.open(canary.key, 1)
        request.onupgradeneeded = () => request.result.createObjectStore('canary')
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const database = request.result
          const transaction = database.transaction('canary', 'readwrite')
          transaction.objectStore('canary').put(canary.value, 'value')
          transaction.oncomplete = () => { database.close(); resolve() }
          transaction.onerror = () => reject(transaction.error)
        }
      })
    }, marker)
    await page.screenshot({ path: path.join(directory, 'before.png') })
    report.checks.originalSignedPackageLaunched = true
    report.checks.isolatedProfile = true
    checkpoint('await_download_approval')
    // The published 0.1.3/0.1.4 menu calls an undefined checkManually function. Record
    // that observed defect, then test its independent scheduled update path.
    // Do not patch the old package or replace its updater to hide the failure.
    try {
      await application.evaluate(({ Menu }) => { Menu.getApplicationMenu().items[0].submenu.items[0].click() })
      report.previousManualCheck = 'passed'
    } catch (error) {
      if (!String(error.message).includes('checkManually is not defined')) throw error
      report.previousManualCheck = 'failed: checkManually is not defined; scheduled check used'
    }
    await until(async () => (await readJson(path.join(directory, 'events.json')))?.dialogs.some(item => item.phase === 'download'), 90000, 'download approval')
    assert.equal(await sha256(previous), OLD.sha256)
    assert.equal((await readJson(path.join(directory, 'events.json'))).downloaded, null)
    report.checks.noDownloadBeforeApproval = true
    await fs.writeFile(path.join(directory, 'approve-download'), 'approved by acceptance automation\n', { flag: 'wx', mode: 0o600 })
    checkpoint('await_verified_install_approval')
    const downloaded = await until(async () => {
      const state = await readJson(path.join(directory, 'events.json'))
      return state?.dialogs.some(item => item.phase === 'install') && state.downloaded
    }, 240000, 'verified installation approval')
    assert.equal(downloaded.version, NEXT.version)
    assert(downloaded.path.startsWith(directory))
    assert.equal(await sha256(downloaded.path), NEXT.sha256)
    assert.equal(await sha256(previous), OLD.sha256)
    report.checks.exactPublishedPackageDownloaded = true
    report.checks.signatureAcceptedByInstalledClient = true
    report.checks.noInstallBeforeApproval = true
    checkpoint('await_original_process_exit')
    const originalProcess = application.process()
    await fs.writeFile(path.join(directory, 'approve-install'), 'approved by acceptance automation\n', { flag: 'wx', mode: 0o600 })
    // The AppImage FUSE helper can inherit the inspector's pipe handles after
    // Electron has exited. Observe the real child exit, then close only this
    // harness's pipes so Playwright's separate "close" event cannot hang.
    await until(async () => originalProcess.exitCode !== null || originalProcess.signalCode !== null, 90000, 'original process exit')
    // Playwright creates five pipes, including fd 3 and fd 4. All inherited
    // harness pipes must be released after the original process has exited.
    for (const pipe of originalProcess.stdio) pipe?.destroy()
    report.originalProcessExit = { code: originalProcess.exitCode, signal: originalProcess.signalCode }
    assert.equal(originalProcess.exitCode, 0)
    assert.equal(originalProcess.signalCode, null)
    application = null
    checkpoint('await_automatic_restart')
    report.restartObservations = []
    const observed = new Set()
    restarted = await until(() => runningInstalledApp(installed, process => {
      const key = JSON.stringify(process)
      if (observed.has(key)) return
      observed.add(key)
      report.restartObservations.push(process)
      checkpoint('await_automatic_restart')
    }), 90000, 'real automatic restart')
    assert.equal(await sha256(current), NEXT.sha256)
    await assert.rejects(fs.stat(previous), { code: 'ENOENT' })
    checkpoint('await_restarted_window')
    const window = await until(async () => {
      try { return (await execute('xdotool', ['search', '--all', '--onlyvisible', '--pid', String(restarted.pid), '--name', 'PDAO'])).stdout.trim().split('\n')[0] }
      catch { return null }
    }, 90000, 'restarted application window')
    await execute('import', ['-window', window, path.join(directory, 'automatic-restart.png')])
    report.checks.realInstallerReplacedOldPackage = true
    report.checks.automaticRestartOfNewVersion = true
    report.automaticRestart = { version: restarted.version, windowObserved: true, commandArgumentsModified: false }
    checkpoint('stop_uninspected_restart')
    process.kill(restarted.pid, 'SIGTERM')
    await until(async () => { try { await fs.stat(`/proc/${restarted.pid}`); return false } catch (error) { if (error.code === 'ENOENT') return true; throw error } }, 30000, 'restart process shutdown')
    restarted = null
    // Reopen the exact installed bytes with inspection solely to read the
    // persisted browser storage and isolation settings after the real restart.
    checkpoint('inspect_installed_package_and_storage')
    monitor = await electron.launch({ executablePath: current, env, chromiumSandbox: true, timeout: 90000 })
    const afterPage = await monitor.firstWindow({ timeout: 90000 })
    await afterPage.waitForURL('https://pdaowallet.com/', { timeout: 90000 })
    await afterPage.getByRole('button', { name: 'Import wallet', exact: true }).waitFor({ timeout: 90000 })
    const after = await monitor.evaluate(({ app, BrowserWindow }) => ({
      version: app.getVersion(), profile: app.getPath('userData'),
      preferences: (() => { const p = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
        return { sandbox: p.sandbox, contextIsolation: p.contextIsolation, webSecurity: p.webSecurity, nodeIntegration: p.nodeIntegration } })(),
    }))
    assert.equal(after.version, NEXT.version)
    assert.equal(after.profile, before.profile)
    assert.deepEqual(after.preferences, { sandbox: true, contextIsolation: true, webSecurity: true, nodeIntegration: false })
    const stored = await afterPage.evaluate(async canary => ({
      local: localStorage.getItem(canary.key),
      indexed: await new Promise((resolve, reject) => {
        const request = indexedDB.open(canary.key, 1)
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const database = request.result
          const read = database.transaction('canary').objectStore('canary').get('value')
          read.onsuccess = () => { database.close(); resolve(read.result) }
          read.onerror = () => reject(read.error)
        }
      }),
      require: typeof window.require, process: typeof window.process,
    }), marker)
    assert.deepEqual(stored, { local: marker.value, indexed: marker.value, require: 'undefined', process: 'undefined' })
    const manualPrompt = await monitor.evaluate(async ({ dialog, Menu }) => {
      const original = dialog.showMessageBox
      let timer
      try {
        return await new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Updated manual check timed out')), 30000)
          dialog.showMessageBox = async (...args) => {
            const options = args.at(-1)
            resolve(options.message)
            return { response: options.cancelId ?? 0 }
          }
          Menu.getApplicationMenu().items[0].submenu.items[0].click()
        })
      } finally { clearTimeout(timer); dialog.showMessageBox = original }
    })
    assert.equal(manualPrompt, 'You are using the latest version.')
    report.checks.updatedManualCheckReportsCurrentVersion = true
    await afterPage.screenshot({ path: path.join(directory, 'after.png') })
    report.checks.browserStoragePreserved = true
    report.checks.sandboxAndIsolationPreserved = true
    report.checks.sourceArtifactUnchanged = await sha256(original) === OLD.sha256
    assert(report.checks.sourceArtifactUnchanged)
    report.status = 'passed'
  } catch (error) {
    report.status = 'failed'
    report.error = { name: error.name, message: String(error.message).slice(0, 1200) }
    process.exitCode = 1
  } finally {
    report.events = await readJson(path.join(directory, 'events.json'))
    checkpoint('cleanup')
    // Only the isolated process discovered above may be terminated.
    if (restarted) { try { process.kill(restarted.pid, 'SIGTERM') } catch {} }
    for (const instance of [application, monitor].filter(Boolean)) {
      let timer
      // Playwright disposes the application channel when close() resolves;
      // retain the child handle before closing instead of querying it afterward.
      const driverProcess = instance.process()
      try {
        await Promise.race([
          instance.close(),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Acceptance driver cleanup timed out')), 10000) }),
        ])
        report.checks.acceptanceDriverClosed = true
      } catch {
        report.forcedDriverCleanup = true
        report.status = 'failed'
        report.error ??= { name: 'Error', message: 'Acceptance driver did not close cleanly' }
        process.exitCode = 1
        driverProcess.kill('SIGKILL')
      } finally {
        clearTimeout(timer)
        for (const pipe of driverProcess.stdio) pipe?.destroy()
      }
    }
    await fs.writeFile(path.join(directory, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
    console.log(JSON.stringify(report))
  }
}

main().catch(error => { console.error(String(error.message).slice(0, 1000)); process.exitCode = 1 })
