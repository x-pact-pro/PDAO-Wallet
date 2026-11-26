import { expect, it } from 'vitest'
import { nativeVoiceUsbQaEnabled, trustedVoiceOrigin } from './liveVoice'

it('requires all three build opt-in, mode and Android conditions for USB QA', () => {
  expect(nativeVoiceUsbQaEnabled('voice-usb-qa', 'enabled', 'android')).toBe(true)
  for (const [mode, optIn, platform] of [
    ['production', 'enabled', 'android'], ['voice-usb-qa', undefined, 'android'],
    ['voice-usb-qa', 'enabled', 'web'], ['voice-usb-qa', 'enabled', 'ios'],
    ['development', 'enabled', 'android'], ['voice-usb-qa', true, 'android'],
  ] as const) expect(nativeVoiceUsbQaEnabled(mode, optIn, platform)).toBe(false)
})
it('pins QA to exact TLS localhost port and native page; release remains pinned', () => {
  const qa = 'https://localhost:9443'
  expect(trustedVoiceOrigin(qa, 'https://localhost', false, true)).toBe(qa)
  expect(trustedVoiceOrigin(qa, 'https://localhost', false)).toBeUndefined()
  expect(trustedVoiceOrigin(qa, 'https://localhost', true)).toBeUndefined()
  for (const value of ['http://localhost:9443', 'https://localhost:9444', 'https://127.0.0.1:9443',
    'https://localhost:9443/', 'https://localhost.attacker.test:9443']) {
    expect(trustedVoiceOrigin(value, 'https://localhost', false, true)).toBeUndefined()
  }
  for (const page of ['http://localhost', 'https://localhost:9443', 'https://wallet.privatedao.org', 'capacitor://localhost']) {
    expect(trustedVoiceOrigin(qa, page, false, true)).toBeUndefined()
  }
  expect(trustedVoiceOrigin('https://voice.privatedao.org', 'https://localhost', false)).toBe('https://voice.privatedao.org')
})
