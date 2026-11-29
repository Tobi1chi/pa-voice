import { createResampler } from "./lib/resampler.js";
import { createSpeechDetector } from "./lib/speech.js";

class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.detector = createSpeechDetector();
    this.enabled = false;
    this.port.onmessage = ({ data }) => {
      if (data.type === "configure") {
        this.resampler = createResampler(sampleRate, data.inputRate);
        this.frameBytes = Math.round(data.inputRate * 0.02) * 2;
      } else if (data.type === "enable") {
        if (this.enabled === data.enabled) return;
        this.enabled = data.enabled;
      }
      this.detector.reset();
      this.resampler?.reset();
      this.offset = 0;
      this.power = 0;
      if (this.frameBytes) this.frame = new DataView(new ArrayBuffer(this.frameBytes));
    };
    this.write = (sample) => {
      const clamped = Math.max(-1, Math.min(1, sample));
      this.frame.setInt16(this.offset, Math.round(clamped * (clamped < 0 ? 32768 : 32767)), true);
      this.offset += 2;
      this.power += clamped * clamped;
      if (this.offset === this.frameBytes) {
        const rms = Math.sqrt(this.power / (this.frameBytes / 2));
        const speaking = this.detector.update(rms);
        const pcm = this.frame.buffer;
        this.port.postMessage({ pcm, rms, speaking }, [pcm]);
        this.frame = new DataView(new ArrayBuffer(this.frameBytes));
        this.offset = 0;
        this.power = 0;
      }
    };
  }

  process(inputs, outputs) {
    if (this.enabled && this.resampler) {
      this.resampler.process(inputs[0][0] ?? outputs[0][0], this.write);
    }
    return true;
  }
}

registerProcessor("voice-capture", VoiceCapture);
