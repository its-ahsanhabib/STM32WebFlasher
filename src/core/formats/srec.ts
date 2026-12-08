import { MemoryImage, Segment } from './image';

/** Parse Motorola S-record (S0-S9). */
export function parseSrec(text: string): MemoryImage {
  const segments: Segment[] = [];
  let entry: number | undefined;
  let cur: { address: number; bytes: number[] } | null = null;
  const flush = () => {
    if (cur && cur.bytes.length) segments.push({ address: cur.address, data: Uint8Array.from(cur.bytes) });
    cur = null;
  };

  const lines = text.split(/\r?\n/);
  for (let ln = 0; ln < lines.length; ln++) {
    const line = lines[ln].trim();
    if (!line) continue;
    if (line[0] !== 'S' && line[0] !== 's') throw new Error(`SREC line ${ln + 1}: missing 'S'`);
    const type = line[1];
    const hex = line.slice(2);
    if (hex.length % 2 || !/^[0-9a-fA-F]+$/.test(hex)) throw new Error(`SREC line ${ln + 1}: bad characters`);
    const b: number[] = [];
    for (let i = 0; i < hex.length; i += 2) b.push(parseInt(hex.substr(i, 2), 16));
    if (b[0] !== b.length - 1) throw new Error(`SREC line ${ln + 1}: length mismatch`);
    const sum = b.slice(0, -1).reduce((a, v) => a + v, 0);
    if (((~sum) & 0xff) !== b[b.length - 1]) throw new Error(`SREC line ${ln + 1}: checksum error`);

    const addrLen = { '0': 2, '1': 2, '2': 3, '3': 4, '5': 2, '6': 3, '7': 4, '8': 3, '9': 2 }[type];
    if (addrLen === undefined) throw new Error(`SREC line ${ln + 1}: unknown type S${type}`);
    let a = 0;
    for (let i = 0; i < addrLen; i++) a = a * 256 + b[1 + i];
    const data = b.slice(1 + addrLen, -1);

    if (type === '1' || type === '2' || type === '3') {
      if (cur && cur.address + cur.bytes.length === a) cur.bytes.push(...data);
      else {
        flush();
        cur = { address: a, bytes: [...data] };
      }
    } else if (type === '7' || type === '8' || type === '9') {
      entry = a;
    }
  }
  flush();
  return new MemoryImage(segments, entry);
}
