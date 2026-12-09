import { SwoSource, SwoStartOptions } from './source';
import { localTs, pcSample, pcSleep, stim, sync } from './itmEncoder';
import { encodeMarkerWord } from './isrMarkers';

/**
 * A pretend target streaming ITM over SWO, for trying the SWO tab without hardware:
 * printf text on port 0, a heartbeat counter on port 1, a sine-like int16 on port 2, ISR markers
 * on port 31 (SysTick every tick, IRQ28 every other one) and, when asked, PC samples.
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
    let last = 0; // target cycle count at the last timestamp
    this.timer = setInterval(() => {
      tick++;
      const b: number[] = [];
      const at = tick * cyclesPerTick;
      // Packets written at target cycle `c`: one local timestamp each, so ITM time follows the cycle count.
      const put = (c: number, packet: number[]) => {
        b.push(...packet);
        if (o.timestamps) {
          b.push(...localTs(Math.max(1, c - last)));
          last = Math.max(last + 1, c);
        }
      };
      const frac = (x: number) => at + Math.round(cyclesPerTick * x);
      const markers = (o.portMask >>> 31) & 1;
      const mark = (exc: number, exit: boolean, c: number) => markers && put(c, stim(31, 4, encodeMarkerWord(exc, exit, c)));
      // SysTick takes about 2% of the CPU, IRQ28 (TIM2 on most parts) about 5% (10% every other tick).
      mark(15, false, at);
      mark(15, true, frac(0.02));
      if (o.portMask & 1) put(frac(0.1), text(0, `tick ${tick}: adc=${(2048 + Math.round(900 * Math.sin(tick / 8)))}\r\n`));
      if (o.portMask & 2 && tick % 10 === 0) put(frac(0.15), stim(1, 4, tick / 10)); // heartbeat counter (uint32)
      if (o.portMask & 4) put(frac(0.2), stim(2, 2, Math.round(1000 * Math.sin(tick / 5)) & 0xffff));
      if (tick % 2 === 0) {
        mark(44, false, frac(0.3));
        mark(44, true, frac(0.4));
      }
      if (o.pcSampling) {
        // A pretend program: mostly asleep in WFI, some time in a filter and a print routine.
        for (let i = 0; i < 20; i++) {
          const r = (tick * 20 + i) % 20;
          if (r < 9) b.push(...pcSleep());
          else if (r < 15) b.push(...pcSample(0x08000400 + 2 * (r % 4)));
          else if (r < 18) b.push(...pcSample(0x08000820 + 4 * (r % 3)));
          else b.push(...pcSample(0x08001000));
        }
      }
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
