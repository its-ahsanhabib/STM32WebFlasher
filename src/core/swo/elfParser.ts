// Copied from DD-SWOV (https://github.com/its-ahsanhabib/DD-SWOV, src/core/elfParser.ts @ 84abcf1, MIT).
// See src/core/swo/README.md before changing it.
/**
 * Pure TypeScript ELF32 parser: reads the section headers, the symbol table (.symtab/.strtab) and the
 * STM32 vector table (.isr_vector) to resolve addresses to function / variable names without any
 * external toolchain (no arm-none-eabi-nm).
 */

export type SymbolKind = 'func' | 'object';

export interface ElfSymbol {
  name: string;
  /** Start address (Thumb bit cleared for functions). */
  addr: number;
  size: number;
  /** Exclusive end address used for lookups (size, or next symbol start when size is 0). */
  end: number;
  kind: SymbolKind;
  /** 0 local, 1 global, 2 weak */
  bind: number;
}

export interface ElfSection {
  name: string;
  type: number;
  flags: number;
  addr: number;
  offset: number;
  size: number;
  link: number;
  entsize: number;
}

export interface ParsedElf {
  littleEndian: boolean;
  machine: number;
  entry: number;
  sections: ElfSection[];
  symbols: SymbolTable;
  /** Exception number -> handler symbol name, from the vector table (if found). */
  vectors: Map<number, string>;
}

const SHT_SYMTAB = 2;
const SHT_NOBITS = 8;
const STT_OBJECT = 1;
const STT_FUNC = 2;
const EM_ARM = 40;

const BIND_RANK = [1, 3, 2]; // prefer global > weak > local when several names share an address

function readCString(data: Uint8Array, start: number): string {
  let end = start;
  while (end < data.length && data[end] !== 0) end++;
  return new TextDecoder().decode(data.subarray(start, end));
}

export class SymbolTable {
  readonly functions: ElfSymbol[];
  readonly objects: ElfSymbol[];
  private readonly funcStarts: number[];
  private readonly objStarts: number[];

  constructor(functions: ElfSymbol[], objects: ElfSymbol[]) {
    this.functions = SymbolTable.normalize(functions);
    this.objects = SymbolTable.normalize(objects);
    this.funcStarts = this.functions.map((s) => s.addr);
    this.objStarts = this.objects.map((s) => s.addr);
  }

  /** Sort, de-duplicate aliases (keep the best-ranked name), fill in ends for size-0 symbols. */
  private static normalize(list: ElfSymbol[]): ElfSymbol[] {
    const sorted = [...list].sort((a, b) => a.addr - b.addr || BIND_RANK[b.bind] - BIND_RANK[a.bind] || b.size - a.size);
    const out: ElfSymbol[] = [];
    for (const s of sorted) {
      const prev = out[out.length - 1];
      if (prev && prev.addr === s.addr) {
        if (s.size > prev.size && prev.size === 0) prev.end = prev.addr + s.size;
        continue;
      }
      out.push({ ...s });
    }
    for (let i = 0; i < out.length; i++) {
      const s = out[i];
      if (s.size > 0) {
        s.end = s.addr + s.size;
      } else {
        const next = out[i + 1];
        s.end = next ? next.addr : s.addr + 4;
      }
    }
    return out;
  }

  private static find(list: ElfSymbol[], starts: number[], addr: number): ElfSymbol | undefined {
    let lo = 0;
    let hi = starts.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] <= addr) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    // Walk back a little in case an enclosing (larger) symbol precedes a smaller adjacent one.
    for (let i = idx; i >= 0 && i > idx - 4; i--) {
      const s = list[i];
      if (addr >= s.addr && addr < s.end) return s;
    }
    return undefined;
  }

  lookupFunction(addr: number): ElfSymbol | undefined {
    return SymbolTable.find(this.functions, this.funcStarts, (addr & ~1) >>> 0);
  }

  lookupObject(addr: number): ElfSymbol | undefined {
    return SymbolTable.find(this.objects, this.objStarts, addr >>> 0);
  }

  /** "name+0x12" style description of an address (function first, then data object). */
  describe(addr: number): string | undefined {
    const s = this.lookupFunction(addr) ?? this.lookupObject(addr);
    if (!s) return undefined;
    const off = ((addr & (s.kind === 'func' ? ~1 : ~0)) >>> 0) - s.addr;
    return off ? `${s.name}+0x${off.toString(16)}` : s.name;
  }

  findByName(name: string): ElfSymbol | undefined {
    return this.functions.find((s) => s.name === name) ?? this.objects.find((s) => s.name === name);
  }

  get size(): number {
    return this.functions.length + this.objects.length;
  }
}

export function parseElf(input: Uint8Array): ParsedElf {
  const data = input;
  if (data.length < 52 || data[0] !== 0x7f || data[1] !== 0x45 || data[2] !== 0x4c || data[3] !== 0x46) {
    throw new Error('Not an ELF file (bad magic)');
  }
  if (data[4] !== 1) throw new Error('Only ELF32 files are supported (Cortex-M firmware is ELF32)');
  const le = data[5] === 1;
  if (data[5] !== 1 && data[5] !== 2) throw new Error('Unknown ELF data encoding');
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u16 = (o: number) => dv.getUint16(o, le);
  const u32 = (o: number) => dv.getUint32(o, le);

  const machine = u16(18);
  const entry = u32(24);
  const shoff = u32(32);
  const shentsize = u16(46);
  const shnum = u16(48);
  const shstrndx = u16(50);
  if (shoff === 0 || shnum === 0) throw new Error('ELF has no section headers (stripped?)');
  if (shoff + shnum * shentsize > data.length) throw new Error('ELF section header table is truncated');

  const raw: Omit<ElfSection, 'name'>[] = [];
  const nameOffs: number[] = [];
  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * shentsize;
    nameOffs.push(u32(o));
    raw.push({
      type: u32(o + 4),
      flags: u32(o + 8),
      addr: u32(o + 12),
      offset: u32(o + 16),
      size: u32(o + 20),
      link: u32(o + 24),
      entsize: u32(o + 36),
    });
  }
  const shstr = raw[shstrndx];
  const sections: ElfSection[] = raw.map((s, i) => ({
    ...s,
    name: shstr && shstr.offset + nameOffs[i] < data.length ? readCString(data, shstr.offset + nameOffs[i]) : '',
  }));

  const functions: ElfSymbol[] = [];
  const objects: ElfSymbol[] = [];
  const symtab = sections.find((s) => s.type === SHT_SYMTAB);
  if (symtab) {
    const strtab = sections[symtab.link];
    const entsize = symtab.entsize || 16;
    const count = Math.floor(symtab.size / entsize);
    for (let i = 1; i < count; i++) {
      const o = symtab.offset + i * entsize;
      if (o + 16 > data.length) break;
      const nameOff = u32(o);
      let value = u32(o + 4);
      const size = u32(o + 8);
      const info = data[o + 12];
      const shndx = u16(o + 14);
      const type = info & 0x0f;
      const bind = info >> 4;
      if (shndx === 0 || (type !== STT_FUNC && type !== STT_OBJECT)) continue;
      const name = strtab ? readCString(data, strtab.offset + nameOff) : '';
      if (!name || name.startsWith('$')) continue; // ARM mapping symbols ($t, $d, $a)
      if (type === STT_FUNC) value = (value & ~1) >>> 0; // clear Thumb bit
      const sym: ElfSymbol = { name, addr: value, size, end: value + size, kind: type === STT_FUNC ? 'func' : 'object', bind: Math.min(bind, 2) };
      (type === STT_FUNC ? functions : objects).push(sym);
    }
  }
  const symbols = new SymbolTable(functions, objects);

  // Vector table: STM32 startup files place it in ".isr_vector" (CubeMX / CubeIDE convention).
  const vectors = new Map<number, string>();
  const vt = sections.find((s) => s.name === '.isr_vector' && s.type !== SHT_NOBITS);
  if (vt && vt.offset + vt.size <= data.length) {
    const words = Math.min(Math.floor(vt.size / 4), 512);
    // Slot 0 is the initial stack pointer; slot n is the handler of exception number n.
    for (let i = 1; i < words; i++) {
      const target = u32(vt.offset + i * 4);
      if (target === 0) continue;
      const fn = symbols.lookupFunction(target);
      if (fn) vectors.set(i, fn.name);
    }
  }

  return { littleEndian: le, machine, entry, sections, symbols, vectors };
}

export function isArmElf(elf: ParsedElf): boolean {
  return elf.machine === EM_ARM;
}
