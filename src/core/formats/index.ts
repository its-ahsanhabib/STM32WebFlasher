import { MemoryImage } from './image';
import { parseIntelHex } from './ihex';
import { parseSrec } from './srec';
import { parseElf } from './elf';

export { MemoryImage } from './image';
export type { Segment } from './image';
export { parseIntelHex, writeIntelHex } from './ihex';
export { parseSrec } from './srec';
export { parseElf } from './elf';

export type FileKind = 'hex' | 'srec' | 'elf' | 'bin';

export function detectKind(name: string, bytes: Uint8Array): FileKind {
  if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return 'elf';
  const ext = name.toLowerCase().split('.').pop() ?? '';
  if (['hex', 'ihex', 'ihx'].includes(ext)) return 'hex';
  if (['srec', 's19', 's28', 's37', 'mot', 's'].includes(ext)) return 'srec';
  if (['elf', 'axf', 'out'].includes(ext)) return 'elf';
  // content sniffing for text formats
  const head = new TextDecoder().decode(bytes.subarray(0, 64)).trimStart();
  if (/^:[0-9a-fA-F]{10}/.test(head)) return 'hex';
  if (/^S[0-9][0-9a-fA-F]{6}/.test(head)) return 'srec';
  return 'bin';
}

/** Parse any supported firmware file. `binAddress` is used for raw binaries. */
export function parseFirmware(name: string, bytes: Uint8Array, binAddress: number): { kind: FileKind; image: MemoryImage } {
  const kind = detectKind(name, bytes);
  switch (kind) {
    case 'hex':
      return { kind, image: parseIntelHex(new TextDecoder().decode(bytes)) };
    case 'srec':
      return { kind, image: parseSrec(new TextDecoder().decode(bytes)) };
    case 'elf':
      return { kind, image: parseElf(bytes) };
    default:
      return { kind, image: new MemoryImage([{ address: binAddress, data: bytes }]) };
  }
}
