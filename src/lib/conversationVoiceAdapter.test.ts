import { expect, it, vi } from 'vitest'
import { createAndroidConversationAdapter } from './conversationVoiceAdapter'

function fixture(mode: 'on-device' | 'system' | 'unavailable') {
  const input = {
    availability: vi.fn(async () => ({ mode })),
    recognize: vi.fn(async () => ({ text: 'Fixture question' })),
    stop: vi.fn(async () => {}),
  }
  const output = {
    availability: vi.fn(async () => ({ input: false, output: true })),
    speak: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  }
  return { input, output, adapter: createAndroidConversationAdapter(input, output, true) }
}

it.each(['on-device', 'system'] as const)('reports and passes the exact %s mode to native recognition', async mode => {
  const { input, output, adapter } = fixture(mode)
  const { signal } = new AbortController()
  await expect(adapter.recognize('en-US', signal)).rejects.toMatchObject({ code: 'unavailable' })
  const status = await adapter.availability('en-US')
  expect(status.input.description).toContain(mode === 'system' ? 'may process audio online' : 'on-device')
  expect(status.output.available).toBe(true)
  expect(input.recognize).not.toHaveBeenCalled()
  await expect(adapter.recognize('en-US', signal)).resolves.toBe('Fixture question')
  expect(input.recognize).toHaveBeenCalledExactlyOnceWith({ language: 'en-US', mode })
  await adapter.speak('en-US', 'Fixture reply', signal)
  expect(output.speak).toHaveBeenCalledExactlyOnceWith({ language: 'en-US', text: 'Fixture reply' })
})

it('never opens a recognizer when availability is missing', async () => {
  const { input, adapter } = fixture('unavailable')
  expect((await adapter.availability('en-US')).input.available).toBe(false)
  await expect(adapter.recognize('en-US', new AbortController().signal)).rejects.toMatchObject({ code: 'unavailable' })
  expect(input.recognize).not.toHaveBeenCalled()
})

it('propagates the native turn timeout and stops both transports on abort', async () => {
  const { input, output, adapter } = fixture('on-device')
  await adapter.availability('en-US')
  const controller = new AbortController()
  input.recognize.mockRejectedValueOnce({ code: 'timeout' })
  await expect(adapter.recognize('en-US', controller.signal)).rejects.toMatchObject({ code: 'timeout' })
  await adapter.stop()
  expect(input.stop).toHaveBeenCalledTimes(1)
  expect(output.stop).toHaveBeenCalledTimes(1)
  input.recognize.mockImplementationOnce(() => new Promise(() => {}))
  const turn = adapter.recognize('en-US', controller.signal)
  controller.abort()
  await expect(turn).rejects.toMatchObject({ code: 'cancelled' })
  await adapter.stop()
  expect(input.stop).toHaveBeenCalledTimes(2)
  expect(output.stop).toHaveBeenCalledTimes(2)
})
