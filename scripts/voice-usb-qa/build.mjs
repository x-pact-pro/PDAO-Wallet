import { spawn } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { createQaCertificates, qaNetworkSecurityXml } from './certificates.mjs'

if (process.env.PDAO_VOICE_ANDROID_USB_QA !== '1' || Number(process.versions.node.split('.')[0]) !== 24) {
  throw Error('Requires explicit PDAO_VOICE_ANDROID_USB_QA=1 and Node.js 24')
}
const root = fileURLToPath(new URL('../../', import.meta.url))
const destination = mkdtempSync(join(tmpdir(), 'pdao-voice-usb-qa-'))
const stage = join(destination, 'stage')
mkdirSync(stage, { mode: 0o700 })
const log = join(destination, 'build.log')
const env = { ...process.env, PDAO_VOICE_ANDROID_USB_QA: '1' }
delete env.PDAO_VOICE_RELEASE_ORIGIN
delete env.PDAO_VOICE_LOCAL_DEV
const sdk = env.ANDROID_HOME || '/home/x-pact/PrivateDAO-TOOLS/toolchains/android-sdk'
env.ANDROID_HOME = sdk
env.JAVA_HOME ||= '/usr/lib/jvm/java-21-openjdk-amd64'
const hashes = {}
const excluded = new Set(['.git', '.gradle', 'build', 'node_modules', '__pycache__', '.env', '.env.local', '.cursor'])
function copyTree(source, target) {
  cpSync(source, target, {
    recursive: true,
    filter(path) {
      if (excluded.has(basename(path)) || /^\.env(?:\.|$)/.test(basename(path)) ||
          /\.(?:pem|key|keystore|jks)$/i.test(path) || path.endsWith('/assets/public')) return false
      return true
    },
  })
}
for (const name of ['src', 'public', 'scripts', 'android']) copyTree(join(root, name), join(stage, name))
for (const name of readdirSync(root).filter(name => /^(?:package(?:-lock)?\.json|index\.html|vite\.config\.ts|capacitor\.config\.ts|tsconfig.*\.json)$/.test(name))) {
  copyTree(join(root, name), join(stage, name))
}
function recordCopiedSources(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) recordCopiedSources(path)
    else if (entry.isFile()) hashes[path.slice(stage.length + 1)] = createHash('sha256').update(readFileSync(path)).digest('hex')
  }
}
recordCopiedSources(stage)
symlinkSync(join(root, 'node_modules'), join(stage, 'node_modules'), 'dir')
const certificates = createQaCertificates(join(destination, 'certificates'))
for (const directory of ['xml', 'raw', 'values']) mkdirSync(join(stage, 'android/app/src/debug/res', directory), { recursive: true })
writeFileSync(join(stage, 'android/app/src/debug/res/xml/network_security_config.xml'), qaNetworkSecurityXml)
cpSync(certificates.ca, join(stage, 'android/app/src/debug/res/raw/pdao_usb_qa_ca.pem'))
writeFileSync(join(stage, 'android/app/src/debug/res/values/voice_qa.xml'), `<?xml version="1.0" encoding="utf-8"?>
<resources><string name="app_name">PrivateDAO USB Voice QA</string><string name="title_activity_main">PrivateDAO USB Voice QA</string></resources>\n`)
writeFileSync(join(stage, 'android/local.properties'), `sdk.dir=${sdk}\n`)
const init = join(destination, 'debug-only.gradle')
writeFileSync(init, `gradle.taskGraph.whenReady { graph ->
  if (graph.allTasks.any { it.name.toLowerCase().contains("release") }) {
    throw new GradleException("USB voice QA staging permits debug tasks only")
  }
}\n`)
writeFileSync(join(destination, 'source-manifest.json'), JSON.stringify({ source: root, files: hashes }, null, 2) + '\n')
console.log(`Private QA staging: ${destination}`)

async function run(command, args, cwd = stage) {
  const { openSync, closeSync } = await import('node:fs')
  const fd = openSync(log, 'a', 0o600)
  try {
    await new Promise((yes, no) => {
      const child = spawn(command, args, { cwd, env, stdio: ['ignore', fd, fd] })
      child.once('error', no)
      child.once('exit', code => code === 0 ? yes() : no(Error(`QA build step failed (${code}); inspect ${log}`)))
    })
  } finally { closeSync(fd) }
}
await run(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--config', 'scripts/voice-usb-qa/vite.config.ts', '--mode', 'voice-usb-qa'])
const runtime = join(stage, 'dist/pdao-config.js')
writeFileSync(runtime, readFileSync(runtime, 'utf8') + '\n// Explicit USB-only debug QA build. No identity or payment fixture.\n' +
  'window.PDAO_CONFIG = Object.freeze({ ...window.PDAO_CONFIG, voice: Object.freeze({ ...window.PDAO_CONFIG.voice, origin: "https://localhost:9443" }) });\n')
await run(process.execPath, [join(root, 'node_modules/@capacitor/cli/bin/capacitor'), 'copy', 'android'])
await run(join(stage, 'android/gradlew'), ['--offline', '--no-daemon', '--max-workers=1',
  '-Dorg.gradle.jvmargs=-Xmx1024m', '--init-script', init, ':app:assembleDebug'], join(stage, 'android'))
const apk = join(destination, 'pdao-wallet-usb-voice-qa.apk')
cpSync(join(stage, 'android/app/build/outputs/apk/debug/app-debug.apk'), apk)
const digest = createHash('sha256').update(readFileSync(apk)).digest('hex')
writeFileSync(join(destination, 'artifact.json'), JSON.stringify({
  apk, sha256: digest, sourceManifest: join(destination, 'source-manifest.json'),
  certificateDirectory: join(destination, 'certificates'), origin: 'https://localhost:9443',
  identity: 'Existing org.privatedao.wallet native Auth0 only; no fixture token',
  deviceActionsPerformed: false, liveVoiceVerified: false,
}, null, 2) + '\n')
writeFileSync(join(destination, 'AFTER-TOUR-COMMANDS.txt'), [
  'Prepared only. No adb commands have run. Do not execute during the user tour.',
  'Use Node.js 24.10.0 and the normal credential chain for the real gateway.',
  `cd ${root}`,
  'PDAO_VOICE_ANDROID_USB_QA=1 node scripts/dev-voice.mjs',
  `PDAO_VOICE_ANDROID_USB_QA=1 node scripts/voice-usb-qa/proxy.mjs ${join(destination, 'certificates')}`,
  'After the tour, choose the authorized serial; never uninstall or clear app data automatically:',
  'adb -s SERIAL reverse tcp:9443 tcp:9443',
  `adb -s SERIAL install -r ${apk}`,
  'Open the app normally. Complete normal native Auth0 sign-in. Press Talk only after consent.',
  'If signature mismatch prevents update, stop; do not uninstall the existing wallet.',
  'Cleanup after QA: adb -s SERIAL reverse --remove tcp:9443',
  'Stop both local servers and remove the private QA staging directory when no longer needed.',
].join('\n') + '\n')
console.log(`Debug QA APK prepared: ${apk}\nSHA-256: ${digest}\nNo handset actions or live voice calls performed.`)
