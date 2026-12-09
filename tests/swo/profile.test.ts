import { describe, expect, it } from 'vitest';
import { SwoSession } from '../../src/core/swo/session';
import { exception, localTs, overflow, pcSample, pcSleep, stim, sync } from '../../src/core/swo/itmEncoder';
import { encodeMarkerWord } from '../../src/core/swo/isrMarkers';
import { ElfSymbol, ParsedElf, SymbolTable } from '../../src/core/swo/elfParser';

const CPU = 16e6;
const fn = (name: string, addr: number, size: number): ElfSymbol => ({ name, addr, size, end: addr + size, kind: 'func', bind: 1 });
const elf = {
  symbols: new SymbolTable([fn('main', 0x08000400, 0x100), fn('filter', 0x08000800, 0x80), fn('TIM2_IRQHandler', 0x08000900, 0x40)], []),
  vectors: new Map([[44, 'TIM2_IRQHandler'], [15, 'SysTick_Handler']]),
} as unknown as ParsedElf;

const marker = (exc: number, exit: boolean, cycles: number) => stim(31, 4, encodeMarkerWord(exc, exit, cycles));

describe('SWO profiler', () => {
  it('ranks PC samples by function and counts sleep', () => {
    const s = new SwoSession({ cpuHz: CPU });
    const b: number[] = [...sync()];
    for (let i = 0; i < 6; i++) b.push(...pcSample(0x08000410 + 2 * i));
    for (let i = 0; i < 3; i++) b.push(...pcSample(0x08000804));
    b.push(...pcSleep(), ...pcSample(0x0800f000));
    s.feed(Uint8Array.from(b));
    s.flush();
    const p = s.profile.summary(elf).pc;
    expect(p.total).toBe(11);
    expect(p.sleep).toBe(1);
    expect(p.rows.map((r) => [r.name, r.count])).toEqual([['main', 6], ['filter', 3], ['0x0800F000', 1]]);
    expect(p.unresolved).toBe(1);
    // Without an ELF everything is bucketed by address.
    expect(s.profile.summary(null).pc.rows[0].name).toBe('0x08000400');
  });

  it('times interrupts from port-31 markers, even with the port hidden', () => {
    const s = new SwoSession({ cpuHz: CPU });
    const b: number[] = [...sync()];
    const period = 16_000; // 1 ms
    for (let k = 0; k < 10; k++) {
      const at = k * period;
      b.push(...marker(15, false, at), ...localTs(at === 0 ? 1 : 160));
      b.push(...marker(15, true, at + 160), ...localTs(period - 160));
      if (k % 2 === 0) {
        b.push(...marker(44, false, at + 800), ...localTs(1));
        b.push(...marker(44, true, at + 800 + 1600), ...localTs(1));
      }
    }
    s.feed(Uint8Array.from(b));
    s.flush();
    expect(s.lines.filter((l) => l.port === 31)).toHaveLength(0); // still hidden from the log
    const sum = s.profile.summary(elf);
    expect(sum.isrSource).toBe('markers');
    const tim = sum.isrs.find((r) => r.exc === 44)!;
    const tick = sum.isrs.find((r) => r.exc === 15)!;
    expect(tim.name).toBe('IRQ28 TIM2');
    expect(tick.name).toBe('SysTick');
    expect(tim.count).toBe(5);
    expect(tick.count).toBe(10);
    expect(tim.avgDur).toBeCloseTo(1600 / CPU, 9);
    expect(tick.maxDur).toBeCloseTo(160 / CPU, 9);
    expect(sum.isrs[0].exc).toBe(44); // most CPU first
  });

  it('nests a preempting interrupt and charges self time correctly', () => {
    const s = new SwoSession({ cpuHz: CPU });
    s.feed(Uint8Array.from([
      ...sync(),
      ...marker(44, false, 1000), ...localTs(1000),
      ...marker(15, false, 1400), ...localTs(400),
      ...marker(15, true, 1600), ...localTs(200),
      ...marker(44, true, 3000), ...localTs(1400),
    ]));
    s.flush();
    const rows = s.profile.summary(null).isrs;
    const tim = rows.find((r) => r.exc === 44)!;
    expect(tim.avgDur).toBeCloseTo(2000 / CPU, 9); // entry to exit
    expect(tim.selfTime).toBeCloseTo(1800 / CPU, 9); // minus the 200 cycles SysTick took
  });

  it('uses hardware exception trace until markers arrive, and resyncs on overflow', () => {
    const s = new SwoSession({ cpuHz: CPU });
    s.feed(Uint8Array.from([...sync(), ...exception(15, 1), ...localTs(100), ...exception(15, 2), ...localTs(50)]));
    s.flush();
    expect(s.profile.summary(null).isrSource).toBe('exception trace');
    expect(s.profile.summary(null).isrs[0].count).toBe(1);
    // An entry, then lost data: the exit after the overflow cannot be paired.
    s.feed(Uint8Array.from([...exception(15, 1), ...localTs(10), ...overflow(), ...exception(15, 2), ...localTs(10)]));
    s.flush();
    expect(s.profile.summary(null).isrs[0].count).toBe(1);
    // Markers take over and the lossy exception statistics are dropped.
    s.feed(Uint8Array.from([...marker(44, false, 100_000), ...localTs(10), ...marker(44, true, 100_400), ...localTs(10)]));
    s.flush();
    const sum = s.profile.summary(null);
    expect(sum.isrSource).toBe('markers');
    expect(sum.isrs.map((r) => r.exc)).toEqual([44]);
    s.profile.reset();
    expect(s.profile.summary(null).isrs).toHaveLength(0);
  });
});
