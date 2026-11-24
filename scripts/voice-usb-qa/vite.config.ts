import { defineConfig, mergeConfig } from 'vite'
import base from '../../vite.config.ts'

// Deliberately separate from the normal build. Only the isolated staging helper
// invokes this configuration; no runtime config or release environment can opt in.
export default defineConfig(({ command, mode }) => {
  if (command !== 'build' || mode !== 'voice-usb-qa' || process.env.PDAO_VOICE_ANDROID_USB_QA !== '1') {
    throw new Error('USB voice QA requires the explicit isolated debug build helper')
  }
  return mergeConfig(base, {
    base: '/',
    define: { 'import.meta.env.PDAO_VOICE_USB_QA': JSON.stringify('enabled') },
  })
})
