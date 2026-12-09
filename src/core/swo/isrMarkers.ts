// Copied from DD-SWOV (https://github.com/its-ahsanhabib/DD-SWOV, src/core/isrMarkers.ts @ 84abcf1, MIT).
// See src/core/swo/README.md before changing it.
/**
 * Software ISR markers: lossless interrupt timing over ITM.
 *
 * Hardware exception trace (DWT_CTRL.EXCTRCENA) cannot wait for room in the ITM FIFO, so on a
 * slow SWO link its packets are dropped in bursts. Firmware markers are ordinary stimulus-port
 * writes that wait for room (see firmware/swo_trace.h), so none are lost.
 *
 * One 32-bit word per event, written to a dedicated stimulus port:
 *
 *   bit 31      0 = enter, 1 = exit
 *   bits 30..24 exception number (IPSR: 16 + IRQn; 15 = SysTick ...), 1..127
 *   bits 23..0  DWT_CYCCNT[23:0] sampled when the event is written
 *
 * The cycle field wraps every 2^24 cycles (1.05 s at 16 MHz, 78 ms at 216 MHz). It is extended to
 * a full count with a coarse clock (ITM local timestamps, or host arrival time): the coarse clock
 * only has to be right to within half a wrap period (2^23 cycles).
 */

export const MARKER_CYCLE_BITS = 24;
const WRAP = 2 ** MARKER_CYCLE_BITS;
const HALF = WRAP / 2;

export interface IsrMarker {
  exc: number;
  exit: boolean;
  /** Seconds, on the same time base as the coarse clock passed in. */
  time: number;
}

export function decodeMarkerWord(word: number): { exc: number; exit: boolean; cycles: number } | null {
  const exc = (word >>> 24) & 0x7f;
  if (exc === 0) return null; // thread mode is not an exception: not a marker
  return { exc, exit: (word >>> 31) === 1, cycles: word & (WRAP - 1) };
}

/** Encoder, for tests and the mock target. Mirrors swo_isr_event() in firmware/swo_trace.h. */
export function encodeMarkerWord(exc: number, exit: boolean, cycles: number): number {
  return ((exit ? 0x80000000 : 0) | ((exc & 0x7f) << 24) | (cycles & (WRAP - 1))) >>> 0;
}

/** Consecutive inconsistent markers after which the decoder trusts the markers again and re-anchors. */
const REANCHOR_AFTER = 3;
/**
 * Upstream gap detection. Markers carry DWT_CYCCNT, which never loses time; ITM time is the sum of
 * timestamp deltas, which loses exactly the deltas in any bytes dropped between the target and the
 * viewer. So (marker time - ITM time) steps up by the lost duration. Normal jitter (timestamps
 * delayed behind a busy FIFO) measured under 2 ms, almost always under 1 ms, and only downwards.
 */
export const GAP_THRESHOLD_SEC = 0.0005;
const GAP_CONFIRM = 3; // consecutive markers above the reference
const WARMUP_MARKERS = 200; // find the reference before judging steps

export class IsrMarkerDecoder {
  private lastFull = 0;
  private lastCoarse = 0;
  /** coarse seconds - cycles / clock, fixed at the first marker so times line up with other data */
  private offset = 0;
  private started = false;
  private badRun = 0;
  /** Words on the marker port that are not valid markers (wrong size or exception 0). */
  rejected = 0;
  /**
   * Markers whose cycle count disagrees with the coarse clock beyond the tolerance, or goes
   * backwards: a corrupted word, or bytes lost between the probe and the viewer.
   */
  glitches = 0;
  /** Why the last decode() returned null. */
  lastReject: 'malformed' | 'inconsistent' | null = null;
  /** Upstream gaps found (bytes lost between target and viewer) and their estimated total length. */
  gaps = 0;
  gapLostSec = 0;
  /** Set when the last decode() found a new gap. */
  lastGapSec = 0;

  // marker-time minus ITM-time tracking (only with ITM timestamps as the coarse clock)
  private devRef: number | undefined;
  private devRef0 = 0;
  private lts0 = 0;
  private warm = 0;
  private highRun = 0;
  private highMin = Infinity;
  private lastLts = 0;

  /**
   * @param word    the stimulus word
   * @param size    stimulus write size in bytes (markers are 32-bit writes)
   * @param coarse  the packet's time in seconds from the engine's normal time base
   * @param clockHz CPU clock (DWT_CYCCNT rate)
   * @param tolSec  how far the coarse clock may be off (ITM timestamps: a few ms; host time: large).
   *                Capped below half a wrap period, where the unwrapping itself breaks down.
   * @param ltsCount timestamp packets decoded so far, when the coarse clock is ITM time: enables gap
   *                detection and the residual-drift check. Omit for host time.
   */
  decode(word: number, size: number, coarse: number, clockHz: number, tolSec = Infinity, ltsCount?: number): IsrMarker | null {
    this.lastGapSec = 0;
    const m = size === 4 ? decodeMarkerWord(word) : null;
    if (!m || !(clockHz > 0)) {
      this.rejected++;
      this.lastReject = 'malformed';
      return null;
    }
    let full: number;
    if (!this.started) {
      full = m.cycles;
      this.offset = coarse - full / clockHz;
      this.started = true;
    } else {
      // Where the coarse clock says we should be, then snap to the nearest value with these low bits.
      const predicted = Math.round(this.lastFull + Math.max(0, coarse - this.lastCoarse) * clockHz);
      let diff = (m.cycles - (predicted % WRAP) + WRAP) % WRAP;
      if (diff >= HALF) diff -= WRAP;
      full = predicted + diff;
      const tol = Math.min(tolSec * clockHz, HALF * 0.9);
      // Markers are written in time order: going back, or disagreeing with the coarse clock by more
      // than it can be off, means this word (or the stream around it) is damaged.
      if (full < this.lastFull || Math.abs(diff) > tol) {
        if (++this.badRun < REANCHOR_AFTER) {
          this.glitches++;
          this.lastReject = 'inconsistent';
          return null;
        }
        // Several in a row agree with each other but not with the coarse clock: the coarse clock
        // lost time (bytes dropped upstream). Follow the markers again from here.
        if (full < this.lastFull) full += WRAP * Math.ceil((this.lastFull - full) / WRAP);
      }
    }
    this.badRun = 0;
    this.lastReject = null;
    this.lastFull = full;
    this.lastCoarse = coarse;
    const time = full / clockHz + this.offset;
    if (ltsCount !== undefined) this.trackDeviation(time - coarse, ltsCount);
    return { exc: m.exc, exit: m.exit, time };
  }

  private trackDeviation(dev: number, lts: number): void {
    this.lastLts = lts;
    if (this.devRef === undefined || this.warm < WARMUP_MARKERS) {
      // Timestamps are only ever late, so the least-delayed marker (largest deviation) is the reference.
      this.devRef = this.devRef === undefined ? dev : Math.max(this.devRef, dev);
      this.devRef0 = this.devRef;
      this.lts0 = lts;
      this.warm++;
      return;
    }
    if (dev - this.devRef > GAP_THRESHOLD_SEC) {
      this.highMin = Math.min(this.highMin, dev);
      if (++this.highRun >= GAP_CONFIRM) {
        const lost = this.highMin - this.devRef;
        this.gaps++;
        this.gapLostSec += lost;
        this.lastGapSec = lost;
        this.devRef = this.highMin;
        this.highRun = 0;
        this.highMin = Infinity;
      }
      return;
    }
    this.highRun = 0;
    this.highMin = Infinity;
    if (dev > this.devRef) this.devRef = dev; // slow creep (e.g. uncorrected timestamp bias) is followed
  }

  /**
   * Remaining ITM-time drift against DWT_CYCCNT, in cycles per timestamp packet, excluding gaps.
   * About 0 when the timestamp correction (ltsBias) is right; null until enough data.
   */
  residualPerLts(clockHz: number): number | null {
    const n = this.lastLts - this.lts0;
    if (this.devRef === undefined || n < 20_000) return null;
    return ((this.devRef - this.devRef0 - this.gapLostSec) * clockHz) / n;
  }

  /** New stream: forget the cycle reference. */
  reset(): void {
    this.started = false;
    this.lastFull = 0;
    this.lastCoarse = 0;
    this.offset = 0;
    this.badRun = 0;
    this.devRef = undefined;
    this.warm = 0;
    this.highRun = 0;
    this.highMin = Infinity;
  }
}
