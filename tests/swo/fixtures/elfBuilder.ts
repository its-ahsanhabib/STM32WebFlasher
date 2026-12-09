/**
 * Minimal ELF32 (ARM, little-endian) writer with a symbol table and an .isr_vector section.
 * Used by unit tests and by the mock server to produce a firmware image matching its simulated PCs.
 */

export interface BuildSymbol {
  name: string;
  addr: number;
  size: number;
  kind: 'func' | 'object';
  /** 0 local, 1 global (default), 2 weak */
  bind?: 0 | 1 | 2;
}

export interface BuildElfOptions {
  symbols: BuildSymbol[];
  /** Vector table words (index 0 = initial SP, index n = handler address of exception n). */
  vectors?: number[];
  vectorAddr?: number;
  entry?: number;
}

function strtab(names: string[]): { bytes: Uint8Array; offs: number[] } {
  const enc = new TextEncoder();
  const parts: number[] = [0];
  const offs: number[] = [];
  for (const n of names) {
    offs.push(parts.length);
    parts.push(...enc.encode(n), 0);
  }
  return { bytes: Uint8Array.from(parts), offs };
}

const align4 = (n: number) => (n + 3) & ~3;

export function buildElf(opts: BuildElfOptions): Uint8Array {
  const vectors = opts.vectors ?? [];
  const vec = new Uint8Array(vectors.length * 4);
  const vdv = new DataView(vec.buffer);
  vectors.forEach((w, i) => vdv.setUint32(i * 4, w >>> 0, true));

  const symNames = strtab(opts.symbols.map((s) => s.name));
  const symtab = new Uint8Array((opts.symbols.length + 1) * 16);
  const sdv = new DataView(symtab.buffer);
  opts.symbols.forEach((s, i) => {
    const o = (i + 1) * 16;
    const type = s.kind === 'func' ? 2 : 1;
    const bind = s.bind ?? 1;
    sdv.setUint32(o, symNames.offs[i], true);
    sdv.setUint32(o + 4, (s.kind === 'func' ? s.addr | 1 : s.addr) >>> 0, true);
    sdv.setUint32(o + 8, s.size, true);
    symtab[o + 12] = (bind << 4) | type;
    symtab[o + 13] = 0;
    sdv.setUint16(o + 14, 2, true);
  });

  const shNames = strtab(['.isr_vector', '.text', '.symtab', '.strtab', '.shstrtab']);

  const vecOff = 52;
  const symOff = align4(vecOff + vec.length);
  const strOff = symOff + symtab.length;
  const shstrOff = strOff + symNames.bytes.length;
  const shoff = align4(shstrOff + shNames.bytes.length);
  const shnum = 6;
  const total = shoff + shnum * 40;

  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  out.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1], 0);
  dv.setUint16(16, 2, true); // ET_EXEC
  dv.setUint16(18, 40, true); // EM_ARM
  dv.setUint32(20, 1, true);
  dv.setUint32(24, opts.entry ?? 0x08000201, true);
  dv.setUint32(28, 0, true);
  dv.setUint32(32, shoff, true);
  dv.setUint32(36, 0x05000200, true);
  dv.setUint16(40, 52, true);
  dv.setUint16(42, 0, true);
  dv.setUint16(44, 0, true);
  dv.setUint16(46, 40, true);
  dv.setUint16(48, shnum, true);
  dv.setUint16(50, 5, true);

  out.set(vec, vecOff);
  out.set(symtab, symOff);
  out.set(symNames.bytes, strOff);
  out.set(shNames.bytes, shstrOff);

  const sh = (i: number, f: [number, number, number, number, number, number, number, number, number, number]) => {
    f.forEach((v, k) => dv.setUint32(shoff + i * 40 + k * 4, v >>> 0, true));
  };
  // name, type, flags, addr, offset, size, link, info, addralign, entsize
  sh(1, [shNames.offs[0], 1, 2, opts.vectorAddr ?? 0x08000000, vecOff, vec.length, 0, 0, 4, 0]);
  sh(2, [shNames.offs[1], 1, 6, 0x08000200, vecOff, 0, 0, 0, 4, 0]);
  sh(3, [shNames.offs[2], 2, 0, 0, symOff, symtab.length, 4, 1, 4, 16]);
  sh(4, [shNames.offs[3], 3, 0, 0, strOff, symNames.bytes.length, 0, 0, 1, 0]);
  sh(5, [shNames.offs[4], 3, 0, 0, shstrOff, shNames.bytes.length, 0, 0, 1, 0]);
  return out;
}
