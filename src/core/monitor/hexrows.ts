import { RawChunk } from './session';

/** One row of the serial monitor's hex view: up to 16 bytes going one way. */
export interface HexRow {
  /** Time of the chunk the row starts in. */
  at: number;
  dir: 'rx' | 'tx';
  /** Offset of the first byte in that direction's stream. */
  offset: number;
  bytes: Uint8Array;
}

/**
 * Lays raw chunks out as hex rows of `width` bytes. Consecutive chunks going the same way run on in
 * the same row; a change of direction starts a new row. Returns at most the last `maxRows` rows.
 */
export function hexRows(chunks: readonly RawChunk[], maxRows = 2000, width = 16): HexRow[] {
  const rows: HexRow[] = [];
  let cur: { at: number; dir: 'rx' | 'tx'; offset: number; bytes: number[] } | null = null;
  const flush = () => {
    if (cur && cur.bytes.length) rows.push({ at: cur.at, dir: cur.dir, offset: cur.offset, bytes: Uint8Array.from(cur.bytes) });
    cur = null;
  };
  // Only the tail is shown: skip chunks that cannot reach it (keeps big buffers cheap).
  let need = maxRows * width;
  let start = chunks.length;
  while (start > 0 && need > 0) need -= chunks[--start].bytes.length;
  for (let c = start; c < chunks.length; c++) {
    const ch = chunks[c];
    if (cur && (cur.dir !== ch.dir || cur.offset + cur.bytes.length !== ch.offset)) flush();
    for (let i = 0; i < ch.bytes.length; i++) {
      if (!cur) cur = { at: ch.at, dir: ch.dir, offset: ch.offset + i, bytes: [] };
      cur.bytes.push(ch.bytes[i]);
      if (cur.bytes.length === width) flush();
    }
  }
  flush();
  return rows.slice(-maxRows);
}

export const hexOf = (b: number) => b.toString(16).padStart(2, '0');

/** Printable ASCII for the right-hand column; other bytes show as a dot. */
export const asciiOf = (b: number) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '·');
