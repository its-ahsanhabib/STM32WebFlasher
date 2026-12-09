// Copied from DD-SWOV (https://github.com/its-ahsanhabib/DD-SWOV, src/core/tpiuDeformatter.ts @ 84abcf1, MIT).
// See src/core/swo/README.md before changing it.
/**
 * CoreSight TPIU formatter stripper.
 *
 * When TPI->FFCR.EnFCont is set the TPIU wraps trace data in 16-byte frames:
 *   - bytes 0,2,..,14 (even): LSB = 1 -> trace source ID change (new ID = byte >> 1)
 *                            LSB = 0 -> data byte whose real LSB is stored in aux byte 15 (bit k)
 *   - bytes 1,3,..,13 (odd): always data
 *   - byte 15: aux bits. For an ID change, aux bit k = 1 means "the change takes effect after the
 *     next data byte" (i.e. byte 2k+1 still belongs to the previous ID).
 * Frames are separated by optional synchronization packets: full sync FF FF FF 7F and half-word
 * sync FF 7F. A full sync is detected anywhere in the stream (rolling window) and (re)aligns frames.
 */

export interface TpiuStats {
  frames: number;
  syncs: number;
  /** Data bytes that belonged to other trace sources (ETM, null padding...). */
  otherBytes: number;
}

export interface TpiuOptions {
  /** Trace source ID carrying ITM data (default 1, the usual ITM TraceBusID). */
  streamId?: number;
  /**
   * Treat the first byte received as the start of a frame instead of waiting for a full sync.
   * Useful when the TPIU never emits synchronization packets (TPI->FSCR = 0).
   */
  assumeAligned?: boolean;
}

export class TpiuDeformatter {
  readonly stats: TpiuStats = { frames: 0, syncs: 0, otherBytes: 0 };
  private streamId: number;
  private aligned: boolean;
  private readonly frame = new Uint8Array(16);
  private frameLen = 0;
  private window = 0;
  private curId = -1;
  private out = new Uint8Array(4096);
  private outLen = 0;

  constructor(opts: TpiuOptions = {}) {
    this.streamId = opts.streamId ?? 1;
    this.aligned = opts.assumeAligned ?? false;
  }

  get isAligned(): boolean {
    return this.aligned;
  }

  /** Strip TPIU framing; returns the data bytes for the configured stream ID. */
  feed(chunk: Uint8Array): Uint8Array {
    this.outLen = 0;
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i];
      this.window = ((this.window << 8) | b) >>> 0;
      if (this.window === 0xffffff7f) {
        // Full synchronization packet: next byte starts a frame.
        this.aligned = true;
        this.frameLen = 0;
        this.stats.syncs++;
        continue;
      }
      if (!this.aligned) continue;
      this.frame[this.frameLen++] = b;
      if (this.frameLen === 2 && this.frame[0] === 0xff && this.frame[1] === 0x7f) {
        // Half-word synchronization at a frame boundary (ID 0x7F is reserved, so unambiguous).
        this.frameLen = 0;
        continue;
      }
      if (this.frameLen === 16) {
        this.decodeFrame();
        this.frameLen = 0;
      }
    }
    return this.out.subarray(0, this.outLen);
  }

  reset(): void {
    this.frameLen = 0;
    this.window = 0;
    this.curId = -1;
  }

  private push(b: number, id: number): void {
    if (id !== this.streamId) {
      this.stats.otherBytes++;
      return;
    }
    if (this.outLen === this.out.length) {
      const bigger = new Uint8Array(this.out.length * 2);
      bigger.set(this.out);
      this.out = bigger;
    }
    this.out[this.outLen++] = b;
  }

  private decodeFrame(): void {
    const f = this.frame;
    // A frame consisting of a full sync remainder (FF FF FF ...) would have been caught above.
    const aux = f[15];
    this.stats.frames++;
    for (let k = 0; k < 8; k++) {
      const b = f[2 * k];
      const auxBit = (aux >> k) & 1;
      const hasOdd = k < 7;
      if (b & 1) {
        const newId = b >> 1;
        if (auxBit && hasOdd) {
          // Change takes effect after the next data byte.
          this.push(f[2 * k + 1], this.curId);
          this.curId = newId;
        } else {
          this.curId = newId;
          if (hasOdd) this.push(f[2 * k + 1], this.curId);
        }
      } else {
        this.push((b & 0xfe) | auxBit, this.curId);
        if (hasOdd) this.push(f[2 * k + 1], this.curId);
      }
    }
  }
}
