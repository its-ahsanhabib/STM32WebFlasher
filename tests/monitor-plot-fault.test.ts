import { describe, expect, it } from 'vitest';
import { extractValues } from '../src/core/monitor/values';
import { niceTicks, SeriesStore, shortNumber } from '../src/core/plot/series';
import { analyseFault, decodeCfsr, decodeHfsr, excReturn, FaultCollector, parseRegisters } from '../src/core/monitor/fault';
import { numericValue } from '../src/core/swo/session';
import { parseElf } from '../src/core/swo/elfParser';
import { buildMockElf } from './swo/fixtures/mockFirmware';

describe('numbers in log lines', () => {
  it('finds key=value and key: value pairs, named by tag', () => {
    expect(extractValues('\x1b[0;32mI (202) adc: ch0=2197 mV ch1=1500 mV\x1b[0m', 'adc')).toEqual([
      { name: 'adc.ch0', value: 2197 },
      { name: 'adc.ch1', value: 1500 },
    ]);
    expect(extractValues('temp: 23.5C hum=41% vbat=-1.2e-3')).toEqual([
      { name: 'temp', value: 23.5 },
      { name: 'hum', value: 41 },
      { name: 'vbat', value: -0.0012 },
    ]);
    expect(extractValues('[00:00:01.234,567] <inf> sensor: x=1 y=2', 'sensor')).toEqual([
      { name: 'sensor.x', value: 1 },
      { name: 'sensor.y', value: 2 },
    ]);
  });

  it('reads Arduino-plotter style number columns', () => {
    expect(extractValues('12, 4.5, -3')).toEqual([
      { name: 'col1', value: 12 },
      { name: 'col2', value: 4.5 },
      { name: 'col3', value: -3 },
    ]);
    expect(extractValues('7\t8')).toHaveLength(2);
  });

  it('ignores lines without values', () => {
    for (const t of [
      'I (1) main: firmware v1.4.2 built Dec  9 2026',
      'D (601) i2c: read 0x48 reg 0x00 -> 0x6f',
      'W (1401) net: retry 1: link down',
      'V (1001) sched: tick 5, idle 87%',
      'time: 12:03:04',
      'reg=0x48',
      '',
    ])
      expect(extractValues(t), t).toEqual([]);
  });
});

describe('series store', () => {
  it('keeps the newest points in a ring, with stats and lookups', () => {
    const st = new SeriesStore(4);
    for (let i = 0; i < 6; i++) st.add('a', i * 10, i);
    st.add('a', 55, NaN); // ignored
    const s = st.series.get('a')!;
    expect(s.length).toBe(4);
    expect([s.timeAt(0), s.valueAt(3)]).toEqual([20, 5]);
    expect([s.count, s.min, s.max, s.last]).toEqual([6, 0, 5, 5]);
    expect(s.lowerBound(25)).toBe(1);
    expect(s.lowerBound(99)).toBe(4);
    st.add('a', 5, 9); // time going back is clamped
    expect(s.lastTime).toBe(50);
  });

  it('grows while it fills, then drops the oldest points', () => {
    const st = new SeriesStore(3000);
    for (let i = 0; i < 2500; i++) st.add('a', i, i);
    const s = st.series.get('a')!;
    expect([s.length, s.timeAt(0), s.valueAt(2499)]).toEqual([2500, 0, 2499]);
    for (let i = 2500; i < 3500; i++) st.add('a', i, i);
    expect([s.length, s.timeAt(0), s.timeAt(2999), s.lowerBound(1000)]).toEqual([3000, 500, 3499, 500]);
  });

  it('caps the number of series and writes CSV', () => {
    const st = new SeriesStore(10, 2);
    st.add('x', 1000, 1);
    st.add('y,1', 1500, 2);
    st.add('z', 1600, 3);
    expect([...st.series.keys()]).toEqual(['x', 'y,1']);
    expect(st.toCsv()).toBe('time_s,series,value\n0.000000,x,1\n0.500000,"y,1",2\n');
  });

  it('makes round axis ticks and short labels', () => {
    expect(niceTicks(0, 10, 5)).toEqual([0, 2, 4, 6, 8, 10]);
    expect(niceTicks(-0.3, 0.3, 3)).toEqual([-0.2, 0, 0.2]);
    expect(shortNumber(1234.5678)).toBe('1234.6');
    expect(shortNumber(0.0001234)).toBe('1.23e-4');
    expect(shortNumber(NaN)).toBe('–');
  });
});

describe('SWO values for plotting', () => {
  it('converts by port type', () => {
    expect(numericValue('int', 0xfffe, 2)).toBe(-2);
    expect(numericValue('uint', 0xffffffff, 4)).toBe(4294967295);
    expect(numericValue('float32', 0x3fc00000, 4)).toBe(1.5);
    expect(numericValue('float32', 1, 2)).toBeNull();
    expect(numericValue('text', 65, 1)).toBeNull();
  });
});

const DUMP = [
  '\x1b[0;31mE (5000) fault: HardFault!\x1b[0m',
  '  R0 = 0x00000000  R1 = 0x20000148  R2 = 0x00000004  R3 = 0x00000000',
  '  R12 = 0x00000000  LR = 0x0800064b  PC = 0x08000d3c  xPSR = 0x21000000',
  '  CFSR = 0x00008200  HFSR = 0x40000000  BFAR = 0x00000004  MMFAR = 0x00000004',
  '  Stack: 0x0800035b 0x20000ff0 0x08000f11',
];

describe('fault decoder', () => {
  it('reads registers in common print styles', () => {
    expect(parseRegisters('pc: 0x08000d3c lr=0800064B r12 0x1 sp = 1234')).toEqual({ PC: 0x08000d3c, LR: 0x0800064b, R12: 1 });
    expect(parseRegisters('MMAR=0x10 XPSR=0x01000000')).toEqual({ MMFAR: 0x10, PSR: 0x01000000 });
  });

  it('decodes status bits and EXC_RETURN', () => {
    expect(decodeCfsr(0x8200).map((b) => b.name)).toEqual(['PRECISERR', 'BFARVALID']);
    expect(decodeCfsr(0x02020000).map((b) => b.name)).toEqual(['INVSTATE', 'DIVBYZERO']);
    expect(decodeHfsr(0x40000000).map((b) => b.name)).toEqual(['FORCED']);
    expect(excReturn(0xfffffffd)).toMatch(/Thread mode.*PSP/);
    expect(excReturn(0xffffffe9)).toMatch(/Thread mode.*MSP.*FPU/);
    expect(excReturn(0x08000123)).toBeNull();
  });

  it('explains a precise bus error and names addresses with ELF symbols', () => {
    const symbols = parseElf(buildMockElf()).symbols;
    const r = analyseFault(DUMP, 5000, symbols);
    expect(r.kind).toBe('HardFault');
    expect(r.regs.PC).toBe(0x08000d3c);
    expect(r.regs.PSR).toBe(0x21000000);
    expect(r.hints.join('\n')).toContain('PC 0x08000d3c (uart_printf+0x3c)');
    expect(r.hints.join('\n')).toContain('LR 0x0800064b (control_loop+0x4a)');
    expect(r.hints.join('\n')).toMatch(/BFAR\) 0x00000004.*NULL pointer/);
    expect(r.addresses).toEqual([0x0800035b, 0x20000ff0, 0x08000f11]);
    expect(r.addresses.map((a) => symbols.describe(a))).toEqual(['main+0x5a', undefined, 'arm_sin_f32+0x10']);
  });

  it('gives hints for common causes', () => {
    expect(analyseFault(['HardFault', 'PC=0x00000000'], 0).hints[0]).toMatch(/NULL function pointer/);
    expect(analyseFault(['UsageFault CFSR=0x00080000'], 0).hints.join()).toMatch(/Enable the FPU/);
    expect(analyseFault(['Bus fault CFSR=0x00001000 SP=0x1fffffe0'], 0).hints.join()).toMatch(/stack overflow \(SP 0x1fffffe0\)/);
    expect(analyseFault(['HardFault'], 0).hints.join()).toMatch(/No registers were printed/);
  });

  it('collects the dump that follows a trigger line, and stops at normal logging', () => {
    const reports: string[][] = [];
    const c = new FaultCollector((lines) => reports.push(lines), 1000);
    c.line('I (1) adc: ch0=1', 0);
    DUMP.forEach((l, i) => c.line(l, 10 + i));
    c.line('I (2) adc: ch0=2', 20);
    c.line('I (3) adc: ch0=3', 21);
    c.line('I (4) adc: ch0=4', 22);
    expect(reports.at(-1)).toEqual([...DUMP, 'I (2) adc: ch0=2']);
    c.line('BusFault at 0x08000100', 5000);
    expect(reports.at(-1)).toEqual(['BusFault at 0x08000100']);
    c.line('PC=0x08000100', 7000); // too late: not part of it
    expect(reports.at(-1)).toEqual(['BusFault at 0x08000100']);
  });
});
