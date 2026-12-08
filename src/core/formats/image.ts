import { addr } from '../util/bytes';

export interface Segment {
  address: number;
  data: Uint8Array;
}

/**
 * A sparse firmware image: sorted, non-overlapping, merged segments.
 * Every file format is parsed into this one representation.
 */
export class MemoryImage {
  readonly segments: Segment[];
  /** Optional entry point (from ELF e_entry, HEX type 05, SREC S7). */
  entry?: number;

  constructor(segments: Segment[] = [], entry?: number) {
    this.segments = MemoryImage.normalize(segments);
    this.entry = entry;
  }

  /** Sort, reject overlaps, merge adjacent segments. */
  static normalize(input: Segment[]): Segment[] {
    const segs = input.filter((s) => s.data.length > 0).sort((a, b) => a.address - b.address);
    const out: Segment[] = [];
    for (const s of segs) {
      const last = out[out.length - 1];
      if (last) {
        const lastEnd = last.address + last.data.length;
        if (s.address < lastEnd) {
          throw new Error(`Overlapping data at ${addr(s.address)}`);
        }
        if (s.address === lastEnd) {
          const merged = new Uint8Array(last.data.length + s.data.length);
          merged.set(last.data);
          merged.set(s.data, last.data.length);
          last.data = merged;
          continue;
        }
      }
      out.push({ address: s.address, data: s.data });
    }
    return out;
  }

  get isEmpty(): boolean {
    return this.segments.length === 0;
  }
  get start(): number {
    return this.segments[0]?.address ?? 0;
  }
  get end(): number {
    const l = this.segments[this.segments.length - 1];
    return l ? l.address + l.data.length : 0;
  }
  /** Number of data bytes (gaps excluded). */
  get byteCount(): number {
    return this.segments.reduce((n, s) => n + s.data.length, 0);
  }

  /** Flatten into a contiguous buffer from start..end, filling gaps. */
  toFlat(fill = 0xff): { address: number; data: Uint8Array } {
    const data = new Uint8Array(this.end - this.start).fill(fill);
    for (const s of this.segments) data.set(s.data, s.address - this.start);
    return { address: this.start, data };
  }

  /** Read a byte range (gaps filled). */
  slice(address: number, length: number, fill = 0xff): Uint8Array {
    const out = new Uint8Array(length).fill(fill);
    for (const s of this.segments) {
      const from = Math.max(address, s.address);
      const to = Math.min(address + length, s.address + s.data.length);
      if (from < to) out.set(s.data.subarray(from - s.address, to - s.address), from - address);
    }
    return out;
  }
}
