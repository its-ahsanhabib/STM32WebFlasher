import { describe, expect, it } from 'vitest';
import { ExceptionProfiler, PcProfiler, type GanttSegment } from '../../src/core/swo/profiler';
import { SymbolTable } from '../../src/core/swo/elfParser';
import { generateCommands, pcSampleSettings } from '../../src/core/swo/commandGen';

describe('ExceptionProfiler', () => {
  it('computes inclusive and self time with preemption', () => {
    const segs: GanttSegment[] = [];
    const p = new ExceptionProfiler((s) => segs.push(s));
    p.event(44, 1, 0.0); // TIM2 enter
    p.event(53, 1, 0.002); // USART1 preempts
    p.event(53, 2, 0.003); // USART1 exit
    p.event(44, 3, 0.003); // return to TIM2
    p.event(44, 2, 0.005); // TIM2 exit
    p.event(0, 3, 0.005);
    p.event(15, 1, 0.009);
    p.event(15, 2, 0.01);

    const rows = p.summary();
    const tim2 = rows.find((r) => r.exc === 44)!;
    const usart = rows.find((r) => r.exc === 53)!;
    expect(tim2.count).toBe(1);
    expect(tim2.maxDur).toBeCloseTo(0.005);
    expect(tim2.selfTime).toBeCloseTo(0.004);
    expect(usart.avgDur).toBeCloseTo(0.001);
    expect(tim2.cpuPct).toBeCloseTo(40);
    expect(segs.map((s) => [s.e, s.d])).toEqual([
      [44, 0],
      [53, 1],
      [44, 0],
      [15, 0],
    ]);
    expect(p.activeStack).toEqual([]);
  });

  it('ignores exits without a matching entry', () => {
    const p = new ExceptionProfiler();
    p.event(15, 2, 1);
    expect(p.summary()).toEqual([]);
  });
});

describe('PcProfiler', () => {
  it('aggregates samples per function', () => {
    const syms = new SymbolTable(
      [
        { name: 'a', addr: 0x100, size: 0x10, end: 0, kind: 'func', bind: 1 },
        { name: 'b', addr: 0x200, size: 0x10, end: 0, kind: 'func', bind: 1 },
      ],
      [],
    );
    const p = new PcProfiler();
    for (let i = 0; i < 6; i++) p.add(0x104);
    for (let i = 0; i < 3; i++) p.add(0x208);
    p.addSleep();
    const s = p.summary(syms);
    expect(s.total).toBe(10);
    expect(s.rows[0]).toMatchObject({ name: 'a', count: 6, pct: 60 });
    expect(s.rows[1]).toMatchObject({ name: 'b', count: 3 });
    expect(s.sleepPct).toBe(10);
  });
});

describe('command generator', () => {
  it('computes the TPIU prescaler', () => {
    const out = generateCommands({
      familyId: 'f4',
      hclkMHz: 168,
      baud: 2_000_000,
      tcpPort: 3443,
      formatter: false,
      timestamps: true,
      tsPrescale: 0,
      excTrace: true,
      pcSampling: false,
      pcRateHz: 1000,
      syncPackets: true,
      portMask: 0xffffffff,
    });
    expect(out.divider).toBe(84);
    expect(out.prescaler).toBe(83);
    expect(out.actualBaud).toBe(2_000_000);
    expect(out.stlink).toContain('-b 84');
    expect(out.openocd).toContain('-traceclk 168000000 -pin-freq 2000000');
    expect(out.dwtCtrl & (1 << 16)).toBeTruthy();
  });

  it('picks PC sampling settings close to the target rate', () => {
    const s = pcSampleSettings(64_000_000, 62_500);
    expect(s).toMatchObject({ cyctap: 0, postpreset: 15 });
    expect(s.actualHz).toBe(62_500);
  });
});
