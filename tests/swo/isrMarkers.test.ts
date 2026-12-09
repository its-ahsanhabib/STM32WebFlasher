import { describe, expect, it } from 'vitest';
import { IsrMarkerDecoder, decodeMarkerWord, encodeMarkerWord } from '../../src/core/swo/isrMarkers';
import { localTs, sync } from '../../src/core/swo/itmEncoder';

const F = 16e6;
const WRAP = 2 ** 24;

describe('ISR marker word', () => {
  it('round-trips enter/exit, exception number and the low 24 cycle bits', () => {
    const w = encodeMarkerWord(44, true, 0x1234567);
    expect(decodeMarkerWord(w)).toEqual({ exc: 44, exit: true, cycles: 0x234567 });
    expect(decodeMarkerWord(encodeMarkerWord(15, false, 5))).toEqual({ exc: 15, exit: false, cycles: 5 });
  });

  it('rejects exception 0 (thread mode) and non-32-bit writes', () => {
    const d = new IsrMarkerDecoder();
    expect(decodeMarkerWord(0x00123456)).toBeNull();
    expect(d.decode(0x00123456, 4, 0, F)).toBeNull();
    expect(d.decode(encodeMarkerWord(15, false, 1), 2, 0, F)).toBeNull();
    expect(d.rejected).toBe(2);
  });
});

describe('IsrMarkerDecoder cycle unwrapping', () => {
  it('extends the 24-bit cycle field across many wraps with an exact coarse clock', () => {
    const d = new IsrMarkerDecoder();
    let cyc = 1000;
    const t0 = 2.5; // coarse time base starts elsewhere: the decoder anchors to it
    for (let i = 0; i < 200; i++) {
      const m = d.decode(encodeMarkerWord(15, i % 2 === 1, cyc), 4, t0 + (cyc - 1000) / F, F)!;
      expect(m.time).toBeCloseTo(t0 + (cyc - 1000) / F, 9);
      cyc += Math.floor(0.37 * WRAP) + (i % 7) * 1001; // under half a wrap between markers
    }
  });

  it('stays cycle-exact while the coarse clock error between markers stays under half a wrap', () => {
    const d = new IsrMarkerDecoder();
    let cyc = 0;
    let state = 1;
    const rnd = () => ((state = (state * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * 2 - 1;
    for (let i = 0; i < 500; i++) {
      const jitter = rnd() * 0.2 * WRAP; // per-stamp error: at most 0.4 wrap between two stamps
      const m = d.decode(encodeMarkerWord(44, false, cyc), 4, (cyc + jitter) / F, F)!;
      if (i === 0) continue; // the first marker anchors the time base (and its jitter)
      const first = d as unknown as { offset: number };
      expect(Math.round((m.time - first.offset) * F)).toBe(cyc);
      cyc += Math.floor(Math.abs(rnd()) * 3 * WRAP); // several wraps between markers
    }
  });

  it('keeps sub-microsecond spacing between an enter and its exit', () => {
    const d = new IsrMarkerDecoder();
    const a = d.decode(encodeMarkerWord(45, false, WRAP - 40), 4, 1.0, F)!;
    const b = d.decode(encodeMarkerWord(45, true, 56), 4, 1.0, F)!; // wrapped in between, same coarse stamp
    expect(Math.round((b.time - a.time) * F)).toBe(96);
  });

  it('drops a damaged marker instead of shifting time by a wrap (seen on hardware)', () => {
    const d = new IsrMarkerDecoder();
    const tol = 0.02;
    const t = (cyc: number) => cyc / F;
    d.decode(encodeMarkerWord(44, false, 11_860_712), 4, t(11_860_712), F, tol);
    // Low bits 110 ms in the past while the timestamps moved 0.28 ms: corrupt word.
    expect(d.decode(encodeMarkerWord(44, true, 10_091_291), 4, t(11_860_712 + 4_500), F, tol)).toBeNull();
    expect(d.lastReject).toBe('inconsistent');
    expect(d.glitches).toBe(1);
    // The next good marker is placed exactly; no extra wrap crept in.
    const ok = d.decode(encodeMarkerWord(44, true, 11_868_712), 4, t(11_868_712), F, tol)!;
    expect(Math.round(ok.time * F)).toBe(11_868_712);
  });

  it('re-anchors when the timestamps lost time (several markers agree with each other)', () => {
    const d = new IsrMarkerDecoder();
    const tol = 0.02;
    d.decode(encodeMarkerWord(15, false, 1_000), 4, 1_000 / F, F, tol);
    // 100 ms of timestamps lost upstream: markers run 1.6 M cycles ahead of the coarse clock.
    const lag = 1_600_000;
    const got = [0, 1, 2, 3].map((i) => d.decode(encodeMarkerWord(15, i % 2 === 1, 2_000 + lag + i * 100), 4, (2_000 + i * 100) / F, F, tol));
    expect(got.slice(0, 2)).toEqual([null, null]);
    expect(got[2]).not.toBeNull();
    expect(Math.round((got[3]!.time - got[2]!.time) * F)).toBe(100);
  });

  it('re-anchors after reset', () => {
    const d = new IsrMarkerDecoder();
    d.decode(encodeMarkerWord(15, false, 100), 4, 5, F);
    d.reset();
    const m = d.decode(encodeMarkerWord(15, false, 100), 4, 0.25, F)!;
    expect(m.time).toBeCloseTo(0.25, 12);
  });
});

describe('upstream gap detection and timestamp drift', () => {
  // Simulate a target: markers every 250 us carry CYCCNT; ITM time is built from LTS deltas, each
  // one cycle short (the measured Cortex-M7 behaviour) unless corrected, with jittery delays.
  function simulate(opts: { bias: number; lose?: { atMarker: number; cycles: number } }) {
    const d = new IsrMarkerDecoder();
    let cyc = 0;
    let itm = 0; // ITM time in cycles as the viewer reconstructs it
    let lts = 0;
    let state = 7;
    const rnd = () => (state = (state * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let i = 0; i < 8000; i++) {
      const step = 4000; // 250 us at 16 MHz, covered by 4 timestamp packets
      for (let k = 0; k < 4; k++) {
        itm += step / 4 - 1 + opts.bias;
        lts++;
      }
      cyc += step;
      if (opts.lose && i === opts.lose.atMarker) itm -= opts.lose.cycles; // bytes (and their deltas) lost
      const delay = rnd() < 0.9 ? rnd() * 100 : rnd() * 16_000; // mostly < 6 us, sometimes up to 1 ms late
      d.decode(encodeMarkerWord(44, i % 2 === 1, cyc), 4, (itm + delay) / F, F, 0.02, lts);
    }
    return d;
  }

  it('reports no gaps and ~0 residual drift when the timestamp correction is right', () => {
    const d = simulate({ bias: 1 });
    expect(d.gaps).toBe(0);
    expect(d.residualPerLts(F)).not.toBeNull();
    expect(Math.abs(d.residualPerLts(F)!)).toBeLessThan(0.02);
  });

  it('measures the drift (1 cycle per timestamp packet) when uncorrected, without false gaps', () => {
    const d = simulate({ bias: 0 });
    expect(d.gaps).toBe(0);
    expect(d.residualPerLts(F)!).toBeCloseTo(1, 1);
  });

  it('detects bytes lost upstream and estimates the lost time', () => {
    const d = simulate({ bias: 1, lose: { atMarker: 2500, cycles: 32_000 } }); // 2 ms lost
    expect(d.gaps).toBe(1);
    expect(d.gapLostSec * 1e3).toBeGreaterThan(1.9);
    expect(d.gapLostSec * 1e3).toBeLessThan(2.1);
  });
});

describe('ItmDecoder timestamp correction', () => {
  it('adds ltsBias ticks per local timestamp packet', async () => {
    const { ItmDecoder } = await import('../../src/core/swo/itmDecoder');
    const times: number[] = [];
    const dec = new ItmDecoder((p) => { if (p.type === 'lts') times.push(p.time); }, { ltsBias: 1 });
    dec.feed(Uint8Array.from([...sync(), ...localTs(999), ...localTs(999), ...localTs(3)]));
    expect(times).toEqual([1000, 2000, 2004]);
  });
});
