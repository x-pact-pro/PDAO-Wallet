import { lstat, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Plugin } from 'vite'

const RELEASE_VOICE_ORIGIN = 'https://voice.privatedao.org'
const overlay = `\n// PDAO explicit hosted voice build configuration.\nwindow.PDAO_CONFIG = Object.freeze({ ...window.PDAO_CONFIG, voice: Object.freeze({ ...window.PDAO_CONFIG.voice, origin: ${JSON.stringify(RELEASE_VOICE_ORIGIN)} }) });\n`

function enabled(origin: string | undefined) {
  if (!origin) return false
  if (origin !== RELEASE_VOICE_ORIGIN) throw new Error('PDAO_VOICE_RELEASE_ORIGIN must be the exact canonical HTTPS voice origin')
  return true
}

export async function emitVoiceReleaseConfig(outDir: string, origin: string | undefined) {
  if (!enabled(origin)) return 'not-configured'
  const output = resolve(outDir, 'pdao-config.js')
  const stat = await lstat(output)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Voice build requires a regular emitted pdao-config.js')
  const original = await readFile(output, 'utf8')
  if (original.endsWith(overlay)) return 'unchanged'
  await writeFile(output, original + overlay)
  return 'emitted'
}

/** Opt-in applies to emitted web/Android/Chrome assets, never public source or dev/preview. */
export function voiceReleaseConfigPlugin(origin: string | undefined): Plugin {
  let outDir: string
  return {
    name: 'pdao-hosted-voice-config',
    apply: 'build',
    configResolved(config) {
      enabled(origin) // Reject invalid URLs before the build can modify artifacts.
      outDir = resolve(config.root, config.build.outDir)
    },
    async writeBundle() {
      await emitVoiceReleaseConfig(outDir, origin)
    },
  }
}
