/**
 * 自建流程用的能量 VAD（16 kHz、16-bit 单声道）。
 *
 * 旧版只有一个固定阈值，实测有四个毛病：
 * - 小声或离麦远（浏览器还开着降噪）时整句过不了阈值，直接没识别；
 * - 第一个过阈值的帧之前的音被丢掉，句首被吃（“你好呀涟宝”→“鸭联宝”）；
 * - 一个 20 ms 的响动（咳嗽、碰桌子、回声残留）就算开口，PA 被立刻打断；
 * - 停顿 450 ms 就切句，一句话被拆成两段（单独一个“吗”）。
 *
 * 这一版：
 * - 阈值跟着背景噪声走（噪声底 × 倍数），另有一个下限；开始用高阈值，持续用低阈值（滞回）；
 * - 一直保留最近 300 ms 的音频，确认开口后接在句首；
 * - 要连续响够一段时间才算开口；PA 正在说话时要求更响、更久，防回声和杂音误打断；
 * - 句尾静音默认 700 ms 才收句。
 *
 * 时长都按音频本身算（每帧 20 ms），不依赖收到数据的时间，网络抖动不影响判断。
 */

export interface VadOptions {
  /** 开口阈值的下限（int16 RMS）。实际阈值 = max(下限, 噪声底 × startRatio)。 */
  minStartRms?: number;
  /** 开口阈值 = 噪声底 × 这个倍数。 */
  startRatio?: number;
  /** 说话中保持“有声”的阈值 = max(下限 × 0.6, 噪声底 × 这个倍数)。 */
  continueRatio?: number;
  /** 平时要累计多少毫秒有声才算开口。 */
  startMs?: number;
  /** PA 正在说话时，要累计多少毫秒有声才算打断。 */
  bargeInStartMs?: number;
  /** PA 正在说话时，开口阈值再乘这个倍数。 */
  bargeInRatio?: number;
  /** 候选阶段中间允许的静音，超过就当作杂音放弃。 */
  candidateGapMs?: number;
  /** 句尾静音多久收句。 */
  hangoverMs?: number;
  /** 开口前保留多少毫秒音频接在句首。 */
  preRollMs?: number;
  /** 整句有声部分少于这个就丢掉（不送识别）。 */
  minSpeechMs?: number;
  /** 一句最长多少毫秒，超过强制收句。 */
  maxUtteranceMs?: number;
}

export type VadEvent =
  | { type: "start" }
  | { type: "end"; pcm: Buffer; voicedMs: number; durationMs: number; accepted: boolean };

const SAMPLE_RATE = 16000;
const WINDOW_MS = 20;
const WINDOW_BYTES = (SAMPLE_RATE * WINDOW_MS / 1000) * 2;

export function windowRms(pcm: Uint8Array): number {
  const sampleCount = Math.floor(pcm.byteLength / 2);
  if (sampleCount === 0) return 0;
  const view = new DataView(pcm.buffer, pcm.byteOffset, sampleCount * 2);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = view.getInt16(i * 2, true);
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

export class EnergyVad {
  readonly options: Required<VadOptions>;
  private noiseFloor = 60;
  private remainder: Buffer = Buffer.alloc(0);
  private preRoll: Buffer[] = [];
  private state: "idle" | "candidate" | "speech" = "idle";
  private windows: Buffer[] = [];
  private levels: number[] = [];
  private voicedMs = 0;
  private gapMs = 0;
  private silenceMs = 0;

  constructor(options: VadOptions = {}) {
    this.options = {
      minStartRms: options.minStartRms ?? 220,
      startRatio: options.startRatio ?? 3,
      continueRatio: options.continueRatio ?? 1.8,
      startMs: options.startMs ?? 100,
      bargeInStartMs: options.bargeInStartMs ?? 280,
      bargeInRatio: options.bargeInRatio ?? 1.6,
      candidateGapMs: options.candidateGapMs ?? 160,
      hangoverMs: options.hangoverMs ?? 700,
      preRollMs: options.preRollMs ?? 300,
      minSpeechMs: options.minSpeechMs ?? 150,
      maxUtteranceMs: options.maxUtteranceMs ?? 20_000,
    };
  }

  get speaking(): boolean {
    return this.state === "speech";
  }

  get floor(): number {
    return this.noiseFloor;
  }

  /** 正在说的这一句已经攒了多少毫秒（含句首预留）；没在说话时为 0。 */
  get currentMs(): number {
    return this.state === "speech" ? this.windows.length * WINDOW_MS : 0;
  }

  get hasMinimumSpeech(): boolean {
    return this.state === "speech" && this.voicedMs >= this.options.minSpeechMs;
  }

  /** 正在说的这一句到目前为止的音频（含句首预留）。 */
  currentAudio(): Buffer {
    return this.state === "speech" ? Buffer.concat(this.windows) : Buffer.alloc(0);
  }

  /** 静音、换设备时调用：丢掉正在攒的句子，但保留噪声底。 */
  reset(): void {
    this.remainder = Buffer.alloc(0);
    this.preRoll = [];
    this.state = "idle";
    this.windows = [];
    this.voicedMs = 0;
    this.gapMs = 0;
    this.silenceMs = 0;
  }

  /**
   * 送进一段音频，返回这段里发生的事件。
   * @param assistantPlaying PA 的声音此刻是否还在用户那边播放（决定用不用更严的打断标准）。
   */
  push(pcm: Uint8Array, assistantPlaying = false): VadEvent[] {
    const events: VadEvent[] = [];
    const data = this.remainder.length ? Buffer.concat([this.remainder, Buffer.from(pcm)]) : Buffer.from(pcm);
    let offset = 0;
    for (; offset + WINDOW_BYTES <= data.length; offset += WINDOW_BYTES) {
      const event = this.step(Buffer.from(data.subarray(offset, offset + WINDOW_BYTES)), assistantPlaying);
      if (event) events.push(event);
    }
    this.remainder = Buffer.from(data.subarray(offset));
    return events;
  }

  private thresholds(assistantPlaying: boolean): { start: number; keep: number; startMs: number } {
    const o = this.options;
    const start = Math.max(o.minStartRms, this.noiseFloor * o.startRatio) * (assistantPlaying ? o.bargeInRatio : 1);
    const keep = Math.max(o.minStartRms * 0.6, this.noiseFloor * o.continueRatio);
    return { start, keep, startMs: assistantPlaying ? o.bargeInStartMs : o.startMs };
  }

  private updateFloor(rms: number): void {
    // 噪声变大时慢慢跟上，变小时快一点降下来。
    const alpha = rms > this.noiseFloor ? 0.03 : 0.2;
    this.noiseFloor = Math.min(3000, Math.max(15, this.noiseFloor + (rms - this.noiseFloor) * alpha));
  }

  private rememberPreRoll(window: Buffer): void {
    this.preRoll.push(window);
    const max = Math.max(0, Math.round(this.options.preRollMs / WINDOW_MS));
    while (this.preRoll.length > max) this.preRoll.shift();
  }

  private step(window: Buffer, assistantPlaying: boolean): VadEvent | undefined {
    const rms = windowRms(window);
    const { start, keep, startMs } = this.thresholds(assistantPlaying);
    const o = this.options;

    if (this.state === "idle") {
      if (rms >= start) {
        this.state = "candidate";
        this.windows = [...this.preRoll, window];
        this.levels = [rms];
        this.preRoll = [];
        this.voicedMs = WINDOW_MS;
        this.gapMs = 0;
        if (this.voicedMs >= startMs) return this.confirmStart();
        return undefined;
      }
      this.updateFloor(rms);
      this.rememberPreRoll(window);
      return undefined;
    }

    if (this.state === "candidate") {
      this.windows.push(window);
      this.levels.push(rms);
      if (rms >= keep) {
        this.voicedMs += WINDOW_MS;
        this.gapMs = 0;
      } else {
        this.gapMs += WINDOW_MS;
        if (this.gapMs > o.candidateGapMs) {
          // 只是一下响动：放弃，最近的音频留作下一次的句首。
          const keepCount = Math.round(o.preRollMs / WINDOW_MS);
          this.preRoll = this.windows.slice(-keepCount);
          this.windows = [];
          this.state = "idle";
          this.voicedMs = 0;
          return undefined;
        }
      }
      if (this.voicedMs >= startMs) return this.confirmStart();
      return undefined;
    }

    // speech
    this.windows.push(window);
    this.levels.push(rms);
    if (rms >= keep) {
      this.voicedMs += WINDOW_MS;
      this.silenceMs = 0;
    } else {
      this.silenceMs += WINDOW_MS;
    }
    const durationMs = this.windows.length * WINDOW_MS;
    if (this.silenceMs >= o.hangoverMs || durationMs >= o.maxUtteranceMs) {
      if (this.silenceMs < o.hangoverMs) {
        // 一直“在说话”说到上限，多半是背景噪声变大了：把噪声底抬到这段的低位水平。
        const sorted = [...this.levels].sort((a, b) => a - b);
        this.noiseFloor = Math.max(this.noiseFloor, sorted[Math.floor(sorted.length * 0.25)] ?? 0);
      }
      const pcm = Buffer.concat(this.windows);
      const voicedMs = this.voicedMs;
      this.state = "idle";
      this.windows = [];
      this.levels = [];
      this.voicedMs = 0;
      this.silenceMs = 0;
      return { type: "end", pcm, voicedMs, durationMs, accepted: voicedMs >= o.minSpeechMs };
    }
    return undefined;
  }

  private confirmStart(): VadEvent {
    this.state = "speech";
    this.silenceMs = 0;
    return { type: "start" };
  }
}
