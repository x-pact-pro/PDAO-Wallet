import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'vite'
import qaConfig from './vite.config.ts'

test('compiled production cannot opt into USB voice through runtime config', { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pdao-voice-build-policy-'))
  try {
    const entry = join(root, 'entry.js')
    const module = fileURLToPath(new URL('../../src/lib/liveVoice.ts', import.meta.url))
    writeFileSync(entry, `import {nativeVoiceUsbQaEnabled, trustedVoiceOrigin} from ${JSON.stringify(module)};
globalThis.result = trustedVoiceOrigin('https://localhost:9443', 'https://localhost', false,
  nativeVoiceUsbQaEnabled(import.meta.env.MODE, import.meta.env.PDAO_VOICE_USB_QA, 'android'));`)
    for (const [mode, optIn, expected] of [
      ['production', undefined, undefined],
      ['production', 'enabled', undefined],
      ['voice-usb-qa', undefined, undefined],
      ['voice-usb-qa', 'enabled', 'https://localhost:9443'],
    ]) {
      const result = await build({
        root, configFile: false, mode, logLevel: 'silent', publicDir: false,
        define: optIn ? { 'import.meta.env.PDAO_VOICE_USB_QA': JSON.stringify(optIn) } : {},
        build: { write: false, lib: { entry, name: 'QaGateFixture', formats: ['iife'] } },
      })
      const output = (Array.isArray(result) ? result[0] : result).output
      const context = {}
      runInNewContext(output.find(item => item.type === 'chunk').code, context, { timeout: 1000 })
      assert.equal(context.result, expected)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('QA config itself refuses serve, release mode, and missing explicit build opt-in', () => {
  const previous = process.env.PDAO_VOICE_ANDROID_USB_QA
  try {
    delete process.env.PDAO_VOICE_ANDROID_USB_QA
    assert.throws(() => qaConfig({ command: 'build', mode: 'voice-usb-qa' }), /explicit isolated debug/)
    process.env.PDAO_VOICE_ANDROID_USB_QA = '1'
    assert.throws(() => qaConfig({ command: 'serve', mode: 'voice-usb-qa' }), /explicit isolated debug/)
    assert.throws(() => qaConfig({ command: 'build', mode: 'production' }), /explicit isolated debug/)
    assert.equal(qaConfig({ command: 'build', mode: 'voice-usb-qa' }).define['import.meta.env.PDAO_VOICE_USB_QA'], '"enabled"')
  } finally {
    if (previous === undefined) delete process.env.PDAO_VOICE_ANDROID_USB_QA
    else process.env.PDAO_VOICE_ANDROID_USB_QA = previous
  }
})
