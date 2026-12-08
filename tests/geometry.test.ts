import { describe, expect, it } from 'vitest';
import { findDevice } from '../src/core/targets/devices';
import { assertImageInFlash, f4Layout, planErase } from '../src/core/targets/geometry';
import { MemoryImage } from '../src/core/formats';
import { alignImage } from '../src/core/flasher/operations';
import { parseDfuseLayout } from '../src/core/protocols/dfu/layout';
import { geometryFromDfu } from '../src/core/flasher/dfu-programmer';

describe('device database', () => {
  it('knows common parts', () => {
    expect(findDevice(0x410)?.family).toBe('F1');
    expect(findDevice(0x431)?.name).toMatch(/F411/);
    expect(findDevice(0x10006431)?.family).toBe('F4'); // full IDCODE with revision bits
  });
  it('H7 sectors are 128 KB', () => {
    const geo = findDevice(0x450)!.layout(2048 * 1024);
    expect(geo.sectors[0].size).toBe(128 * 1024);
    expect(geo.sectors).toHaveLength(16);
  });
});

describe('F4 layout', () => {
  it('512 KB → 8 sectors 16/16/16/16/64/128/128/128', () => {
    const g = f4Layout(512 * 1024);
    expect(g.sectors.map((s) => s.size / 1024)).toEqual([16, 16, 16, 16, 64, 128, 128, 128]);
    expect(g.size).toBe(512 * 1024);
  });
  it('2 MB dual bank numbers bank-2 sectors from 12 at 0x08100000', () => {
    const g = f4Layout(2048 * 1024);
    const s12 = g.sectors.find((s) => s.index === 12)!;
    expect(s12.address).toBe(0x08100000);
    expect(g.sectors).toHaveLength(24);
  });
});

describe('erase planning', () => {
  const g = f4Layout(512 * 1024);
  it('selects only touched sectors', () => {
    const img = new MemoryImage([
      { address: 0x08000000, data: new Uint8Array(100) },
      { address: 0x08010000, data: new Uint8Array(0x10001) }, // 64K sector 4 + 1 byte into sector 5
    ]);
    expect(planErase(g, img).map((s) => s.index)).toEqual([0, 4, 5]);
  });
  it('refuses data outside flash', () => {
    const img = new MemoryImage([{ address: 0x20000000, data: new Uint8Array(4) }]);
    expect(() => assertImageInFlash(g, img)).toThrow(/outside flash/);
  });
});

describe('alignImage', () => {
  it('pads to unit with 0xFF and merges segments sharing a unit', () => {
    const img = new MemoryImage([
      { address: 0x08000001, data: new Uint8Array([0xaa]) },
      { address: 0x08000006, data: new Uint8Array([0xbb, 0xcc, 0xdd]) },
    ]);
    const a = alignImage(img, 8);
    expect(a.segments).toHaveLength(1);
    expect(a.start).toBe(0x08000000);
    expect(a.end).toBe(0x08000010);
    expect(Array.from(a.segments[0].data.subarray(0, 9))).toEqual([0xff, 0xaa, 0xff, 0xff, 0xff, 0xff, 0xbb, 0xcc, 0xdd]);
  });
});

describe('DfuSe layout string', () => {
  it('parses F4 internal flash', () => {
    const l = parseDfuseLayout('@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg')!;
    expect(l.name).toBe('Internal Flash');
    expect(l.sectors).toHaveLength(12);
    expect(l.sectors[4]).toMatchObject({ address: 0x08010000, size: 64 * 1024, writable: true, erasable: true });
    const g = geometryFromDfu(l);
    expect(g.size).toBe(1024 * 1024);
  });
  it('parses read-only option bytes and multiple regions', () => {
    const l = parseDfuseLayout('@Option Bytes  /0x1FFFC000/01*016 e')!;
    expect(l.sectors[0]).toMatchObject({ address: 0x1fffc000, size: 16, readable: true, erasable: false, writable: true });
    const m = parseDfuseLayout('@Internal Flash /0x08000000/2*2Kg/0x08001000/1*4Ka')!;
    expect(m.sectors.map((s) => s.address)).toEqual([0x08000000, 0x08000800, 0x08001000]);
    expect(m.sectors[2].writable).toBe(false);
  });
});
