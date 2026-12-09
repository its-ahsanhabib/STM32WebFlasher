import { SwoSource, SwoStartOptions } from './source';
import { localTs, stim, sync } from './itmEncoder';

/**
 * A pretend target streaming ITM over SWO, for trying the SWO tab without hardware:
 * printf text on port 0, a heartbeat counter on port 1, and a sine-like int16 on port 2.
 */
export class SimSwoSource implements SwoSource {
  readonly maxBaud = 2_000_000;
  readonly unavailable = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  /** The simulated target pretends to run from HSI at 16 MHz, like a chip after reset. */
  async detectClock() {
    return { hz: 16e6, describe: 'Simulator: HSI 16 MHz' };
  }

  async start(o: SwoStartOptions, onData: (chunk: Uint8Array) => void): Promise<string[]> {
    let tick = 0;
    const cyclesPerTick = Math.round(o.cpuHz / 20); // 50 ms
    const text = (port: number, s: string) => {
      const out: number[] = [];
      for (let i = 0; i < s.length; ) {
        const size = s.length - i >= 4 ? 4 : s.length - i >= 2 ? 2 : 1;
        let v = 0;
        for (let k = 0; k < size; k++) v |= s.charCodeAt(i + k) << (8 * k);
        out.push(...stim(port, size, v >>> 0));
        i += size;
      }
      return out;
    };
    onData(Uint8Array.from(sync()));
    this.timer = setInterval(() => {
      tick++;
      const b: number[] = [];
      const ts = () => (o.timestamps ? localTs(cyclesPerTick) : []);
      if (o.portMask & 1) b.push(...text(0, `tick ${tick}: adc=${(2048 + Math.round(900 * Math.sin(tick / 8)))}\r\n`), ...ts());
      if (o.portMask & 2 && tick % 10 === 0) b.push(...stim(1, 4, tick / 10), ...ts()); // heartbeat counter (uint32)
      if (o.portMask & 4) b.push(...stim(2, 2, Math.round(1000 * Math.sin(tick / 5)) & 0xffff), ...ts());
      if (tick % 40 === 0) b.push(...sync());
      onData(Uint8Array.from(b));
    }, 50);
    return ['Simulated SWO stream (no hardware).'];
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
