import { addr } from '../util/bytes';
import { MemoryImage } from '../formats/image';

export interface Sector {
  /** Index as used by the bootloader erase command / flash controller. */
  index: number;
  address: number;
  size: number;
}

export interface FlashGeometry {
  base: number;
  size: number;
  sectors: Sector[];
}

const K = 1024;
export const FLASH_BASE = 0x08000000;

/** Build a geometry from a list of sector sizes starting at `base`. */
export function fromSizes(sizes: number[], base = FLASH_BASE, firstIndex = 0): FlashGeometry {
  const sectors: Sector[] = [];
  let a = base;
  sizes.forEach((s, i) => {
    sectors.push({ index: firstIndex + i, address: a, size: s });
    a += s;
  });
  return { base, size: a - base, sectors };
}

export function uniform(totalBytes: number, pageBytes: number, base = FLASH_BASE): FlashGeometry {
  const n = Math.max(1, Math.ceil(totalBytes / pageBytes));
  return fromSizes(new Array(n).fill(pageBytes), base);
}

/** Fill `total` bytes with a pattern of leading sectors, then repeat `tail`-sized sectors. */
function pattern(total: number, lead: number[], tail: number): number[] {
  const out: number[] = [];
  let used = 0;
  for (const s of lead) {
    if (used >= total) break;
    out.push(s);
    used += s;
  }
  while (used < total) {
    out.push(tail);
    used += tail;
  }
  return out;
}

/** STM32F2/F4: 4x16K, 1x64K, then 128K. Devices >1MB have a 2nd bank at +1MB, sectors numbered from 12. */
export function f4Layout(total: number): FlashGeometry {
  if (total <= K * K) return fromSizes(pattern(total, [16 * K, 16 * K, 16 * K, 16 * K, 64 * K], 128 * K));
  const bank = pattern(K * K, [16 * K, 16 * K, 16 * K, 16 * K, 64 * K], 128 * K);
  const b1 = fromSizes(bank, FLASH_BASE, 0);
  const b2 = fromSizes(pattern(total - K * K, [16 * K, 16 * K, 16 * K, 16 * K, 64 * K], 128 * K), FLASH_BASE + K * K, 12);
  return { base: FLASH_BASE, size: total, sectors: [...b1.sectors, ...b2.sectors] };
}

/** STM32F74x/F75x/F76x: 4x32K, 1x128K, then 256K. */
export function f7LargeLayout(total: number): FlashGeometry {
  return fromSizes(pattern(total, [32 * K, 32 * K, 32 * K, 32 * K, 128 * K], 256 * K));
}
/** STM32F72x/F73x: 4x16K, 1x64K, then 128K. */
export function f7SmallLayout(total: number): FlashGeometry {
  return fromSizes(pattern(total, [16 * K, 16 * K, 16 * K, 16 * K, 64 * K], 128 * K));
}

export function sectorAt(geo: FlashGeometry, address: number): Sector | undefined {
  return geo.sectors.find((s) => address >= s.address && address < s.address + s.size);
}

export function inFlash(geo: FlashGeometry, address: number, length: number): boolean {
  return address >= geo.base && address + length <= geo.base + geo.size;
}

/** Throw if any image byte falls outside flash. */
export function assertImageInFlash(geo: FlashGeometry, image: MemoryImage): void {
  for (const s of image.segments) {
    if (!inFlash(geo, s.address, s.data.length)) {
      throw new Error(
        `Data at ${addr(s.address)}..${addr(s.address + s.data.length - 1)} is outside flash ` +
          `(${addr(geo.base)}..${addr(geo.base + geo.size - 1)})`,
      );
    }
  }
}

/** Sectors touched by an image, sorted and de-duplicated. */
export function planErase(geo: FlashGeometry, image: MemoryImage): Sector[] {
  const hit = new Map<number, Sector>();
  for (const seg of image.segments) {
    const end = seg.address + seg.data.length;
    for (const s of geo.sectors) {
      if (s.address < end && s.address + s.size > seg.address) hit.set(s.index, s);
    }
  }
  return [...hit.values()].sort((a, b) => a.address - b.address);
}
