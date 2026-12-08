import { describe, expect, it } from 'vitest';
import { MemoryImage, parseElf, parseFirmware, parseIntelHex, parseSrec, writeIntelHex, detectKind } from '../src/core/formats';

describe('Intel HEX', () => {
  const hex = [
    ':020000040800F2',
    ':10000000000102030405060708090A0B0C0D0E0F78',
    ':0400100010111213A6',
    ':0400000508000131BD',
    ':00000001FF',
  ].join('\n');

  it('parses extended linear address, data and entry', () => {
    const img = parseIntelHex(hex);
    expect(img.segments).toHaveLength(1);
    expect(img.start).toBe(0x08000000);
    expect(img.byteCount).toBe(20);
    expect(img.segments[0].data[19]).toBe(0x13);
    expect(img.entry).toBe(0x08000131);
  });

  it('rejects bad checksums', () => {
    expect(() => parseIntelHex(':0400100010111213A7\n:00000001FF')).toThrow(/checksum/);
  });

  it('round-trips through the writer, across a 64K boundary', () => {
    const data = new Uint8Array(300).map((_, i) => i & 0xff);
    const img = new MemoryImage([{ address: 0x0800ff80, data }], 0x08000101);
    const back = parseIntelHex(writeIntelHex(img));
    expect(back.start).toBe(0x0800ff80);
    expect(Array.from(back.segments[0].data)).toEqual(Array.from(data));
    expect(back.entry).toBe(0x08000101);
  });
});

describe('S-record', () => {
  it('parses S3 records and S7 entry', () => {
    // S3 with address 08000000 and 4 bytes DEADBEEF
    const body = [0x09, 0x08, 0x00, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef];
    const ck = ~body.reduce((a, b) => a + b, 0) & 0xff;
    const s3 = 'S3' + body.map((b) => b.toString(16).padStart(2, '0')).join('') + ck.toString(16).padStart(2, '0');
    const s7b = [0x05, 0x08, 0x00, 0x00, 0x04];
    const s7 = 'S7' + s7b.map((b) => b.toString(16).padStart(2, '0')).join('') + (~s7b.reduce((a, b) => a + b, 0) & 0xff).toString(16).padStart(2, '0');
    const img = parseSrec(`${s3}\n${s7}\n`);
    expect(img.start).toBe(0x08000000);
    expect(Array.from(img.segments[0].data)).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(img.entry).toBe(0x08000004);
  });
});

describe('ELF', () => {
  function makeElf(): Uint8Array {
    const b = new Uint8Array(52 + 32 + 8);
    const dv = new DataView(b.buffer);
    b.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
    dv.setUint16(16, 2, true); // ET_EXEC
    dv.setUint16(18, 40, true); // ARM
    dv.setUint32(24, 0x08000009, true); // entry
    dv.setUint32(28, 52, true); // phoff
    dv.setUint16(42, 32, true);
    dv.setUint16(44, 1, true);
    // PT_LOAD: vaddr 0x20000000 (RAM, VMA) but paddr 0x08000000 (LMA)
    dv.setUint32(52, 1, true);
    dv.setUint32(56, 84, true);
    dv.setUint32(60, 0x20000000, true);
    dv.setUint32(64, 0x08000000, true);
    dv.setUint32(68, 8, true);
    dv.setUint32(72, 8, true);
    b.set([1, 2, 3, 4, 5, 6, 7, 8], 84);
    return b;
  }
  it('loads PT_LOAD at the physical address', () => {
    const img = parseElf(makeElf());
    expect(img.start).toBe(0x08000000);
    expect(img.byteCount).toBe(8);
    expect(img.entry).toBe(0x08000009);
  });
  it('is detected by magic regardless of extension', () => {
    expect(detectKind('firmware.bin', makeElf())).toBe('elf');
  });
});

describe('MemoryImage', () => {
  it('merges adjacent and rejects overlapping segments', () => {
    const a = new MemoryImage([
      { address: 0x10, data: new Uint8Array([1, 2]) },
      { address: 0x12, data: new Uint8Array([3]) },
    ]);
    expect(a.segments).toHaveLength(1);
    expect(() => new MemoryImage([
      { address: 0, data: new Uint8Array(4) },
      { address: 2, data: new Uint8Array(4) },
    ])).toThrow(/Overlapping/);
  });
  it('treats unknown files as raw binary at the given address', () => {
    const { kind, image } = parseFirmware('app.bin', new Uint8Array([9, 9, 9, 9]), 0x08004000);
    expect(kind).toBe('bin');
    expect(image.start).toBe(0x08004000);
  });
});
