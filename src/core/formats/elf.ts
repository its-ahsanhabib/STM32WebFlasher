import { MemoryImage, Segment } from './image';

const PT_LOAD = 1;

/** Parse a 32-bit little-endian ELF; loads PT_LOAD segments at their physical (LMA) address. */
export function parseElf(buf: Uint8Array): MemoryImage {
  if (buf.length < 52 || buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
    throw new Error('Not an ELF file');
  }
  if (buf[4] !== 1) throw new Error('Only 32-bit ELF files are supported');
  if (buf[5] !== 1) throw new Error('Only little-endian ELF files are supported');
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const entry = dv.getUint32(24, true);
  const phoff = dv.getUint32(28, true);
  const phentsize = dv.getUint16(42, true);
  const phnum = dv.getUint16(44, true);

  const segments: Segment[] = [];
  for (let i = 0; i < phnum; i++) {
    const o = phoff + i * phentsize;
    if (o + 32 > buf.length) throw new Error('Truncated ELF program header');
    const type = dv.getUint32(o, true);
    const offset = dv.getUint32(o + 4, true);
    const paddr = dv.getUint32(o + 12, true);
    const filesz = dv.getUint32(o + 16, true);
    if (type !== PT_LOAD || filesz === 0) continue;
    if (offset + filesz > buf.length) throw new Error('Truncated ELF segment');
    segments.push({ address: paddr, data: buf.slice(offset, offset + filesz) });
  }
  if (!segments.length) throw new Error('ELF has no loadable segments');
  return new MemoryImage(segments, entry);
}
