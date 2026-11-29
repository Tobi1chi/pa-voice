const radius = 24;
const phases = 96;
const ringSize = 128;

export function createResampler(inputRate, outputRate) {
  if (inputRate === outputRate) {
    return {
      process(samples, emit) { for (const sample of samples) emit(sample); },
      reset() {},
    };
  }

  const cutoff = 0.45 * Math.min(1, outputRate / inputRate);
  const taps = Array.from({ length: phases }, (_, phase) => {
    const coefficients = new Float32Array(2 * radius + 1);
    let sum = 0;
    for (let tap = -radius; tap <= radius; tap++) {
      const x = tap - phase / phases;
      if (Math.abs(x) > radius) continue;
      const angle = 2 * Math.PI * cutoff * x;
      const sinc = x === 0 ? 2 * cutoff : Math.sin(angle) / (Math.PI * x);
      const window = 0.42 + 0.5 * Math.cos(Math.PI * x / radius) + 0.08 * Math.cos(2 * Math.PI * x / radius);
      coefficients[tap + radius] = sinc * window;
      sum += sinc * window;
    }
    return coefficients.map((coefficient) => coefficient / sum);
  });

  const ring = new Float32Array(ringSize);
  let inputIndex = 0;
  let centre = 0;
  let remainder = 0;

  return {
    process(samples, emit) {
      for (const sample of samples) {
        ring[inputIndex % ringSize] = sample;
        while (centre + radius <= inputIndex) {
          const phase = Math.floor(remainder * phases / outputRate);
          const coefficients = taps[phase];
          let filtered = 0;
          for (let tap = -radius; tap <= radius; tap++) {
            const index = centre + tap;
            if (index >= 0) filtered += ring[index % ringSize] * coefficients[tap + radius];
          }
          emit(filtered);
          remainder += inputRate;
          centre += Math.floor(remainder / outputRate);
          remainder %= outputRate;
        }
        inputIndex++;
      }
    },
    reset() {
      ring.fill(0);
      inputIndex = 0;
      centre = 0;
      remainder = 0;
    },
  };
}
