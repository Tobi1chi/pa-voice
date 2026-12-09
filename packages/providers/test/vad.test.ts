import assert from "node:assert/strict";
import { test } from "node:test";
import { EnergyVad, type VadEvent } from "../src/vad.ts";

const RATE = 16000;

/** 合成“说话”：基频 + 泛音，按每秒 4 个音节做包络起伏，模拟真实语音的能量变化。 */
function speech(ms: number, rms: number, seed = 1): Int16Array {
  const n = Math.round(RATE * ms / 1000);
  const out = new Int16Array(n);
  let r = seed;
  for (let i = 0; i < n; i += 1) {
    const t = i / RATE;
    const envelope = 0.35 + 0.65 * Math.abs(Math.sin(Math.PI * 4 * t));
    r = (r * 1103515245 + 12345) & 0x7fffffff;
    const breath = ((r / 0x7fffffff) - 0.5) * 0.15;
    const v = (Math.sin(2 * Math.PI * 180 * t) + 0.5 * Math.sin(2 * Math.PI * 360 * t) + breath) * envelope;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * rms * 1.55)));
  }
  return out;
}

function noise(ms: number, rms: number, seed = 7): Int16Array {
  const n = Math.round(RATE * ms / 1000);
  const out = new Int16Array(n);
  let r = seed;
  for (let i = 0; i < n; i += 1) {
    r = (r * 1103515245 + 12345) & 0x7fffffff;
    out[i] = Math.round(((r / 0x7fffffff) - 0.5) * rms * 3.46);
  }
  return out;
}

function concat(...parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** 按浏览器那样每 20 ms 一帧送进去。 */
function feed(vad: EnergyVad, samples: Int16Array, playing = false): VadEvent[] {
  const events: VadEvent[] = [];
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  for (let off = 0; off < bytes.length; off += 640) events.push(...vad.push(bytes.subarray(off, off + 640), playing));
  return events;
}

const ends = (events: VadEvent[]) => events.filter((e): e is Extract<VadEvent, { type: "end" }> => e.type === "end");

test("quiet speech over a quiet room is detected (the old fixed 450 threshold missed it)", () => {
  const vad = new EnergyVad();
  const events = feed(vad, concat(noise(1000, 25), speech(1200, 300), noise(1000, 25)));
  assert.equal(events.filter((e) => e.type === "start").length, 1);
  assert.equal(ends(events).length, 1);
  assert.equal(ends(events)[0]!.accepted, true);
});

test("steady background noise does not count as speech", () => {
  const vad = new EnergyVad();
  const events = feed(vad, noise(4000, 120));
  assert.equal(events.length, 0);
});

test("a short click does not start an utterance", () => {
  const vad = new EnergyVad();
  const events = feed(vad, concat(noise(800, 25), speech(40, 3000), noise(800, 25)));
  assert.equal(events.length, 0);
});

test("the start of speech is kept (pre-roll)", () => {
  const vad = new EnergyVad();
  const events = feed(vad, concat(noise(1000, 25), speech(1000, 900), noise(1000, 25)));
  const end = ends(events)[0]!;
  // 1000 ms speech + 700 ms tail + ~300 ms pre-roll
  assert.ok(end.durationMs >= 1900, `durationMs=${end.durationMs}`);
});

test("a 500 ms pause inside a sentence does not split it", () => {
  const vad = new EnergyVad();
  const events = feed(vad, concat(noise(800, 25), speech(900, 800), noise(500, 25), speech(400, 800), noise(1000, 25)));
  assert.equal(ends(events).length, 1);
});

test("while PA is talking, a brief noise does not barge in but real speech does", () => {
  const vad = new EnergyVad();
  feed(vad, noise(800, 25), true);
  assert.equal(feed(vad, concat(speech(160, 1500), noise(400, 25)), true).filter((e) => e.type === "start").length, 0);
  assert.equal(feed(vad, concat(speech(600, 1500), noise(900, 25)), true).filter((e) => e.type === "start").length, 1);
});

test("louder new background noise ends a stuck utterance and raises the floor", () => {
  const vad = new EnergyVad({ maxUtteranceMs: 3000 });
  feed(vad, noise(800, 25));
  const events = feed(vad, noise(3500, 400));
  assert.equal(ends(events).length, 1);
  assert.ok(vad.floor > 200, `floor=${vad.floor}`);
  assert.equal(feed(vad, noise(3000, 400)).length, 0);
});
