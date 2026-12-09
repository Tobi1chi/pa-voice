export function createPlaybackQueue({ sampleRate, outputRate, epoch = 0, onReport, bufferMs = 60 }) {
  // Use integer positions so resampling cannot leave a fraction in an empty queue.
  // A source sample spans sampleRate ticks and each rendered sample advances outputRate ticks.
  const ticksPerMs = sampleRate * outputRate / 1000;
  const bufferTicks = bufferMs * ticksPerMs;
  const reportInterval = Math.round(sampleRate / 10);
  const fadeSamples = Math.max(1, Math.round(sampleRate * 0.005));
  const gainStep = 0.8 / Math.max(1, Math.round(sampleRate * 0.02));
  const outputs = new Map();
  const completed = new Set();
  let queue = [];
  let gain = 1;
  let targetGain = 1;
  let lastSample = 0;
  let fadeFrom = 0;
  let fadeRemaining = 0;
  let untilReport = reportInterval;

  function outputFor(frame) {
    if (frame.epoch !== epoch || completed.has(frame.outputId)) return null;
    if (!outputs.has(frame.outputId)) {
      const output = {
        id: frame.outputId, chunks: [], positionTicks: 0, remainingTicks: 0, playedTicks: 0,
        ready: false, end: false, seq: -1,
      };
      outputs.set(frame.outputId, output);
      queue.push(output);
    }
    return outputs.get(frame.outputId);
  }

  function report(output, ended) {
    onReport({ epoch, outputId: output.id, playedMs: output.playedTicks / ticksPerMs, ended });
    untilReport = reportInterval;
  }

  function finish(output) {
    queue.shift();
    outputs.delete(output.id);
    completed.add(output.id);
    report(output, true);
  }

  function sample(output) {
    const chunk = output.chunks[0];
    const position = output.positionTicks / sampleRate;
    const index = Math.floor(position);
    const left = chunk[index];
    const right = chunk[index + 1] ?? output.chunks[1]?.[0] ?? left;
    const value = left + (right - left) * (position - index);
    const consumed = Math.min(outputRate, output.remainingTicks);
    output.playedTicks += consumed;
    output.remainingTicks -= consumed;
    output.positionTicks += consumed;
    while (output.chunks.length && output.positionTicks >= output.chunks[0].length * sampleRate) {
      output.positionTicks -= output.chunks.shift().length * sampleRate;
    }
    return value;
  }

  return {
    start(frame) {
      outputFor(frame);
    },
    push(frame) {
      const output = outputFor(frame);
      if (!output || frame.seq <= output.seq || !frame.pcm.byteLength) return;
      const view = new DataView(frame.pcm.buffer, frame.pcm.byteOffset, frame.pcm.byteLength);
      const samples = new Float32Array(view.byteLength / 2);
      for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
      output.seq = frame.seq;
      output.chunks.push(samples);
      output.remainingTicks += samples.length * sampleRate;
    },
    end(frame) {
      const output = outputFor(frame);
      if (output) output.end = true;
    },
    flush(nextEpoch) {
      if (nextEpoch < epoch) return;
      const current = queue[0];
      if (current) report(current, current.end && current.remainingTicks === 0);
      fadeFrom = lastSample;
      fadeRemaining = fadeSamples;
      outputs.clear();
      queue = [];
      if (nextEpoch !== epoch) completed.clear();
      epoch = nextEpoch;
    },
    duck(on) {
      targetGain = on ? 0.2 : 1;
    },
    render(samples) {
      for (let i = 0; i < samples.length; i++) {
        gain += Math.sign(targetGain - gain) * Math.min(gainStep, Math.abs(targetGain - gain));
        if (fadeRemaining) {
          lastSample = fadeFrom * --fadeRemaining / fadeSamples;
          samples[i] = lastSample;
          continue;
        }
        while (queue[0]?.end && queue[0].remainingTicks === 0) finish(queue[0]);
        const output = queue[0];
        let value = 0;
        if (output) {
          if (output.end || output.remainingTicks >= bufferTicks) output.ready = true;
          if (output.ready && output.remainingTicks > 0) {
            value = sample(output);
            if (output.remainingTicks === 0) {
              if (output.end) finish(output);
              else output.ready = false;
            }
          }
          if (outputs.has(output.id) && --untilReport <= 0) report(output, false);
        }
        lastSample = value * gain;
        samples[i] = lastSample;
      }
    },
    snapshot() {
      const current = queue[0];
      return {
        epoch,
        outputId: current?.id ?? null,
        playing: Boolean(current?.ready && current.remainingTicks > 0),
        queueMs: queue.reduce((sum, output) => sum + output.remainingTicks, 0) / ticksPerMs,
      };
    },
  };
}
