import { describe, expect, it } from 'vitest';
import { defaultPortTypes, formatValue, PortType, SwoSession } from '../../src/core/swo/session';
import { parseAnsi, stripAnsi } from '../../src/core/swo/ansi';
import { detectHclk } from '../../src/core/swo/clock';
import { localTs, overflow, stim, stimPage, sync } from '../../src/core/swo/itmEncoder';
import { StlinkSwo, SwoDebugAccess } from '../../src/core/protocols/stlink/swo';
import { swoFamilyId, SwoStartOptions } from '../../src/core/swo/source';
import { StLink } from '../../src/core/protocols/stlink/stlink';
import { Logger } from '../../src/core/util/log';

/** Port types with the given ports as text and every other port as int. */
const textOn = (...ports: number[]): PortType[] => defaultPortTypes().map((_, i) => (ports.includes(i) ? 'text' : 'int'));
const bytes = (...parts: number[][]) => Uint8Array.from(parts.flat());
const chars = (port: number, s: string) => {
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

describe('SWO session (console model)', () => {
  it('formats number ports by type, including float32', () => {
    expect(formatValue('float32', 0x3effefbd, 4)).toBe('0.4998759');
    expect(formatValue('uint', 0xfffe, 2)).toBe('65534');
    expect(formatValue('hex', 0x6b22, 2)).toBe('0x6b22');
    expect(formatValue('int', 0x80, 1)).toBe('-128  (0x80)');
    expect(formatValue('float32', 0x12, 1)).toMatch(/not 32-bit/);
  });

  it('hides port 31 by default but counts it, and reformats captured lines when a type changes', () => {
    const s = new SwoSession({ cpuHz: 16e6 });
    s.feed(bytes(stim(31, 4, 0xdeadbeef), stim(31, 4, 1), stim(1, 4, 0x3f800000)));
    s.flush();
    expect(s.lines.length).toBe(1);
    expect(s.portCounts[31]).toBe(2);
    expect(s.display(s.lines[0])).toBe('1065353216  (0x3f800000)');
    s.setPortType(1, 'float32');
    expect(s.display(s.lines[0])).toBe('1');
  });

  it('closes an unfinished text line when its port stops being text', () => {
    const s = new SwoSession({ cpuHz: 16e6 });
    s.feed(bytes(chars(0, 'half')));
    s.setPortType(0, 'hex');
    expect(s.lines.map((l) => l.text)).toEqual(['half']);
    expect(s.partials()).toEqual([]);
  });

  it('assembles text lines from 1/2/4-byte stimulus writes, split across chunks', () => {
    const s = new SwoSession({ cpuHz: 72e6, portTypes: textOn(0, 1) });
    const stream = bytes(sync(), chars(0, 'hello\r\nwor'), chars(1, 'other\n'), chars(0, 'ld\n'));
    for (let i = 0; i < stream.length; i += 3) s.feed(stream.subarray(i, i + 3));
    s.flush();
    expect(s.lines.map((l) => [l.port, l.text])).toEqual([
      [0, 'hello'],
      [1, 'other'],
      [0, 'world'],
    ]);
    expect(s.partials()).toEqual([]);
  });

  it('keeps an unfinished line as a partial', () => {
    const s = new SwoSession({ cpuHz: 72e6, portTypes: textOn(0) });
    s.feed(bytes(chars(0, 'abc')));
    expect(s.partials().map((p) => p.text)).toEqual(['abc']);
  });

  it('shows data ports as signed numbers and reports overflows', () => {
    const s = new SwoSession({ cpuHz: 72e6, portTypes: textOn(0) });
    s.feed(bytes(stim(2, 2, 0xfffe), stim(3, 4, 1234), overflow()));
    s.flush();
    expect(s.lines.map((l) => s.display(l))).toEqual(['-2  (0xfffe)', '1234  (0x000004d2)', 'ITM overflow: the target dropped trace data']);
    expect(s.stats.overflows).toBe(1);
  });

  it('converts ITM timestamps to seconds with the CPU clock', () => {
    const s = new SwoSession({ cpuHz: 1e6, portTypes: textOn(0) });
    s.feed(bytes(sync(), chars(0, 'a\n'), localTs(500_000), chars(0, 'b\n'), localTs(500_000)));
    s.flush();
    expect(s.stats.timeSource).toBe('itm');
    expect(s.lines.map((l) => l.t)).toEqual([0.5, 1]);
  });

  it('trims a big line buffer in batches, never past limit + 1/8', () => {
    const s = new SwoSession({ cpuHz: 1e6, portTypes: textOn(), maxLines: 8000 });
    let most = 0;
    for (let i = 0; i < 20_000; i++) {
      s.feed(bytes(stim(5, 1, i & 0xff)));
      most = Math.max(most, s.lines.length);
    }
    s.flush();
    expect(most).toBeLessThanOrEqual(9000);
    expect(s.lines.length + s.dropped).toBe(20_000);
    expect(s.lines.length).toBeGreaterThanOrEqual(8000);
  });

  it('caps the line buffer', () => {
    const s = new SwoSession({ cpuHz: 1e6, portTypes: textOn(), maxLines: 10 });
    s.feed(bytes(...Array.from({ length: 25 }, (_, i) => stim(5, 1, i))));
    s.flush();
    expect(s.lines.length).toBe(10);
    expect(s.dropped).toBe(15);
  });
});

describe('ANSI colours in text ports', () => {
  it('parses SGR colours and strips them for filtering and export', () => {
    const line = '#7859 \x1b[33mWARN \x1b[0m main loop';
    expect(stripAnsi(line)).toBe('#7859 WARN  main loop');
    const spans = parseAnsi(line);
    expect(spans.map((x) => x.text)).toEqual(['#7859 ', 'WARN ', ' main loop']);
    expect(spans[1].fg).toBeTruthy();
    expect(spans[2].fg).toBeUndefined();
  });
});

describe('core clock detection from RCC', () => {
  const regs = (m: Record<number, number>) => async (a: number) => m[a] ?? 0;

  it('STM32F722 on HSI (register values read from a real board) → 16 MHz', async () => {
    const g = await detectHclk('F7', regs({ 0x40023808: 0x00000000, 0x40023804: 0x24003010 }));
    expect(g?.hz).toBe(16e6);
  });

  it('F4 on PLL from HSE 8 MHz → 168 MHz as HSE × 21', async () => {
    // PLLM=8, PLLN=336, PLLP=2, src=HSE; SWS=PLL
    const pll = 8 | (336 << 6) | (0 << 16) | (1 << 22);
    const g = await detectHclk('F4', regs({ 0x40023808: 2 << 2, 0x40023804: pll }));
    expect(g?.hz).toBeUndefined();
    expect(g!.hseRatio! * 8e6).toBeCloseTo(168e6);
  });

  it('F4 on PLL from HSI with AHB /2 → exact', async () => {
    const pll = 16 | (336 << 6) | (1 << 16); // M=16 N=336 P=4 → 84 MHz
    const g = await detectHclk('F4', regs({ 0x40023808: (2 << 2) | (8 << 4), 0x40023804: pll }));
    expect(g?.hz).toBe(42e6);
  });

  it('F1 Blue Pill: PLL from HSE ×9 → HSE × 9', async () => {
    const cfgr = (2 << 2) | (1 << 16) | (7 << 18);
    const g = await detectHclk('F1', regs({ 0x40021004: cfgr }));
    expect(g!.hseRatio).toBe(9);
  });

  it('L4 on MSI 4 MHz after reset, G4 on PLL from HSI16 → 170 MHz', async () => {
    expect((await detectHclk('L4', regs({ 0x40021008: 0, 0x40021000: (6 << 4) | (1 << 3) })))?.hz).toBe(4e6);
    const pll = 2 | (3 << 4) | (85 << 8) | (0 << 25); // HSI16, M=4, N=85, R=2
    expect((await detectHclk('G4', regs({ 0x40021008: 3 << 2, 0x4002100c: pll })))?.hz).toBe(170e6);
  });

  it('returns null for families without a model', async () => {
    expect(await detectHclk('H7', regs({}))).toBeNull();
  });
});

/** Fake probe + target registers for SWO setup. */
class FakeProbe implements SwoDebugAccess {
  regs = new Map<number, number>([[0xe0042004, 0x7]]); // DBGMCU_CR: debug-in-low-power bits already set
  writes: [number, number][] = [];
  calls: string[] = [];
  queue: Uint8Array[] = [];
  async readReg32(a: number) {
    return this.regs.get(a) ?? 0;
  }
  async writeReg32(a: number, v: number) {
    this.writes.push([a, v >>> 0]);
    this.regs.set(a, v >>> 0);
  }
  async startTrace(baud: number) {
    this.calls.push(`start ${baud}`);
  }
  async stopTrace() {
    this.calls.push('stop');
  }
  async traceAvailable() {
    return this.queue[0]?.length ?? 0;
  }
  async readTrace(n: number) {
    const c = this.queue.shift()!;
    expect(c.length).toBe(n);
    return c;
  }
  async run() {
    this.calls.push('run');
  }
  async resetRun() {
    this.calls.push('resetRun');
  }
}

const OPTS: SwoStartOptions = { cpuHz: 72e6, baud: 2_000_000, configureTarget: true, timestamps: true, portMask: 0xffffffff, resetTarget: false };
const probe = { maxBaud: 2_000_000, supported: true };

describe('ST-LINK SWO setup and capture', () => {
  it('programs TPIU/ITM/DWT, starts capture, resumes the core and streams data', async () => {
    const fake = new FakeProbe();
    const swo = new StlinkSwo(fake, 'f1', undefined, probe, new Logger());
    const got: number[] = [];
    fake.queue.push(Uint8Array.from([1, 2, 3]), Uint8Array.from([4]));
    await swo.start(OPTS, (c) => got.push(...c), (e) => { throw e; });
    await new Promise((r) => setTimeout(r, 50));
    await swo.stop();

    const w = new Map(fake.writes);
    expect(w.get(0xe000edfc)! & (1 << 24)).toBeTruthy(); // DEMCR.TRCENA
    expect(w.get(0xe0040004)).toBe(1); // TPI_CSPSR: one pin
    expect(w.get(0xe00400f0)).toBe(2); // NRZ
    expect(w.get(0xe0040010)).toBe(35); // 72 MHz / 36 = 2 MHz
    expect(w.get(0xe0042004)).toBe(0x27); // TRACE_IOEN added, other bits kept
    expect(w.get(0xe0000e00)).toBe(0xffffffff); // ITM_TER
    expect(fake.writes.findIndex(([a]) => a === 0xe000edfc)).toBeLessThan(fake.writes.findIndex(([a]) => a === 0xe0040010));
    expect(fake.calls).toEqual(['start 2000000', 'run', 'stop']);
    expect(got).toEqual([1, 2, 3, 4]);
  });

  it('can leave the target setup to the firmware and reset into the application', async () => {
    const fake = new FakeProbe();
    const swo = new StlinkSwo(fake, 'f4', undefined, probe, new Logger());
    await swo.start({ ...OPTS, configureTarget: false, resetTarget: true }, () => undefined, () => undefined);
    await swo.stop();
    expect(fake.writes).toEqual([]);
    expect(fake.calls).toEqual(['start 2000000', 'resetRun', 'stop']);
  });

  it('refuses a baud the TPIU cannot hit within 3%', async () => {
    const swo = new StlinkSwo(new FakeProbe(), 'f1', undefined, probe, new Logger());
    await expect(swo.start({ ...OPTS, cpuHz: 8e6, baud: 1_500_000 }, () => undefined, () => undefined)).rejects.toThrow(/Baud error/);
  });

  it('refuses rates above the probe limit, old firmware and cores without SWO', async () => {
    const fake = new FakeProbe();
    const fast = new StlinkSwo(fake, 'f4', undefined, probe, new Logger());
    await expect(fast.start({ ...OPTS, baud: 4_000_000 }, () => undefined, () => undefined)).rejects.toThrow(/up to 2 MHz/);
    expect(new StlinkSwo(fake, 'f4', undefined, { maxBaud: 2e6, supported: false }, new Logger()).unavailable).toMatch(/firmware/);
    const g0 = swoFamilyId('G0');
    expect(new StlinkSwo(fake, g0.id, g0.reason, probe, new Logger()).unavailable).toMatch(/M0/);
  });

  it('reports a capture error once and stops polling', async () => {
    const fake = new FakeProbe();
    let n = 0;
    fake.traceAvailable = async () => {
      if (++n === 3) throw new Error('USB gone');
      return 0;
    };
    const errors: string[] = [];
    const swo = new StlinkSwo(fake, 'f1', undefined, probe, new Logger());
    await swo.start(OPTS, () => undefined, (e) => errors.push((e as Error).message));
    await new Promise((r) => setTimeout(r, 80));
    expect(errors).toEqual(['USB gone']);
    expect(n).toBe(3);
  });
});

describe('ST-LINK command lock', () => {
  it('never interleaves two command/response pairs on the USB endpoints', async () => {
    const log: string[] = [];
    const delay = () => new Promise((r) => setTimeout(r, 2));
    const device = {
      productId: 0x374b,
      transferOut: async (_ep: number, data: Uint8Array) => {
        log.push(`out ${data[1].toString(16)}`);
        await delay();
        return { status: 'ok' } as USBOutTransferResult;
      },
      transferIn: async (_ep: number, n: number) => {
        log.push('in');
        await delay();
        return { status: 'ok', data: new DataView(new Uint8Array(Math.max(n, 8)).fill(0x80).buffer) } as USBInTransferResult;
      },
    } as unknown as USBDevice;
    const st = new StLink(device);
    await Promise.all([st.traceAvailable(), st.readReg32(0xe000edf0), st.traceAvailable()]);
    expect(log).toEqual(['out 42', 'in', 'out 36', 'in', 'out 42', 'in']);
  });
});

describe('lost SWO bytes', () => {
  it('never invents ports above 31 from page packets (dropped bytes can look like one)', () => {
    const s = new SwoSession({ cpuHz: 16e6, portTypes: textOn() });
    s.feed(bytes(sync(), stimPage(3), stim(2, 2, 7)));
    const data = s.lines.filter((l) => l.kind === 'data');
    expect(data.map((l) => l.port)).toEqual([2]);
  });

  it('counts probe overruns, notes them and resynchronises', () => {
    const s = new SwoSession({ cpuHz: 16e6, portTypes: textOn() });
    s.feed(bytes(sync(), stim(1, 4, 1)).subarray(0, 8)); // cut inside the stimulus packet
    s.gap();
    s.feed(bytes(stim(1, 2, 5)));
    expect(s.stats.probeOverruns).toBe(1);
    expect(s.lines.some((l) => l.kind === 'event' && /Probe buffer full/.test(l.text))).toBe(true);
    // The half packet before the gap is dropped instead of swallowing the next header.
    expect(s.lines.filter((l) => l.kind === 'data').map((l) => l.value)).toEqual([5]);
  });

  it('reports a gap when the ST-LINK buffer comes back full', async () => {
    const fake = new FakeProbe();
    const swo = new StlinkSwo(fake, 'f4', undefined, probe, new Logger());
    const events: string[] = [];
    fake.queue.push(new Uint8Array(100), new Uint8Array(2048), new Uint8Array(10));
    await swo.start({ ...OPTS, configureTarget: false }, (c) => events.push(`data ${c.length}`), (e) => { throw e; }, () => events.push('gap'));
    await new Promise((r) => setTimeout(r, 50));
    await swo.stop();
    expect(events).toEqual(['data 100', 'data 2048', 'gap', 'data 10']);
  });
});
