import { createPlaybackQueue } from "./lib/playback.js";

class VoicePlayback extends AudioWorkletProcessor {
  constructor() {
    super();
    this.snapshotAfter = 0;
    this.port.onmessage = ({ data }) => {
      if (data.type === "configure") {
        this.queue = createPlaybackQueue({
          sampleRate,
          epoch: data.epoch,
          outputRate: data.outputRate,
          onReport: (report) => this.port.postMessage({ type: "playback", ...report }),
        });
      } else if (this.queue) {
        switch (data.type) {
          case "audio": this.queue.push(data); break;
          case "output.start": this.queue.start(data); break;
          case "output.end": this.queue.end(data); break;
          case "flush": this.queue.flush(data.epoch); break;
          case "duck": this.queue.duck(data.on); break;
        }
      }
      if (data.type !== "audio") this.snapshot();
    };
  }

  snapshot() {
    if (this.queue) this.port.postMessage({ type: "snapshot", ...this.queue.snapshot() });
    this.snapshotAfter = 0.05 * sampleRate;
  }

  process(_inputs, outputs) {
    const samples = outputs[0][0];
    this.queue?.render(samples);
    this.snapshotAfter -= samples.length;
    if (this.snapshotAfter <= 0 && this.queue) this.snapshot();
    return true;
  }
}

registerProcessor("voice-playback", VoicePlayback);
