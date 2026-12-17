/**
 * Silero VAD v5 本地 ONNX 语音端点检测 + 可选 Smart Turn v3 语义收句协同器。
 *
 * - Silero VAD v5（16 kHz）：每帧 512 采样点（32 ms）+ 前一帧尾部 64 采样点上下文 = `[1, 576]`，
 *   维护 LSTM 隐藏状态 `state [2, 1, 128]`，输出当前帧人声概率 `[0, 1]`。
 * - 状态机（`idle -> candidate -> speech`）：
 *   - 滞回判定：`threshold`（默认 0.5）开口，`negThreshold`（默认 0.35）持续；
 *   - PA 播放时启用更严格的 `bargeInThreshold` / `bargeInStartMs`，抑制回声与杂音误打断；
 *   - 句首保留 `preRollMs`（默认 300 ms）防吃字；
 *   - 若挂接了 `SmartTurnAnalyzer`：停顿达到 `smartTurnSilenceMs`（默认 256 ms）即调用 Smart Turn 判断，
 *     若模型判定“已说完”则立即收句（低延迟）；若判定“未说完”则继续等待，直到用户续说或达到
 *     `maxIncompleteSilenceMs`（默认 2500 ms）兜底收句。
 */

import type { SmartTurnAnalyzer, SmartTurnPrediction } from "./smart-turn.ts";
import type { VadEvent } from "./vad.ts";

const SAMPLE_RATE = 16000;
export const SILERO_FRAME_SAMPLES = 512; // 32 ms @ 16 kHz
const SILERO_CONTEXT_SAMPLES = 64;
const SILERO_FRAME_MS = (SILERO_FRAME_SAMPLES * 1000) / SAMPLE_RATE; // 32 ms
const SILERO_FRAME_BYTES = SILERO_FRAME_SAMPLES * 2; // 1024 bytes

export interface SileroFrameScorer {
  score(frame512: Float32Array): Promise<number>;
  reset(): void;
  close?(): Promise<void>;
}

export interface SileroVadEventDetails {
  /** 若由 Smart Turn 触发收句，记录当时的预测结果。 */
  smartTurn?: SmartTurnPrediction;
}

export type SileroVadEvent =
  | { type: "start" }
  | (Extract<VadEvent, { type: "end" }> & SileroVadEventDetails);

export interface SileroVadOptions {
  /** 人声开口概率阈值，默认 0.5。 */
  threshold?: number;
  /** 持续说话概率阈值（滞回下限），默认 max(0.1, threshold - 0.15)。 */
  negThreshold?: number;
  /** PA 播放时的开口概率阈值，默认 0.65。 */
  bargeInThreshold?: number;
  /** 平时连续有声多少毫秒确认开口，默认 96（3 帧）。 */
  startMs?: number;
  /** PA 播放时连续有声多少毫秒确认打断，默认 256（8 帧）。 */
  bargeInStartMs?: number;
  /** 候选阶段允许的短暂静音，默认 160 ms。 */
  candidateGapMs?: number;
  /** 未开启 Smart Turn 时的句尾静音收句时长，默认 700 ms。 */
  hangoverMs?: number;
  /** 开启 Smart Turn 时，停顿多久触发一次语义完结检测，默认 256 ms（8 帧）。 */
  smartTurnSilenceMs?: number;
  /** Smart Turn 判定“未说完”时，最多继续等待的静音时长，默认 2500 ms。 */
  maxIncompleteSilenceMs?: number;
  /** 开口前保留的句首缓冲，默认 300 ms。 */
  preRollMs?: number;
  /** 整句有声部分低于此值丢弃，默认 160 ms。 */
  minSpeechMs?: number;
  /** 单句最长时长，超过强制收句，默认 20000 ms。 */
  maxUtteranceMs?: number;
  /** 可选 Smart Turn 分析器；提供后自动启用语义收句。 */
  smartTurn?: SmartTurnAnalyzer;
  /** Smart Turn 推理超时，默认 1500 ms；超时后降级按 hangoverMs 收句。 */
  smartTurnTimeoutMs?: number;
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
 * 创建 Silero VAD v5 的本地 ONNX 帧评分器（`silero_vad.onnx`）。
 */
export async function createSileroOnnxScorer(options: {
  modelPath: string;
  intraOpNumThreads?: number;
}): Promise<SileroFrameScorer> {
  const { modelPath, intraOpNumThreads = 1 } = options;
  const ort = (await import("onnxruntime-node")) as unknown as OrtModuleLike;
  const session = await ort.InferenceSession.create(modelPath, {
    executionProviders: ["cpu"],
    intraOpNumThreads,
    interOpNumThreads: 1,
    logSeverityLevel: 3,
  });

  const hasSingleState = session.inputNames.includes("state");
  const srTensor = new ort.Tensor("int64", BigInt64Array.from([BigInt(SAMPLE_RATE)]), [1]);
  const inputBuf = new Float32Array(SILERO_CONTEXT_SAMPLES + SILERO_FRAME_SAMPLES);
  let state = new Float32Array(2 * 1 * 128);
  let hState = new Float32Array(2 * 1 * 64);
  let cState = new Float32Array(2 * 1 * 64);
  const context = new Float32Array(SILERO_CONTEXT_SAMPLES);

  return {
    async score(frame512: Float32Array): Promise<number> {
      if (hasSingleState) {
        // Silero VAD v5: input [1, 576] (64 context + 512 frame), state [2, 1, 128], sr [1]
        inputBuf.set(context, 0);
        inputBuf.set(frame512, SILERO_CONTEXT_SAMPLES);
        context.set(frame512.subarray(SILERO_FRAME_SAMPLES - SILERO_CONTEXT_SAMPLES));
        const outputs = await session.run({
          input: new ort.Tensor("float32", inputBuf, [1, SILERO_CONTEXT_SAMPLES + SILERO_FRAME_SAMPLES]),
          state: new ort.Tensor("float32", state, [2, 1, 128]),
          sr: srTensor,
        });
        const nextState = outputs.stateN?.data ?? outputs[session.outputNames[1]]?.data;
        if (nextState && nextState.length === state.length) {
          state = Float32Array.from(nextState);
        }
        const prob = Number(outputs.output?.data?.[0] ?? outputs[session.outputNames[0]]?.data?.[0] ?? 0);
        return Number.isFinite(prob) ? Math.max(0, Math.min(1, prob)) : 0;
      }

      // 兼容 Silero VAD v4: input [1, 512], h [2, 1, 64], c [2, 1, 64], sr [1]
      const outputs = await session.run({
        input: new ort.Tensor("float32", frame512, [1, SILERO_FRAME_SAMPLES]),
        h: new ort.Tensor("float32", hState, [2, 1, 64]),
        c: new ort.Tensor("float32", cState, [2, 1, 64]),
        sr: srTensor,
      });
      if (outputs.hn?.data) hState = Float32Array.from(outputs.hn.data);
      if (outputs.cn?.data) cState = Float32Array.from(outputs.cn.data);
      const prob = Number(outputs.output?.data?.[0] ?? 0);
      return Number.isFinite(prob) ? Math.max(0, Math.min(1, prob)) : 0;
    },
    reset() {
      state.fill(0);
      hState.fill(0);
      cState.fill(0);
      context.fill(0);
    },
    async close() {
      await session.release?.();
    },
  };
}

function pcmFrameToFloat32(frame: Buffer): Float32Array {
  const out = new Float32Array(SILERO_FRAME_SAMPLES);
  const view = new DataView(frame.buffer, frame.byteOffset, SILERO_FRAME_BYTES);
  for (let i = 0; i < SILERO_FRAME_SAMPLES; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

export class SileroVad {
  readonly options: Required<Omit<SileroVadOptions, "smartTurn">> & { smartTurn?: SmartTurnAnalyzer };
  private readonly scorer: SileroFrameScorer;
  private remainder: Buffer = Buffer.alloc(0);
  private preRoll: Buffer[] = [];
  private state: "idle" | "candidate" | "speech" = "idle";
  private frames: Buffer[] = [];
  private voicedMs = 0;
  private gapMs = 0;
  private silenceMs = 0;
  /** 本段静音期间是否已经调用过 Smart Turn 且判定为未说完（避免每 32 ms 重复推理）。 */
  private smartTurnDeferred = false;
  /** 本段静音期间 Smart Turn 是否出错/超时，若是则降级回 hangoverMs。 */
  private smartTurnFailed = false;
  private lastProb = 0;

  constructor(scorer: SileroFrameScorer, options: SileroVadOptions = {}) {
    this.scorer = scorer;
    const threshold = options.threshold ?? 0.5;
    this.options = {
      threshold,
      negThreshold: options.negThreshold ?? Math.max(0.1, threshold - 0.15),
      bargeInThreshold: options.bargeInThreshold ?? Math.min(0.95, Math.max(threshold + 0.15, 0.65)),
      startMs: options.startMs ?? 96,
      bargeInStartMs: options.bargeInStartMs ?? 256,
      candidateGapMs: options.candidateGapMs ?? 160,
      hangoverMs: options.hangoverMs ?? 700,
      smartTurnSilenceMs: options.smartTurnSilenceMs ?? 256,
      maxIncompleteSilenceMs: options.maxIncompleteSilenceMs ?? 2500,
      preRollMs: options.preRollMs ?? 300,
      minSpeechMs: options.minSpeechMs ?? 160,
      maxUtteranceMs: options.maxUtteranceMs ?? 20_000,
      smartTurn: options.smartTurn,
      smartTurnTimeoutMs: options.smartTurnTimeoutMs ?? 1500,
    };
  }

  get speaking(): boolean {
    return this.state === "speech";
  }

  get lastProbability(): number {
    return this.lastProb;
  }

  get currentMs(): number {
    return this.state === "speech" ? this.frames.length * SILERO_FRAME_MS : 0;
  }

  get hasMinimumSpeech(): boolean {
    return this.state === "speech" && this.voicedMs >= this.options.minSpeechMs;
  }

  currentAudio(): Buffer {
    return this.state === "speech" ? Buffer.concat(this.frames) : Buffer.alloc(0);
  }

  reset(): void {
    this.remainder = Buffer.alloc(0);
    this.preRoll = [];
    this.state = "idle";
    this.frames = [];
    this.voicedMs = 0;
    this.gapMs = 0;
    this.silenceMs = 0;
    this.smartTurnDeferred = false;
    this.smartTurnFailed = false;
    this.lastProb = 0;
    this.scorer.reset();
  }

  async close(): Promise<void> {
    await this.scorer.close?.();
  }

  async push(pcm: Uint8Array, assistantPlaying = false): Promise<SileroVadEvent[]> {
    const events: SileroVadEvent[] = [];
    const data = this.remainder.length ? Buffer.concat([this.remainder, Buffer.from(pcm)]) : Buffer.from(pcm);
    let offset = 0;
    for (; offset + SILERO_FRAME_BYTES <= data.length; offset += SILERO_FRAME_BYTES) {
      const frame = Buffer.from(data.subarray(offset, offset + SILERO_FRAME_BYTES));
      const event = await this.step(frame, assistantPlaying);
      if (event) events.push(event);
    }
    this.remainder = Buffer.from(data.subarray(offset));
    return events;
  }

  private rememberPreRoll(frame: Buffer): void {
    this.preRoll.push(frame);
    const maxFrames = Math.max(0, Math.round(this.options.preRollMs / SILERO_FRAME_MS));
    while (this.preRoll.length > maxFrames) this.preRoll.shift();
  }

  private async evaluateSmartTurn(pcm: Buffer): Promise<SmartTurnPrediction | undefined> {
    const analyzer = this.options.smartTurn;
    if (!analyzer) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("smart-turn timeout")), this.options.smartTurnTimeoutMs);
        timer.unref?.();
      });
      return await Promise.race([analyzer.predict(pcm), timeout]);
    } catch {
      this.smartTurnFailed = true;
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private finalizeUtterance(smartTurn?: SmartTurnPrediction): SileroVadEvent {
    const pcm = Buffer.concat(this.frames);
    const voicedMs = this.voicedMs;
    const durationMs = this.frames.length * SILERO_FRAME_MS;
    const accepted = voicedMs >= this.options.minSpeechMs;
    this.state = "idle";
    this.frames = [];
    this.voicedMs = 0;
    this.gapMs = 0;
    this.silenceMs = 0;
    this.smartTurnDeferred = false;
    this.smartTurnFailed = false;
    return {
      type: "end",
      pcm,
      voicedMs,
      durationMs,
      accepted,
      ...(smartTurn ? { smartTurn } : {}),
    };
  }

  private async step(frame: Buffer, assistantPlaying: boolean): Promise<SileroVadEvent | undefined> {
    const prob = await this.scorer.score(pcmFrameToFloat32(frame));
    this.lastProb = prob;
    const o = this.options;
    const startThreshold = assistantPlaying ? o.bargeInThreshold : o.threshold;
    const startMs = assistantPlaying ? o.bargeInStartMs : o.startMs;

    if (this.state === "idle") {
      if (prob >= startThreshold) {
        this.state = "candidate";
        this.frames = [...this.preRoll, frame];
        this.preRoll = [];
        this.voicedMs = SILERO_FRAME_MS;
        this.gapMs = 0;
        if (this.voicedMs >= startMs) return this.confirmStart();
        return undefined;
      }
      this.rememberPreRoll(frame);
      return undefined;
    }

    if (this.state === "candidate") {
      this.frames.push(frame);
      if (prob >= o.negThreshold) {
        this.voicedMs += SILERO_FRAME_MS;
        this.gapMs = 0;
      } else {
        this.gapMs += SILERO_FRAME_MS;
        if (this.gapMs > o.candidateGapMs) {
          const keepCount = Math.round(o.preRollMs / SILERO_FRAME_MS);
          this.preRoll = this.frames.slice(-keepCount);
          this.frames = [];
          this.state = "idle";
          this.voicedMs = 0;
          this.gapMs = 0;
          return undefined;
        }
      }
      if (this.voicedMs >= startMs) return this.confirmStart();
      return undefined;
    }

    // state === "speech"
    this.frames.push(frame);
    if (prob >= o.negThreshold) {
      this.voicedMs += SILERO_FRAME_MS;
      this.silenceMs = 0;
      this.smartTurnDeferred = false;
      this.smartTurnFailed = false;
    } else {
      this.silenceMs += SILERO_FRAME_MS;
    }

    const durationMs = this.frames.length * SILERO_FRAME_MS;
    if (durationMs >= o.maxUtteranceMs) {
      return this.finalizeUtterance();
    }

    if (o.smartTurn && !this.smartTurnFailed) {
      // 有 Smart Turn：停顿达到 smartTurnSilenceMs 先做一次语义完结判断
      if (!this.smartTurnDeferred && this.silenceMs >= o.smartTurnSilenceMs) {
        // 如果整句有声部分太短，没必要跑神经网络，等 hangoverMs 自然丢弃即可
        if (this.voicedMs < o.minSpeechMs) {
          if (this.silenceMs >= o.hangoverMs) return this.finalizeUtterance();
          return undefined;
        }
        const prediction = await this.evaluateSmartTurn(Buffer.concat(this.frames));
        if (prediction) {
          if (prediction.complete) return this.finalizeUtterance(prediction);
          this.smartTurnDeferred = true;
        }
      }
      // Smart Turn 认为“还没说完”：继续等，但超过 maxIncompleteSilenceMs 强制收句防死锁
      if (this.smartTurnDeferred && this.silenceMs >= o.maxIncompleteSilenceMs) {
        return this.finalizeUtterance();
      }
      if (this.smartTurnFailed && this.silenceMs >= o.hangoverMs) {
        return this.finalizeUtterance();
      }
      return undefined;
    }

    if (this.silenceMs >= o.hangoverMs) {
      return this.finalizeUtterance();
    }
    return undefined;
  }

  private confirmStart(): SileroVadEvent {
    this.state = "speech";
    this.silenceMs = 0;
    this.smartTurnDeferred = false;
    this.smartTurnFailed = false;
    return { type: "start" };
  }
}
