import assert from "node:assert/strict";
import test from "node:test";
import { encodeDownlink } from "../src/index.ts";

const web = (path: string) => new URL(`../../web/lib/${path}.js`, import.meta.url).href;
const { decodeDownlink, encodeUplink } = await import(web("frames"));
const { createResampler } = await import(web("resampler"));
const { createSpeechDetector } = await import(web("speech"));
const { createPlaybackQueue } = await import(web("playback"));
const { followCaptions, taskCardText } = await import(web("panels"));

test("caption updates and panel resizing follow the end unless the reader scrolled up", (t) => {
  let onResize = () => {};
  let onScroll = () => {};
  let top = 100;
  const existingObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    value: class {
      constructor(callback: () => void) { onResize = callback; }
      observe() {}
    },
  });
  t.after(() => {
    if (existingObserver) Object.defineProperty(globalThis, "ResizeObserver", existingObserver);
    else Reflect.deleteProperty(globalThis, "ResizeObserver");
  });
  const log = {
    scrollHeight: 200,
    clientHeight: 100,
    get scrollTop() { return top; },
    set scrollTop(value: number) { top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)); },
    addEventListener(_event: string, listener: () => void) { onScroll = listener; },
  };
  const render = followCaptions(log);
  const position = () => log.scrollTop;
  render(() => { log.scrollHeight += 30; });
  assert.equal(position(), 130);
  log.clientHeight -= 20;
  render(() => { log.scrollHeight += 10; });
  onResize();
  assert.equal(position(), 160);

  log.scrollTop -= 12;
  onScroll();
  render(() => { log.scrollHeight += 50; });
  log.clientHeight -= 20;
  onResize();
  assert.equal(position(), 148);
  log.scrollTop = log.scrollHeight;
  onScroll();
  render(() => { log.scrollHeight += 40; });
  assert.equal(position(), 270);
});

test("task card titles fit on one line and progress disappears once a result or terminal error arrives", () => {
  const task = { request: "帮我查一下\r\n 上海的天气", progress: "正在查询", state: "running" };
  assert.deepEqual(taskCardText(task), { request: "帮我查一下 上海的天气", progress: "正在查询" });
  for (const update of [{ result: "有雨" }, { state: "cancelled" }, { state: "failed" }]) {
    assert.equal(taskCardText({ ...task, ...update }).progress, "");
  }
});

test("browser wire codec agrees with the server codec", () => {
  const frame = { epoch: 9, outputId: "收到", seq: 2, pcm: Uint8Array.of(128, 255) };
  const encoded = encodeDownlink(frame);
  assert.deepEqual(decodeDownlink(encoded.buffer), frame);
  assert.equal(decodeDownlink(encoded.slice(0, -1)), null);
  assert.equal(decodeDownlink(Uint8Array.of(2, 0, 0, 0, 0)), null);
  assert.deepEqual(encodeUplink(frame.pcm), Uint8Array.of(1, 128, 255));
});

test("capture resamples continuously across worklet blocks and suppresses aliasing", () => {
  function record(frequency: number, inputRate: number, outputRate = 16000) {
    const resampler = createResampler(inputRate, outputRate);
    const out: number[] = [];
    const wave = Float32Array.from({ length: inputRate }, (_, i) => Math.sin(2 * Math.PI * frequency * i / inputRate));
    for (let i = 0; i < wave.length; i += 128) {
      resampler.process(wave.subarray(i, i + 128), (value: number) => out.push(value));
    }
    const body = out.slice(50);
    return { length: out.length, rms: Math.sqrt(body.reduce((sum, value) => sum + value ** 2, 0) / body.length) };
  }
  for (const inputRate of [44100, 48000]) {
    const speech = record(1000, inputRate);
    assert.ok(Math.abs(speech.length - 16000) < 12);
    assert.ok(speech.rms > 0.69 && speech.rms < 0.72);
    assert.ok(record(11000, inputRate).rms < 0.01);
  }
  assert.equal(record(1000, 16000, 16000).length, 16000);
});

test("speech detector adapts to steady noise and hangs on through short pauses", () => {
  const detector = createSpeechDetector();
  for (let i = 0; i < 160; i++) assert.equal(detector.update(0.015), null);
  for (let i = 0; i < 20; i++) assert.equal(detector.update(0.034), null);
  assert.equal(detector.update(0.1), null);
  assert.equal(detector.update(0.1), true);
  for (let i = 0; i < 8; i++) assert.equal(detector.update(0.01), null);
  assert.equal(detector.update(0.01), false);
  detector.reset();
  for (let i = 0; i < 20; i++) assert.equal(detector.update(0.03), null);
});

function pcm(ms: number, rate = 24000) {
  const bytes = new Uint8Array(rate * ms / 500);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < bytes.length; i += 2) view.setInt16(i, 16384, true);
  return bytes;
}

interface Report { epoch: number; outputId: string; playedMs: number; ended: boolean; }

test("playback waits for the jitter buffer, survives an underrun, and reports ended only after end", () => {
  const reports: Report[] = [];
  const queue = createPlaybackQueue({ sampleRate: 48000, outputRate: 24000, onReport: (r: Report) => reports.push(r) });
  const id = { epoch: 0, outputId: "speech" };
  const samples = new Float32Array(4800);
  queue.push({ ...id, seq: 0, pcm: pcm(40) });
  queue.render(samples);
  assert.ok(samples.every((sample) => sample === 0));
  queue.push({ ...id, seq: 1, pcm: pcm(20) });
  queue.render(samples);
  assert.ok(samples[0] > 0.49);
  assert.equal(reports.at(-1)?.playedMs, 60);
  assert.ok(reports.every((report) => !report.ended));
  queue.push({ ...id, seq: 2, pcm: pcm(20) });
  queue.render(samples);
  assert.ok(samples.every((sample) => sample === 0));
  queue.end(id);
  queue.render(samples);
  assert.deepEqual(reports.at(-1), { ...id, playedMs: 80, ended: true });
  assert.equal(queue.snapshot().queueMs, 0);
});

test("playback ramps duck gain and flush reports final old-epoch progress before rejecting stale audio", () => {
  const reports: Report[] = [];
  const queue = createPlaybackQueue({ sampleRate: 44100, outputRate: 24000, epoch: 4, onReport: (r: Report) => reports.push(r) });
  const id = { epoch: 4, outputId: "old" };
  queue.push({ ...id, seq: 0, pcm: pcm(120) });
  const samples = new Float32Array(4410);
  queue.duck(true);
  queue.render(samples);
  assert.ok(samples[0] > 0.49 && Math.abs((samples.at(-1) ?? assert.fail("Expected samples.at")) - 0.1) < 1e-5);
  assert.equal(reports.length, 1);
  queue.flush(5);
  assert.equal(reports.at(-1)?.epoch, 4);
  assert.equal(reports.at(-1)?.ended, false);
  assert.ok(Math.abs((reports.at(-1) ?? assert.fail("Expected reports.at")).playedMs - 100) < 1e-8);
  queue.push({ ...id, seq: 1, pcm: pcm(100) });
  queue.render(samples);
  assert.ok(samples[0] > 0 && samples[220] === 0);
  assert.equal(queue.snapshot().queueMs, 0);
  assert.equal(queue.snapshot().epoch, 5);
  queue.push({ epoch: 5, outputId: "new", seq: 0, pcm: pcm(3) });
  queue.end({ epoch: 5, outputId: "new" });
  queue.render(samples);
  assert.ok(samples.every(Number.isFinite));
  assert.deepEqual(reports.at(-1), { epoch: 5, outputId: "new", playedMs: 3, ended: true });
});
