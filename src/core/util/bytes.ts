export const hex8 = (v: number) => (v & 0xff).toString(16).toUpperCase().padStart(2, '0');
export const hex16 = (v: number) => (v & 0xffff).toString(16).toUpperCase().padStart(4, '0');
export const hex32 = (v: number) => (v >>> 0).toString(16).toUpperCase().padStart(8, '0');
export const addr = (v: number) => '0x' + hex32(v);

export function u32be(v: number): Uint8Array {
  return new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}
export function u32le(v: number): Uint8Array {
  return new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
}
export function readU32le(b: Uint8Array, o = 0): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
export function readU16le(b: Uint8Array, o = 0): number {
  return b[o] | (b[o + 1] << 8);
}

export function xorChecksum(bytes: ArrayLike<number>, init = 0): number {
  let x = init;
  for (let i = 0; i < bytes.length; i++) x ^= bytes[i];
  return x & 0xff;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function bytesToHex(b: ArrayLike<number>, sep = ' '): string {
  return Array.from(b, (v) => hex8(v)).join(sep);
}

export function formatSize(n: number): string {
  if (n >= 1024 * 1024 && n % (1024 * 1024) === 0) return `${n / (1024 * 1024)} MB`;
  if (n >= 1024 && n % 1024 === 0) return `${n / 1024} KB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

export function parseNumber(s: string): number {
  const t = s.trim().toLowerCase();
  const v = t.startsWith('0x') ? parseInt(t.slice(2), 16) : parseInt(t, 10);
  if (!Number.isFinite(v)) throw new Error(`Invalid number: "${s}"`);
  return v >>> 0;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
