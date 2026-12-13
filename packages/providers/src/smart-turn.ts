/**
 * Pipecat Smart Turn v3 本地 ONNX 语义轮次结束判断（End-of-Turn Detection）。
 *
 * 严格对齐 HuggingFace WhisperFeatureExtractor(chunk_length=8, sampling_rate=16000,
 * feature_size=80, n_fft=400, hop_length=160, do_normalize=True) 与 Pipecat LocalSmartTurnAnalyzerV3：
 * - 取最近 8 秒 16 kHz 单声道音频，不足 8 秒在左侧补 0；
 * - 对 8 秒波形做零均值单位方差归一化（zero_mean_unit_var_norm）；
 * - 400 点中心反射填充 STFT（hop=160，周期 Hann 窗）+ 80-bin Slaney Mel 滤波器组；
 * - log10 + 8 dB 动态范围裁剪 + `(x + 4) / 4` 缩放，产出 `[1, 80, 800]` float32 特征；
 * - 送入 `smart-turn-v3.2-cpu.onnx` 输出 `[0, 1]` 完结概率（已过 sigmoid，勿二次 sigmoid）。
 */

const SAMPLE_RATE = 16000;
const MAX_SECONDS = 8;
export const SMART_TURN_MAX_SAMPLES = SAMPLE_RATE * MAX_SECONDS; // 128000
const N_FFT = 400;
const HOP_LENGTH = 160;
const N_MELS = 80;
const N_FRAMES = SMART_TURN_MAX_SAMPLES / HOP_LENGTH; // 800
const N_FREQ_BINS = N_FFT / 2 + 1; // 201
const PAD = N_FFT / 2; // 200

// ---- Whisper Slaney Mel 滤波器组与 400 点 FFT 预计算表 ----

function hzToMelSlaney(hz: number): number {
  const fSp = 200.0 / 3.0;
  const minLogHz = 1000.0;
  const minLogMel = minLogHz / fSp; // 15.0
  const logStep = Math.log(6.4) / 27.0;
  return hz >= minLogHz ? minLogMel + Math.log(hz / minLogHz) / logStep : hz / fSp;
}

function melToHzSlaney(mel: number): number {
  const fSp = 200.0 / 3.0;
  const minLogHz = 1000.0;
  const minLogMel = minLogHz / fSp;
  const logStep = Math.log(6.4) / 27.0;
  return mel >= minLogMel ? minLogHz * Math.exp(logStep * (mel - minLogMel)) : mel * fSp;
}

/** 生成 80 x 201 的 Slaney 归一化 Mel 滤波器矩阵（行主序），以及每行非零区间加速矩阵乘。 */
interface MelFilterBank {
  weights: Float32Array;
  startBin: Int32Array;
  endBin: Int32Array;
}

function createWhisperMelFilterBank(): MelFilterBank {
  const melMin = hzToMelSlaney(0);
  const melMax = hzToMelSlaney(SAMPLE_RATE / 2);
  const filterFreqs = new Float64Array(N_MELS + 2);
  for (let i = 0; i < N_MELS + 2; i += 1) {
    const mel = melMin + ((melMax - melMin) * i) / (N_MELS + 1);
    filterFreqs[i] = melToHzSlaney(mel);
  }
  const fftFreqs = new Float64Array(N_FREQ_BINS);
  for (let k = 0; k < N_FREQ_BINS; k += 1) {
    fftFreqs[k] = (k * (SAMPLE_RATE / 2)) / (N_FFT / 2);
  }

  const weights = new Float32Array(N_MELS * N_FREQ_BINS);
  const startBin = new Int32Array(N_MELS);
  const endBin = new Int32Array(N_MELS);

  for (let m = 0; m < N_MELS; m += 1) {
    const fLeft = filterFreqs[m];
    const fCenter = filterFreqs[m + 1];
    const fRight = filterFreqs[m + 2];
    const enorm = 2.0 / (fRight - fLeft);
    let first = N_FREQ_BINS;
    let last = 0;
    for (let k = 0; k < N_FREQ_BINS; k += 1) {
      const f = fftFreqs[k];
      const lower = (f - fLeft) / (fCenter - fLeft);
      const upper = (fRight - f) / (fRight - fCenter);
      const w = Math.max(0, Math.min(lower, upper)) * enorm;
      weights[m * N_FREQ_BINS + k] = w;
      if (w > 0) {
        if (k < first) first = k;
        last = k + 1;
      }
    }
    startBin[m] = first;
    endBin[m] = last;
  }
  return { weights, startBin, endBin };
}

function createPeriodicHannWindow(length: number): Float64Array {
  const win = new Float64Array(length);
  for (let n = 0; n < length; n += 1) {
    win[n] = 0.5 * (1 - Math.cos((2 * Math.PI * n) / length));
  }
  return win;
}

/**
 * 精确 400 点实数 DFT 功率谱（N = 25 * 16 Cooley-Tukey 分解），
 * 输出前 201 个频率分量的功率 `|X[k]|^2`，与 `torch.stft(..., n_fft=400).abs() ** 2` 精度一致。
 */
function createFft400Power() {
  const N1 = 25;
  const N2 = 16;

  // 16 点基-2 位反转表与旋转因子
  const bitRev16 = new Int32Array([0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15]);
  const w16Cos = new Float64Array(8);
  const w16Sin = new Float64Array(8);
  for (let k = 0; k < 8; k += 1) {
    const angle = (-2 * Math.PI * k) / N2;
    w16Cos[k] = Math.cos(angle);
    w16Sin[k] = Math.sin(angle);
  }

  // 400 点组合旋转因子 W_400^(n1 * k2)
  const twCos = new Float64Array(N1 * N2);
  const twSin = new Float64Array(N1 * N2);
  for (let n1 = 0; n1 < N1; n1 += 1) {
    for (let k2 = 0; k2 < N2; k2 += 1) {
      const angle = (-2 * Math.PI * n1 * k2) / N_FFT;
      twCos[n1 * N2 + k2] = Math.cos(angle);
      twSin[n1 * N2 + k2] = Math.sin(angle);
    }
  }

  // 25 点 DFT 旋转因子 W_25^(n1 * k1)
  const w25Cos = new Float64Array(N1 * N1);
  const w25Sin = new Float64Array(N1 * N1);
  for (let k1 = 0; k1 < N1; k1 += 1) {
    for (let n1 = 0; n1 < N1; n1 += 1) {
      const angle = (-2 * Math.PI * n1 * k1) / N1;
      w25Cos[k1 * N1 + n1] = Math.cos(angle);
      w25Sin[k1 * N1 + n1] = Math.sin(angle);
    }
  }

  // 复用工作缓冲区，避免 800 帧循环里频繁分配
  const stageRe = new Float64Array(N1 * N2);
  const stageIm = new Float64Array(N1 * N2);
  const r16 = new Float64Array(N2);
  const i16 = new Float64Array(N2);

  return function computePowerSpectrum(frame: Float64Array, outPower: Float64Array): void {
    // 1. 对每个 n1 ∈ [0, 24] 做 16 点基-2 FFT（输入为实数 frame[n2 * 25 + n1]）
    for (let n1 = 0; n1 < N1; n1 += 1) {
      for (let j = 0; j < N2; j += 1) {
        r16[j] = frame[bitRev16[j] * N1 + n1];
        i16[j] = 0;
      }
      for (let size = 2; size <= N2; size <<= 1) {
        const half = size >> 1;
        const step = N2 / size;
        for (let start = 0; start < N2; start += size) {
          for (let j = 0; j < half; j += 1) {
            const idx = j * step;
            const wr = w16Cos[idx];
            const wi = w16Sin[idx];
            const even = start + j;
            const odd = even + half;
            const tr = wr * r16[odd] - wi * i16[odd];
            const ti = wr * i16[odd] + wi * r16[odd];
            r16[odd] = r16[even] - tr;
            i16[odd] = i16[even] - ti;
            r16[even] += tr;
            i16[even] += ti;
          }
        }
      }
      // 2. 乘以旋转因子 W_400^(n1 * k2)，按 [k2][n1] 转置存放便于后续访存局部性
      const twBase = n1 * N2;
      for (let k2 = 0; k2 < N2; k2 += 1) {
        const wr = twCos[twBase + k2];
        const wi = twSin[twBase + k2];
        const re = r16[k2];
        const im = i16[k2];
        const dst = k2 * N1 + n1;
        stageRe[dst] = re * wr - im * wi;
        stageIm[dst] = re * wi + im * wr;
      }
    }

    // 3. 对每个 k2 ∈ [0, 15] 做 25 点 DFT，只算 k = k1 * 16 + k2 <= 200
    for (let k2 = 0; k2 < N2; k2 += 1) {
      const sBase = k2 * N1;
      for (let k1 = 0; k1 < N1; k1 += 1) {
        const k = k1 * N2 + k2;
        if (k >= N_FREQ_BINS) break;
        const wBase = k1 * N1;
        let sumRe = 0;
        let sumIm = 0;
        for (let n1 = 0; n1 < N1; n1 += 1) {
          const sr = stageRe[sBase + n1];
          const si = stageIm[sBase + n1];
          const wr = w25Cos[wBase + n1];
          const wi = w25Sin[wBase + n1];
          sumRe += sr * wr - si * wi;
          sumIm += sr * wi + si * wr;
        }
        outPower[k] = sumRe * sumRe + sumIm * sumIm;
      }
    }
  };
}

let cachedMelBank: MelFilterBank | undefined;
let cachedHann: Float64Array | undefined;
let cachedFft400: ((frame: Float64Array, outPower: Float64Array) => void) | undefined;

function getExtractorTables() {
  cachedMelBank ??= createWhisperMelFilterBank();
  cachedHann ??= createPeriodicHannWindow(N_FFT);
  cachedFft400 ??= createFft400Power();
  return { melBank: cachedMelBank, hann: cachedHann, fft400: cachedFft400 };
}

/** 将 16-bit LE PCM（Uint8Array / Int16Array）或已归一化 Float32Array 转为 float32 波形。 */
export function pcmToFloat32(pcm: Uint8Array | Int16Array | Float32Array): Float32Array {
  if (pcm instanceof Float32Array) return pcm;
  if (pcm instanceof Int16Array) {
    const out = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i += 1) out[i] = pcm[i] / 32768;
    return out;
  }
  const count = Math.floor(pcm.byteLength / 2);
  const view = new DataView(pcm.buffer, pcm.byteOffset, count * 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

/**
 * 截取最近 8 秒波形，不足 8 秒在左侧补 0（对齐 Pipecat `truncate_audio_to_last_n_seconds`）。
 */
export function padOrTruncateTo8s(samples: Float32Array): Float32Array {
  const out = new Float32Array(SMART_TURN_MAX_SAMPLES);
  if (samples.length >= SMART_TURN_MAX_SAMPLES) {
    out.set(samples.subarray(samples.length - SMART_TURN_MAX_SAMPLES));
  } else if (samples.length > 0) {
    out.set(samples, SMART_TURN_MAX_SAMPLES - samples.length);
  }
  return out;
}

/**
 * 提取 Smart Turn v3 所需的 Whisper Log-Mel 特征 `[80, 800]`（float32 行主序）。
 *
 * 包含 `do_normalize=True`（零均值单位方差归一化）与 Whisper log-mel 缩放。
 */
export function extractWhisperLogMel(
  pcm: Uint8Array | Int16Array | Float32Array,
  options: { normalize?: boolean } = {},
): Float32Array {
  const normalize = options.normalize ?? true;
  const { melBank, hann, fft400 } = getExtractorTables();

  const audio = padOrTruncateTo8s(pcmToFloat32(pcm));

  // WhisperFeatureExtractor(..., do_normalize=True): 对 8 秒数组做零均值单位方差归一化
  if (normalize) {
    let sum = 0;
    for (let i = 0; i < audio.length; i += 1) sum += audio[i];
    const mean = sum / audio.length;
    let sqSum = 0;
    for (let i = 0; i < audio.length; i += 1) {
      const d = audio[i] - mean;
      sqSum += d * d;
    }
    const invStd = 1 / Math.sqrt(sqSum / audio.length + 1e-7);
    for (let i = 0; i < audio.length; i += 1) {
      audio[i] = (audio[i] - mean) * invStd;
    }
  }

  // center=True, pad_mode="reflect": 左右各反射填充 PAD = 200 个采样点
  const padded = new Float64Array(SMART_TURN_MAX_SAMPLES + 2 * PAD);
  for (let i = 0; i < PAD; i += 1) {
    padded[PAD - 1 - i] = audio[i + 1];
    padded[PAD + SMART_TURN_MAX_SAMPLES + i] = audio[SMART_TURN_MAX_SAMPLES - 2 - i];
  }
  for (let i = 0; i < SMART_TURN_MAX_SAMPLES; i += 1) {
    padded[PAD + i] = audio[i];
  }

  const features = new Float32Array(N_MELS * N_FRAMES);
  const frameBuf = new Float64Array(N_FFT);
  const powerBuf = new Float64Array(N_FREQ_BINS);
  let globalMax = -Infinity;

  for (let t = 0; t < N_FRAMES; t += 1) {
    const start = t * HOP_LENGTH;
    for (let n = 0; n < N_FFT; n += 1) {
      frameBuf[n] = padded[start + n] * hann[n];
    }
    fft400(frameBuf, powerBuf);

    for (let m = 0; m < N_MELS; m += 1) {
      const wBase = m * N_FREQ_BINS;
      const bStart = melBank.startBin[m];
      const bEnd = melBank.endBin[m];
      let melEnergy = 0;
      for (let k = bStart; k < bEnd; k += 1) {
        melEnergy += melBank.weights[wBase + k] * powerBuf[k];
      }
      const logVal = Math.log10(melEnergy > 1e-10 ? melEnergy : 1e-10);
      if (logVal > globalMax) globalMax = logVal;
      features[m * N_FRAMES + t] = logVal;
    }
  }

  const floor = globalMax - 8.0;
  for (let i = 0; i < features.length; i += 1) {
    const clamped = features[i] < floor ? floor : features[i];
    features[i] = (clamped + 4.0) / 4.0;
  }

  return features;
}

export interface SmartTurnPrediction {
  /** 是否认为当前用户轮次已经说完。 */
  complete: boolean;
  /** 模型给出的完结概率，范围 [0, 1]。 */
  probability: number;
  /** 本次特征提取 + 推理耗时（ms）。 */
  inferenceMs: number;
}

export interface SmartTurnAnalyzer {
  predict(pcm16k: Uint8Array | Int16Array | Float32Array): Promise<SmartTurnPrediction>;
  close?(): Promise<void>;
}

export interface OnnxSmartTurnOptions {
  modelPath: string;
  /** 判定为“已说完”的概率阈值，默认 0.5。 */
  threshold?: number;
  /** ONNX Runtime CPU 线程数，默认 1（低抖动、不抢占事件循环）。 */
  intraOpNumThreads?: number;
}

interface OrtSessionLike {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: ArrayLike<number> }>>;
  release?(): Promise<void>;
}

interface OrtModuleLike {
  InferenceSession: {
    create(path: string, options?: Record<string, unknown>): Promise<OrtSessionLike>;
  };
  Tensor: new (type: string, data: Float32Array | BigInt64Array, dims: readonly number[]) => unknown;
}

/**
 * 创建基于 `onnxruntime-node` 的 Pipecat Smart Turn v3 本地分析器。
 */
export async function createSmartTurnAnalyzer(options: OnnxSmartTurnOptions): Promise<SmartTurnAnalyzer> {
  const { modelPath, threshold = 0.5, intraOpNumThreads = 1 } = options;
  const ort = (await import("onnxruntime-node")) as unknown as OrtModuleLike;
  const session = await ort.InferenceSession.create(modelPath, {
    executionProviders: ["cpu"],
    intraOpNumThreads,
    interOpNumThreads: 1,
    logSeverityLevel: 3,
  });
  const inputName = session.inputNames[0] ?? "input_features";
  const outputName = session.outputNames[0] ?? "logits";

  return {
    async predict(pcm16k) {
      const started = performance.now();
      const features = extractWhisperLogMel(pcm16k);
      const inputTensor = new ort.Tensor("float32", features, [1, N_MELS, N_FRAMES]);
      const outputs = await session.run({ [inputName]: inputTensor });
      const out = outputs[outputName] ?? Object.values(outputs)[0];
      const raw = Number(out?.data?.[0] ?? 0);
      const probability = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
      return {
        complete: probability >= threshold,
        probability,
        inferenceMs: performance.now() - started,
      };
    },
    async close() {
      await session.release?.();
    },
  };
}
