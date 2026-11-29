import type { Clock } from "../src/index.ts";

export class VirtualClock implements Clock {
  #time = 1_700_000_000_000;
  #id = 0;
  #timers = new Map<number, { at: number; fn: () => void }>();

  now = () => this.#time;

  setTimeout(fn: () => void, ms: number): number {
    const id = ++this.#id;
    this.#timers.set(id, { at: this.#time + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.#timers.delete(handle as number);
  }

  get pending(): number {
    return this.#timers.size;
  }

  async advance(ms: number): Promise<void> {
    const target = this.now() + ms;
    await this.flush();
    while (true) {
      const next = [...this.#timers].filter(([, timer]) => timer.at <= target).sort(([, a], [, b]) => a.at - b.at)[0];
      if (!next) break;
      const [id, { at, fn }] = next;
      this.#time = at;
      this.#timers.delete(id);
      fn();
      await this.flush();
    }
    this.#time = target;
    await this.flush();
  }

  async flush(): Promise<void> {
    for (let index = 0; index < 8; index++) await Promise.resolve();
  }
}
