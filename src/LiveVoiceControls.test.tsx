import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import LiveVoiceControls, { type LiveVoiceControlsProps } from './LiveVoiceControls'

const props: LiveVoiceControlsProps = {
  availability: { kind: 'ready', message: 'Direct audio conversation' },
  snapshot: { phase: 'idle', captions: [] }, language: 'en-US', captions: false,
  onStart() {}, onStop() {}, onCaptionsChange() {}, onLanguageChange() {},
}

it('offers direct Talk with English first and no speech-recognition/transcript fallback controls', () => {
  const html = renderToStaticMarkup(<LiveVoiceControls {...props} />)
  expect(html).toContain('>Talk</button>')
  expect(html).toMatch(/<option value="en-US" selected="">English<\/option><option value="fr-FR"/)
  expect(html).toContain('Speech language')
  expect(html).toContain('Show live captions')
  expect(html).toContain('sends your microphone audio to PDAO Wallet’s assistant on Amazon Bedrock')
  expect(html).not.toMatch(/device speech|Google|Dictate|Use direct audio/)
})
it('discloses quote sharing only for an explicit quote conversation', () => {
  expect(renderToStaticMarkup(<LiveVoiceControls {...props} quoteShared />))
    .toContain('shares this quote for explanation; Talk cannot sign or send a transaction')
  expect(renderToStaticMarkup(<LiveVoiceControls {...props} />)).not.toContain('shares this quote')
})
it('has no start or sign-in action for an unconfigured endpoint', () => {
  const html = renderToStaticMarkup(<LiveVoiceControls {...props} onSignIn={() => {}}
    availability={{ kind: 'unavailable', message: 'Direct voice is not configured in this release.' }} />)
  expect(html).toContain('Direct voice is not configured')
  expect(html).not.toContain('<button')
})
it('offers sign-in only as an explicit button when a callback exists', () => {
  const availability = { kind: 'signin' as const, message: 'Sign in to start a direct audio conversation.' }
  expect(renderToStaticMarkup(<LiveVoiceControls {...props} availability={availability}
    onSignIn={() => {}} />)).toContain('>Sign in for Talk</button>')
  expect(renderToStaticMarkup(<LiveVoiceControls {...props} availability={{
    kind: 'signin', message: 'Sign-in for Talk is unavailable in this release.',
  }} />)).not.toContain('<button')
})
it.each([
  ['connecting', 'Connecting…'], ['listening', 'Listening'],
  ['speaking', 'Speaking · speak to interrupt'], ['stopping', 'Stopping…'],
] as const)('shows truthful %s feedback with a keyboard-operable Stop button', (phase, text) => {
  const html = renderToStaticMarkup(<LiveVoiceControls {...props} snapshot={{ phase, captions: [] }} />)
  expect(html).toContain(text)
  expect(html).toContain('Stop conversation')
  expect(html).toContain('type="button"')
  expect(html).toContain('role="status"')
  expect(html).toContain('Escape stops Talk')
  expect(html).not.toContain('>Talk</button>')
  if (phase === 'stopping') expect(html).toContain('disabled=""')
})
it('shows captions only when opted in and preserves readable text', () => {
  const snapshot = { phase: 'idle' as const, captions: [{ role: 'user' as const, text: 'Synthetic caption only' }] }
  expect(renderToStaticMarkup(<LiveVoiceControls {...props} snapshot={snapshot} />)).not.toContain('Synthetic caption only')
  expect(renderToStaticMarkup(<LiveVoiceControls {...props} snapshot={snapshot} captions />)).toContain('Synthetic caption only')
})
it('honors reduced motion and never imports the former device conversation into the entry', () => {
  const css = readFileSync(new URL('./LiveVoiceControls.css', import.meta.url), 'utf8')
  expect(css).toContain('@media (prefers-reduced-motion: reduce)')
  expect(css).toContain('animation: none')
  const source = readFileSync(new URL('./AssistantVoice.tsx', import.meta.url), 'utf8')
  expect(source).not.toMatch(/VoiceConversation|speechRecognition|SpeechSynthesis|deviceMode|onTurn/)
  expect(source).toContain("event.key === 'Escape'")
  expect(source).toContain("'visibilitychange'")
  expect(source).toContain("'pagehide'")
})
