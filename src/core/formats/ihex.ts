import { hex8 } from '../util/bytes';
import { MemoryImage, Segment } from './image';

/** Parse Intel HEX (record types 00-05). */
export function parseIntelHex(text: string): MemoryImage {
  const segments: Segment[] = [];
  let base = 0;
  let entry: number | undefined;
  let cur: { address: number; bytes: number[] } | null = null;
  let sawEof = false;

  const flush = () => {
    if (cur && cur.bytes.length) segments.push({ address: cur.address, data: Uint8Array.from(cur.bytes) });
    cur = null;
  };

  const lines = text.split(/\r?\n/);
  for (let ln = 0; ln < lines.length; ln++) {
    const line = lines[ln].trim();
    if (!line) continue;
    if (sawEof) break;
    if (line[0] !== ':') throw new Error(`HEX line ${ln + 1}: missing ':'`);
    const hex = line.slice(1);
    if (hex.length % 2 || !/^[0-9a-fA-F]+$/.test(hex)) throw new Error(`HEX line ${ln + 1}: bad characters`);
    const b: number[] = [];
    for (let i = 0; i < hex.length; i += 2) b.push(parseInt(hex.substr(i, 2), 16));
    const len = b[0];
    if (b.length !== len + 5) throw new Error(`HEX line ${ln + 1}: length mismatch`);
    const sum = b.reduce((a, v) => a + v, 0) & 0xff;
    if (sum !== 0) throw new Error(`HEX line ${ln + 1}: checksum error`);
    const offset = (b[1] << 8) | b[2];
    const type = b[3];
    const data = b.slice(4, 4 + len);

    switch (type) {
      case 0x00: {
        const a = (base + offset) >>> 0;
        if (cur && cur.address + cur.bytes.length === a) cur.bytes.push(...data);
        else {
          flush();
          cur = { address: a, bytes: [...data] };
        }
        break;
      }
      case 0x01:
        sawEof = true;
        break;
      case 0x02:
        base = ((data[0] << 8) | data[1]) * 16;
        break;
      case 0x04:
        base = (((data[0] << 8) | data[1]) << 16) >>> 0;
        break;
      case 0x03:
        entry = ((data[0] << 8) | data[1]) * 16 + ((data[2] << 8) | data[3]);
        break;
      case 0x05:
        entry = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
        break;
      default:
        throw new Error(`HEX line ${ln + 1}: unknown record type ${type}`);
    }
  }
  flush();
  return new MemoryImage(segments, entry);
}

function record(type: number, offset: number, data: ArrayLike<number>): string {
  const bytes = [data.length, (offset >> 8) & 0xff, offset & 0xff, type, ...Array.from(data)];
  const sum = (0x100 - (bytes.reduce((a, v) => a + v, 0) & 0xff)) & 0xff;
  return ':' + bytes.map(hex8).join('') + hex8(sum);
}

/** Serialize to Intel HEX (32-bit linear addressing, 16-byte records). */
export function writeIntelHex(image: MemoryImage, recordSize = 16): string {
  const out: string[] = [];
  let upper = -1;
  for (const seg of image.segments) {
    let a = seg.address;
    let i = 0;
    while (i < seg.data.length) {
      const hi = a >>> 16;
      if (hi !== upper) {
        out.push(record(0x04, 0, [(hi >> 8) & 0xff, hi & 0xff]));
        upper = hi;
      }
      // don't cross a 64K boundary within one record
      const n = Math.min(recordSize, seg.data.length - i, 0x10000 - (a & 0xffff));
      out.push(record(0x00, a & 0xffff, seg.data.subarray(i, i + n)));
      a += n;
      i += n;
    }
  }
  if (image.entry !== undefined) {
    const e = image.entry;
    out.push(record(0x05, 0, [(e >>> 24) & 0xff, (e >>> 16) & 0xff, (e >>> 8) & 0xff, e & 0xff]));
  }
  out.push(record(0x01, 0, []));
  return out.join('\n') + '\n';
}
