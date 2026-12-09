import { describe, expect, it } from 'vitest';
import { TpiuDeformatter } from '../../src/core/swo/tpiuDeformatter';
import { TpiuFramer, TPIU_FULL_SYNC } from '../../src/core/swo/itmEncoder';

function payload(n: number, seed = 1): number[] {
  let s = seed;
  return Array.from({ length: n }, () => (s = (s * 73 + 41) & 0xff));
}

function strip(bytes: number[], chunk = bytes.length, opts?: ConstructorParameters<typeof TpiuDeformatter>[0]) {
  const d = new TpiuDeformatter(opts);
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i += chunk) out.push(...d.feed(Uint8Array.from(bytes.slice(i, i + chunk))));
  return { out, d };
}

describe('TPIU deformatter', () => {
  it('round-trips data of every length through the framer', () => {
    for (let n = 1; n <= 60; n++) {
      const data = payload(n, n);
      const framed = new TpiuFramer(1, 4).frame(data);
      expect(strip(framed).out).toEqual(data);
    }
  });

  it('preserves odd LSBs carried in the aux byte', () => {
    const data = Array.from({ length: 28 }, (_, i) => (i * 2 + 1) & 0xff); // all odd values
    expect(strip(new TpiuFramer().frame(data)).out).toEqual(data);
  });

  it('handles arbitrary chunk boundaries', () => {
    const data = payload(500);
    const framed = new TpiuFramer(1, 8).frame(data);
    for (const chunk of [1, 3, 7, 16, 33]) expect(strip(framed, chunk).out).toEqual(data);
  });

  it('waits for a full sync before decoding', () => {
    const data = payload(30);
    const framed = new TpiuFramer(1, 1000).frame(data); // single sync at the very start
    const garbage = [0x12, 0x34, 0x56];
    const { out, d } = strip([...garbage, ...framed]);
    expect(out).toEqual(data);
    expect(d.stats.syncs).toBe(1);
  });

  it('filters by trace source ID', () => {
    const itm = payload(20, 3);
    const etm = payload(20, 9);
    const framed = [...new TpiuFramer(1).frame(itm), ...new TpiuFramer(2).frame(etm)];
    expect(strip(framed).out).toEqual(itm);
    expect(strip(framed, framed.length, { streamId: 2 }).out).toEqual(etm);
  });

  it('skips half-word syncs at frame boundaries', () => {
    const data = payload(14);
    const framed = new TpiuFramer(1).frame(data);
    const withHalf = [...framed.slice(0, 4), 0xff, 0x7f, ...framed.slice(4)];
    expect(strip(withHalf).out).toEqual(data);
  });

  it('can assume alignment when the TPIU never sends syncs', () => {
    const data = payload(28);
    const framed = new TpiuFramer(1).frame(data).slice(TPIU_FULL_SYNC.length);
    expect(strip(framed, framed.length, { assumeAligned: true }).out).toEqual(data);
  });
});
