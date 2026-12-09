// Copied from DD-SWOV (https://github.com/its-ahsanhabib/DD-SWOV, src/core/itmEncoder.ts @ 84abcf1, MIT).
// See src/core/swo/README.md before changing it.
/**
 * ITM / DWT packet encoder. Produces byte sequences exactly as an ARMv7-M ITM would emit them.
 * Used by the mock SWO server and by the decoder unit tests.
 */

function sizeBits(size: 1 | 2 | 4): number {
  return size === 1 ? 1 : size === 2 ? 2 : 3;
}

function payload(value: number, size: 1 | 2 | 4): number[] {
  const v = value >>> 0;
  const out = [v & 0xff];
  if (size >= 2) out.push((v >>> 8) & 0xff);
  if (size === 4) out.push((v >>> 16) & 0xff, (v >>> 24) & 0xff);
  return out;
}

export function sync(): number[] {
  return [0x00, 0x00, 0x00, 0x00, 0x00, 0x80];
}

export function overflow(): number[] {
  return [0x70];
}

/** Software source packet (ITM stimulus port 0-31). */
export function stim(port: number, size: 1 | 2 | 4, value: number): number[] {
  return [((port & 0x1f) << 3) | sizeBits(size), ...payload(value, size)];
}

/** Hardware source packet with an arbitrary discriminator. */
export function hw(disc: number, size: 1 | 2 | 4, value: number): number[] {
  return [((disc & 0x1f) << 3) | 0x04 | sizeBits(size), ...payload(value, size)];
}

export function eventCounter(flags: number): number[] {
  return hw(0, 1, flags & 0x3f);
}

/** DWT exception trace: fn 1 = enter, 2 = exit, 3 = return. */
export function exception(exc: number, fn: 1 | 2 | 3): number[] {
  return hw(1, 2, (exc & 0x1ff) | (fn << 12));
}

export function pcSample(pc: number): number[] {
  return hw(2, 4, pc);
}

export function pcSleep(): number[] {
  return hw(2, 1, 0);
}

export function dataPc(comp: number, pc: number): number[] {
  return hw(8 | ((comp & 3) << 1), 4, pc);
}

export function dataAddr(comp: number, addr: number): number[] {
  return hw(8 | ((comp & 3) << 1) | 1, 2, addr & 0xffff);
}

export function dataValue(comp: number, write: boolean, size: 1 | 2 | 4, value: number): number[] {
  return hw(16 | ((comp & 3) << 1) | (write ? 1 : 0), size, value);
}

/** Local timestamp: single-byte format 2 for deltas 1-6, otherwise format 1 (up to 28 bits). */
export function localTs(delta: number, tc = 0): number[] {
  const d = Math.max(0, Math.min(Math.floor(delta), 2 ** 28 - 1));
  if (d >= 1 && d <= 6 && tc === 0) return [d << 4];
  const out = [0xc0 | ((tc & 3) << 4)];
  let rest = d;
  for (let i = 0; i < 4; i++) {
    const last = rest < 0x80 || i === 3;
    out.push((rest & 0x7f) | (last ? 0 : 0x80));
    rest = Math.floor(rest / 128);
    if (last) break;
  }
  return out;
}

/** Global timestamp 1 (low 26 bits), always emitted in the full 4-byte form. */
export function gts1(value: number, wrap = false, clkch = false): number[] {
  const v = value % 2 ** 26;
  return [
    0x94,
    (v & 0x7f) | 0x80,
    ((v >> 7) & 0x7f) | 0x80,
    ((v >> 14) & 0x7f) | 0x80,
    ((v >> 21) & 0x1f) | (clkch ? 0x20 : 0) | (wrap ? 0x40 : 0),
  ];
}

/** Global timestamp 2 (high bits [47:26]), 4-byte form. */
export function gts2(high: number): number[] {
  const v = high & 0x3fffff;
  return [0xb4, (v & 0x7f) | 0x80, ((v >> 7) & 0x7f) | 0x80, ((v >> 14) & 0x7f) | 0x80, (v >> 21) & 0x01];
}

/** Extension packet selecting stimulus port page (stimulus port = page * 32 + port). */
export function stimPage(page: number): number[] {
  if (page < 8) return [0x08 | ((page & 7) << 4)];
  const rest = Math.floor(page / 8);
  return [0x88 | ((page & 7) << 4), rest & 0x7f];
}

export function f32bits(v: number): number {
  const dv = new DataView(new ArrayBuffer(4));
  dv.setFloat32(0, v, true);
  return dv.getUint32(0, true);
}

// -------------------------------------------------------------------------------------------------
// TPIU formatter (encoder side), for tests and the mock server's --tpiu mode.

export const TPIU_FULL_SYNC = [0xff, 0xff, 0xff, 0x7f];

/**
 * Wrap a byte stream for trace source `id` into 16-byte TPIU frames. Every frame starts with an
 * immediate ID change to `id` and carries 14 data bytes; the final frame is padded with the null ID.
 * A full synchronization packet is inserted before the first frame and every `syncEvery` frames.
 */
export class TpiuFramer {
  private frameCount = 0;
  constructor(
    private readonly id = 1,
    private readonly syncEvery = 16,
  ) {}

  frame(data: ArrayLike<number>): number[] {
    const out: number[] = [];
    for (let i = 0; i < data.length; i += 14) {
      if (this.frameCount % this.syncEvery === 0) out.push(...TPIU_FULL_SYNC);
      this.frameCount++;
      const chunk = Array.from({ length: Math.min(14, data.length - i) }, (_, k) => data[i + k]);
      out.push(...buildFrame(this.id, chunk));
    }
    return out;
  }
}

/**
 * Data slots are frame bytes 1..14 in order. Odd bytes are always data; even bytes are data with
 * their LSB moved into aux byte 15 (bit k for byte 2k), or an ID change when their LSB is 1.
 */
function buildFrame(id: number, data: number[]): number[] {
  const f = new Array<number>(16).fill(0);
  let aux = 0;
  const put = (slot: number, b: number) => {
    if (slot % 2 === 1) {
      f[slot] = b;
    } else {
      f[slot] = b & 0xfe;
      if (b & 1) aux |= 1 << (slot / 2);
    }
  };
  // Byte 0: ID change taking effect immediately (aux bit 0 = 0).
  f[0] = ((id & 0x7f) << 1) | 1;
  const d = data.length;
  if (d >= 14) {
    for (let i = 0; i < 14; i++) put(i + 1, data[i]);
  } else if ((d + 1) % 2 === 0) {
    // Next free slot is even: switch to the null source (ID 0) there; the rest is padding.
    for (let i = 0; i < d; i++) put(i + 1, data[i]);
    f[d + 1] = 0x01;
  } else {
    // Next free slot is odd (always data). Put the ID-0 change on the last even slot with aux = 1
    // ("takes effect after the next data byte") and move the last real byte into the odd slot.
    for (let i = 0; i < d - 1; i++) put(i + 1, data[i]);
    f[d] = 0x01;
    aux |= 1 << (d / 2);
    f[d + 1] = data[d - 1];
  }
  f[15] = aux;
  return f;
}
