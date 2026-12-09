import { describe, expect, it } from 'vitest';
import { ItmDecoder, type ItmDecoderOptions, type ItmPacket } from '../../src/core/swo/itmDecoder';
import * as E from '../../src/core/swo/itmEncoder';

function decode(bytes: number[] | Uint8Array, opts?: ItmDecoderOptions, chunks?: number[]) {
  const out: ItmPacket[] = [];
  const d = new ItmDecoder((p) => out.push(p), opts);
  const data = Uint8Array.from(bytes);
  if (!chunks) {
    d.feed(data);
  } else {
    let pos = 0;
    let i = 0;
    while (pos < data.length) {
      const n = Math.max(1, chunks[i++ % chunks.length]);
      d.feed(data.subarray(pos, pos + n));
      pos += n;
    }
  }
  d.flush();
  return { packets: out, decoder: d };
}

const of = <T extends ItmPacket['type']>(ps: ItmPacket[], type: T) =>
  ps.filter((p): p is Extract<ItmPacket, { type: T }> => p.type === type);

/** Strip offsets so packets from differently chunked runs can be compared. */
const shape = (ps: ItmPacket[]) => ps.map((p) => JSON.stringify(p));

describe('stimulus (software source) packets', () => {
  it('decodes 1-byte payloads', () => {
    const { packets } = decode(E.stim(0, 1, 0x41));
    expect(packets).toEqual([{ type: 'stim', port: 0, size: 1, value: 0x41, time: 0, o: 0, n: 2 }]);
  });

  it('decodes 2-byte little-endian payloads', () => {
    const { packets } = decode([0x2a, 0x34, 0x12]); // port 5, size 2
    expect(packets[0]).toMatchObject({ type: 'stim', port: 5, size: 2, value: 0x1234 });
  });

  it('decodes 4-byte payloads as unsigned 32-bit values', () => {
    const { packets } = decode([...E.stim(31, 4, 0x12345678), ...E.stim(7, 4, 0xffffffff)]);
    expect(packets[0]).toMatchObject({ port: 31, size: 4, value: 0x12345678 });
    expect(packets[1]).toMatchObject({ port: 7, size: 4, value: 4294967295 });
  });

  it('round-trips float32 payloads', () => {
    const { packets } = decode(E.stim(1, 4, E.f32bits(-1.5)));
    const dv = new DataView(new ArrayBuffer(4));
    dv.setUint32(0, (packets[0] as { value: number }).value, true);
    expect(dv.getFloat32(0, true)).toBe(-1.5);
  });

  it('applies the stimulus port page from extension packets', () => {
    const { packets } = decode([...E.stimPage(1), ...E.stim(2, 1, 0x55)]);
    expect(of(packets, 'ext')[0]).toMatchObject({ page: 1, sh: 0 });
    expect(of(packets, 'stim')[0]).toMatchObject({ port: 34, value: 0x55 });
  });

  it('decodes multi-byte extension payloads', () => {
    const { packets } = decode([...E.stimPage(9), ...E.stim(0, 1, 1)]);
    expect(of(packets, 'ext')[0].page).toBe(9);
    expect(of(packets, 'stim')[0].port).toBe(9 * 32);
  });
});

describe('chunk boundaries', () => {
  // A timestamp right after the sync makes deferred stamping deterministic: before the first
  // timestamp the decoder cannot know whether one will follow, so it releases packets per chunk.
  const stream = [
    ...E.sync(),
    ...E.localTs(1),
    ...E.stim(0, 1, 0x48),
    ...E.localTs(3),
    ...E.stim(1, 4, E.f32bits(3.25)),
    ...E.localTs(1000),
    ...E.exception(15, 1),
    ...E.localTs(70000),
    ...E.exception(15, 2),
    ...E.exception(0, 3),
    ...E.pcSample(0x08000421),
    ...E.pcSleep(),
    ...E.overflow(),
    ...E.dataValue(1, true, 4, 0xdeadbeef),
    ...E.dataPc(0, 0x08001234),
    ...E.dataAddr(2, 0x0010),
    ...E.gts1(0x1abcdef),
    ...E.gts2(0x15),
    ...E.eventCounter(0x21),
    ...E.stim(9, 2, 0xbeef),
    ...E.localTs(5),
  ];
  const reference = shape(decode(stream).packets);

  it('produces identical packets when fed one byte at a time', () => {
    expect(shape(decode(stream, undefined, [1]).packets)).toEqual(reference);
  });

  it('produces identical packets for arbitrary split patterns', () => {
    for (const pattern of [[2], [3], [5, 1], [7, 2, 1], [13], [1, 4, 9, 2]]) {
      expect(shape(decode(stream, undefined, pattern).packets)).toEqual(reference);
    }
  });

  it('produces identical packets for random splits (fuzz)', () => {
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let run = 0; run < 50; run++) {
      const pattern = Array.from({ length: 16 }, () => 1 + Math.floor(rnd() * 12));
      expect(shape(decode(stream, undefined, pattern).packets)).toEqual(reference);
    }
  });

  it('decodes every packet in the reference stream', () => {
    const { packets, decoder } = decode(stream);
    expect(of(packets, 'invalid')).toHaveLength(0);
    expect(decoder.stats.syncs).toBe(1);
    expect(decoder.stats.overflows).toBe(1);
    expect(of(packets, 'stim')).toHaveLength(3);
  });
});

describe('synchronization', () => {
  it('recognises a sync packet (5 zero bytes + 0x80)', () => {
    const { packets, decoder } = decode(E.sync());
    expect(packets).toEqual([{ type: 'sync', o: 0, n: 6 }]);
    expect(decoder.stats.syncs).toBe(1);
  });

  it('accepts longer zero runs as a single sync', () => {
    const { packets } = decode([0, 0, 0, 0, 0, 0, 0, 0, 0x80]);
    expect(packets).toEqual([{ type: 'sync', o: 0, n: 9 }]);
  });

  it('rejects too-short zero runs', () => {
    const { packets, decoder } = decode([0, 0, 0, 0x80, ...E.stim(0, 1, 0x41)]);
    expect(of(packets, 'sync')).toHaveLength(0);
    expect(decoder.stats.invalid).toBeGreaterThan(0);
    // ...but the decoder resumes header parsing afterwards.
    expect(of(packets, 'stim')[0]).toMatchObject({ port: 0, value: 0x41 });
  });

  it('recovers after garbage bytes (lenient mode)', () => {
    const garbage = [0x80, 0x90, 0xa4, 0xb0, 0x80];
    const good = Array.from({ length: 10 }, (_, i) => E.stim(0, 1, 0x30 + i)).flat();
    const { packets, decoder } = decode([...garbage, ...E.sync(), ...good]);
    expect(decoder.stats.syncLosses).toBe(1);
    expect(decoder.inSync).toBe(true);
    const stims = of(packets, 'stim');
    expect(stims.slice(-10).map((p) => p.value)).toEqual(good.filter((_, i) => i % 2 === 1));
  });

  it('declares sync recovered after a run of good packets even without a sync packet', () => {
    const good = Array.from({ length: 10 }, (_, i) => E.stim(0, 1, 0x30 + i)).flat();
    const { decoder } = decode([0x80, ...good]);
    expect(decoder.stats.syncLosses).toBe(1);
    expect(decoder.inSync).toBe(true);
  });

  it('strict mode discards data until a sync packet', () => {
    const before = E.stim(0, 1, 0x11);
    const after = E.stim(0, 1, 0x22);
    const { packets, decoder } = decode([0x80, ...before, ...E.sync(), ...after], { strictSync: true });
    const stims = of(packets, 'stim');
    expect(stims).toHaveLength(1);
    expect(stims[0].value).toBe(0x22);
    expect(decoder.stats.syncs).toBe(1);
  });

  it('ignores stimulus page changes while sync is lost (corrupted bytes)', () => {
    const { packets } = decode([0x80, ...E.stimPage(2), ...E.stim(1, 1, 0x41)]);
    expect(of(packets, 'stim')[0].port).toBe(1);
  });

  it('resets the stimulus page on a sync packet', () => {
    const { packets } = decode([...E.stimPage(2), ...E.stim(1, 1, 1), ...E.sync(), ...E.stim(1, 1, 2)]);
    expect(of(packets, 'stim').map((p) => p.port)).toEqual([65, 1]);
  });

  it('finds sync when the zeros start inside a payload', () => {
    // 0x01 0x00 is a 1-byte stimulus packet with value 0; the remaining zeros + 0x80 still sync.
    const { packets } = decode([0x01, 0x00, 0, 0, 0, 0, 0, 0x80, ...E.stim(3, 1, 0x7a)]);
    expect(of(packets, 'sync')).toHaveLength(1);
    expect(of(packets, 'stim').pop()).toMatchObject({ port: 3, value: 0x7a });
  });
});

describe('overflow', () => {
  it('counts overflow packets', () => {
    const { packets, decoder } = decode([...E.overflow(), ...E.stim(0, 1, 1), ...E.overflow()]);
    expect(of(packets, 'overflow')).toHaveLength(2);
    expect(decoder.stats.overflows).toBe(2);
  });
});

describe('timestamps', () => {
  it('decodes single-byte local timestamps (format 2)', () => {
    const { packets } = decode([0x30]);
    expect(packets[0]).toMatchObject({ type: 'lts', delta: 3, tc: 0, time: 3 });
  });

  it('decodes multi-byte local timestamps (format 1) with TC', () => {
    const { packets } = decode([0xd0, 0x85, 0x01]); // TC = 1, delta = 5 + 1*128
    expect(packets[0]).toMatchObject({ type: 'lts', delta: 133, tc: 1 });
  });

  it('decodes 4-byte local timestamps', () => {
    const { packets } = decode(E.localTs(200_000_000));
    expect(packets[0]).toMatchObject({ type: 'lts', delta: 200_000_000 });
  });

  it('stamps packets with the timestamp packet that follows them', () => {
    const { packets } = decode([...E.stim(1, 1, 1), ...E.localTs(100), ...E.stim(1, 1, 2), ...E.localTs(50)]);
    const stims = of(packets, 'stim');
    expect(stims[0].time).toBe(100);
    expect(stims[1].time).toBe(150);
    // Ordering is preserved.
    expect(packets.map((p) => p.type)).toEqual(['stim', 'lts', 'stim', 'lts']);
  });

  it('can stamp immediately instead (deferTimestamps = false)', () => {
    const { packets } = decode([...E.localTs(10), ...E.stim(1, 1, 1), ...E.localTs(5)], { deferTimestamps: false });
    expect(of(packets, 'stim')[0].time).toBe(10);
  });

  it('holds packets across chunks until the timestamp arrives', () => {
    const out: ItmPacket[] = [];
    const d = new ItmDecoder((p) => out.push(p));
    d.feed(Uint8Array.from(E.localTs(10)));
    d.feed(Uint8Array.from(E.stim(0, 1, 0x41)));
    expect(of(out, 'stim')).toHaveLength(0);
    expect(d.pendingCount).toBe(1);
    d.feed(Uint8Array.from(E.localTs(20)));
    expect(of(out, 'stim')[0].time).toBe(30);
  });

  it('decodes global timestamps', () => {
    const { packets, decoder } = decode([...E.gts1(0x1abcdef, false, true), ...E.gts2(0x15)]);
    expect(of(packets, 'gts1')[0]).toMatchObject({ value: 0x1abcdef, wrap: false, clkch: true });
    expect(of(packets, 'gts2')[0].value).toBe(0x15);
    expect(decoder.globalTime).toBe(0x15 * 2 ** 26 + 0x1abcdef);
  });

  it('flags malformed continuation sequences', () => {
    const { decoder } = decode([0xc0, 0x80, 0x80, 0x80, 0x80]);
    expect(decoder.stats.invalid).toBe(1);
  });
});

describe('DWT hardware source packets', () => {
  it('decodes exception trace enter / exit / return', () => {
    const { packets } = decode([...E.exception(15, 1), ...E.exception(15, 2), ...E.exception(0, 3), ...E.exception(0x110, 1)]);
    expect(of(packets, 'exc').map((p) => [p.exc, p.fn])).toEqual([
      [15, 1],
      [15, 2],
      [0, 3],
      [0x110, 1],
    ]);
  });

  it('decodes PC samples and sleep samples', () => {
    const { packets } = decode([...E.pcSample(0x08000421), ...E.pcSleep()]);
    const pcs = of(packets, 'pc');
    expect(pcs[0]).toMatchObject({ pc: 0x08000421, sleep: false, n: 5 });
    expect(pcs[1]).toMatchObject({ sleep: true, n: 2 });
  });

  it('decodes data trace PC, address and value packets for all comparators', () => {
    const bytes: number[] = [];
    for (let c = 0; c < 4; c++) {
      bytes.push(...E.dataPc(c, 0x08000100 + c), ...E.dataAddr(c, 0x40 + c), ...E.dataValue(c, c % 2 === 1, 2, 0x1000 + c));
    }
    const { packets } = decode(bytes);
    expect(of(packets, 'dataPc').map((p) => [p.comp, p.pc])).toEqual([0, 1, 2, 3].map((c) => [c, 0x08000100 + c]));
    expect(of(packets, 'dataAddr').map((p) => [p.comp, p.addr])).toEqual([0, 1, 2, 3].map((c) => [c, 0x40 + c]));
    expect(of(packets, 'dataVal').map((p) => [p.comp, p.write, p.size, p.value])).toEqual(
      [0, 1, 2, 3].map((c) => [c, c % 2 === 1, 2, 0x1000 + c]),
    );
  });

  it('uses the documented header bytes', () => {
    expect(E.exception(15, 1)[0]).toBe(0x0e);
    expect(E.pcSample(0)[0]).toBe(0x17);
    expect(E.pcSleep()[0]).toBe(0x15);
    expect(E.dataValue(1, true, 4, 0)[0]).toBe(0x9f);
    expect(E.dataPc(0, 0)[0]).toBe(0x47);
    expect(E.dataAddr(2, 0)[0]).toBe(0x6e);
  });

  it('decodes event counter packets', () => {
    const { packets } = decode(E.eventCounter(0x21));
    expect(packets[0]).toMatchObject({ type: 'event', flags: 0x21 });
  });

  it('passes through unknown discriminators without losing sync', () => {
    const { packets } = decode([...E.hw(5, 2, 0xabcd), ...E.stim(0, 1, 0x41)]);
    expect(packets[0]).toMatchObject({ type: 'hw', disc: 5, value: 0xabcd });
    expect(packets[1]).toMatchObject({ type: 'stim', value: 0x41 });
  });
});

describe('packet offsets', () => {
  it('reports byte offsets and lengths for annotation', () => {
    const { packets } = decode([...E.stim(0, 1, 0x41), ...E.pcSample(0x08000000), ...E.localTs(1000)]);
    expect(packets.map((p) => [p.o, p.n])).toEqual([
      [0, 2],
      [2, 5],
      [7, 3],
    ]);
  });
});
