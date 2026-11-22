import { Capacitor, registerPlugin } from '@capacitor/core'
import { createNativeVoiceAdapter, getVoiceAdapter, nativeVoice, VoiceInteractionError, type PdaoVoicePlugin, type VoiceAdapter } from './voiceInteraction'

type RecognitionMode = 'on-device' | 'system' | 'unavailable'
type ConversationInput = {
  availability(): Promise<{ mode: RecognitionMode }>
  recognize(options: { language: string; mode: Exclude<RecognitionMode, 'unavailable'> }): Promise<{ text: string }>
  stop(): Promise<void>
}

const conversation = registerPlugin<ConversationInput>('PdaoConversation')

const policy: Record<RecognitionMode, string> = {
  'on-device': 'Talk uses on-device speech recognition. Your transcribed turns are sent to Ask or Bots when Talk is active.',
  system: 'Talk uses your device’s default speech service, which may process audio online. Transcribed turns are sent to Ask or Bots when Talk is active.',
  unavailable: 'Talk recognition is unavailable. Check installed speech services or type your question.',
}

export function createAndroidConversationAdapter(
  input: ConversationInput,
  output: Pick<PdaoVoicePlugin, 'availability' | 'speak' | 'stop'>,
  installed: boolean,
): VoiceAdapter {
  let mode: RecognitionMode = 'unavailable'
  const adapter = createNativeVoiceAdapter({
    async availability() {
      mode = 'unavailable'
      const [recognition, speech] = await Promise.all([input.availability(), output.availability()])
      if (recognition.mode === 'on-device' || recognition.mode === 'system') mode = recognition.mode
      return { input: mode !== 'unavailable', output: speech.output }
    },
    async recognize({ language }) {
      if (mode === 'unavailable') throw new VoiceInteractionError('unavailable')
      try {
        return await input.recognize({ language, mode })
      } catch (error) {
        const code = (error as { code?: string } | null)?.code
        if (code === 'timeout' || code === 'stop_failed' || code === 'invalid_language') {
          throw new VoiceInteractionError(code)
        }
        throw error
      }
    },
    speak: options => output.speak(options),
    async stop() {
      const results = await Promise.allSettled([input.stop(), output.stop()])
      if (results.some(result => result.status === 'rejected')) throw new VoiceInteractionError('stop_failed')
    },
  }, installed)

  return {
    ...adapter,
    async availability(language) {
      const status = await adapter.availability(language)
      return { ...status, input: { ...status.input, description: status.input.available ? policy[mode] : policy.unavailable } }
    },
  }
}

let sharedAndroidAdapter: VoiceAdapter | undefined
export function getConversationVoiceAdapter(): VoiceAdapter {
  if (Capacitor.getPlatform() !== 'android') return getVoiceAdapter()
  return sharedAndroidAdapter ??= createAndroidConversationAdapter(conversation, nativeVoice,
    Capacitor.isPluginAvailable('PdaoConversation') && Capacitor.isPluginAvailable('PdaoVoice'))
}
