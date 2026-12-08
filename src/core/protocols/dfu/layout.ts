/** One region of a DfuSe memory map, e.g. "/0x08000000/04*016Kg,01*064Kg". */
export interface DfuSector {
  address: number;
  size: number;
  readable: boolean;
  erasable: boolean;
  writable: boolean;
}

export interface DfuMemoryLayout {
  name: string;
  sectors: DfuSector[];
}

/**
 * Parse a DfuSe interface string (AN3156 / UM0424):
 *   "@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg"
 * Type letter a..g is a bitmask: 1=readable, 2=erasable, 4=writable.
 */
export function parseDfuseLayout(desc: string): DfuMemoryLayout | null {
  const s = desc.trim();
  if (!s.startsWith('@')) return null;
  const parts = s.slice(1).split('/');
  const name = parts[0].trim();
  const sectors: DfuSector[] = [];
  for (let i = 1; i + 1 < parts.length; i += 2) {
    let a = parseInt(parts[i].trim(), 16);
    if (!Number.isFinite(a)) return null;
    for (const spec of parts[i + 1].split(',')) {
      const m = /^\s*(\d+)\s*\*\s*(\d+)\s*([ BKM]?)([a-g])\s*$/.exec(spec);
      if (!m) continue;
      const count = parseInt(m[1], 10);
      const mult = m[3] === 'K' ? 1024 : m[3] === 'M' ? 1024 * 1024 : 1;
      const size = parseInt(m[2], 10) * mult;
      const t = m[4].charCodeAt(0) - 0x60; // a=1 .. g=7
      for (let k = 0; k < count; k++) {
        sectors.push({ address: a >>> 0, size, readable: !!(t & 1), erasable: !!(t & 2), writable: !!(t & 4) });
        a += size;
      }
    }
  }
  return { name, sectors };
}
