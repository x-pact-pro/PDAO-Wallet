// Resample the native device rate to mono 16 kHz for Nova Sonic. Average
// samples when downsampling; hold each sample when upsampling (e.g. 8 kHz).
// The accumulator continues across render quanta, including at 44.1 kHz.
class LiveVoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.phase = 0
    this.sum = 0
    this.count = 0
    this.frame = new Int16Array(512)
    this.offset = 0
  }

  process(inputs) {
    const channel = inputs[0]?.[0]
    if (!channel) return true
    for (const sample of channel) {
      this.sum += sample
      this.count++
      this.phase += 16000
      if (this.phase < sampleRate) continue
      const value = Math.min(1, Math.max(-1, this.sum / this.count))
      this.count = 0
      this.sum = 0
      while (this.phase >= sampleRate) {
        this.phase -= sampleRate
        this.frame[this.offset++] = Math.round(value * (value < 0 ? 32768 : 32767))
        if (this.offset === this.frame.length) {
          this.port.postMessage(this.frame.buffer, [this.frame.buffer])
          this.frame = new Int16Array(512)
          this.offset = 0
        }
      }
    }
    return true
  }
}

registerProcessor('pdao-live-voice', LiveVoiceCapture)
