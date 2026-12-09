/**
 * The SWO tab's profiler: where the CPU spends its time (DWT PC sampling) and how long each
 * interrupt takes (DD-SWOV ISR markers on a stimulus port, or hardware exception trace).
 * Fed by SwoSession; the UI reads summary() a few times a second.
 */
import type { ParsedElf } from './elfParser';
import { exceptionName } from './exceptions';
import { IsrMarkerDecoder } from './isrMarkers';
import { ExceptionProfiler, ExcStatRow, PcProfiler, PcSummary } from './profiler';

/** DD-SWOV's swo_isr_event() writes markers here. */
export const MARKER_PORT = 31;

export interface IsrRow extends ExcStatRow {
  name: string;
}

export interface ProfileSummary {
  pc: PcSummary;
  isrs: IsrRow[];
  /** Seconds covered by the interrupt statistics. */
  isrElapsed: number;
  /** Where the interrupt timing comes from. */
  isrSource: 'markers' | 'exception trace' | null;
  markerGlitches: number;
}

export class SwoProfile {
  private readonly pcs = new PcProfiler();
  private readonly excs = new ExceptionProfiler();
  private readonly markers = new IsrMarkerDecoder();
  private source: ProfileSummary['isrSource'] = null;
  /** Bumped on every sample, so a UI can tell whether anything changed. */
  version = 0;

  constructor(private readonly cpuHz: number) {}

  pc(pc: number, sleep: boolean): void {
    if (sleep) this.pcs.addSleep();
    else this.pcs.add(pc >>> 0);
    this.version++;
  }

  /** Hardware exception trace packet (fn 1 = enter, 2 = exit, 3 = return). Ignored once markers are seen. */
  exception(exc: number, fn: number, time: number): void {
    if (this.source === 'markers') return;
    this.source = 'exception trace';
    this.excs.event(exc, fn, time);
    this.version++;
  }

  /**
   * A write to the marker port. `time` is the packet's time in seconds; `itmTime` says whether it
   * comes from ITM timestamps (accurate to a few ms) or host arrival (much coarser).
   */
  marker(word: number, size: number, time: number, itmTime: boolean): void {
    const m = this.markers.decode(word >>> 0, size, time, this.cpuHz, itmTime ? 0.005 : Infinity);
    if (!m) return;
    if (this.source !== 'markers') {
      // Markers are exact; drop anything the lossy exception trace collected.
      this.excs.reset();
      this.source = 'markers';
    }
    this.excs.event(m.exc, m.exit ? 2 : 1, m.time);
    this.version++;
  }

  /** Trace data was lost: enter/exit pairs can no longer be matched across the gap. */
  resync(): void {
    this.excs.resync();
    this.markers.reset();
  }

  reset(): void {
    this.pcs.reset();
    this.excs.reset();
    this.markers.reset();
    this.source = null;
    this.version++;
  }

  summary(elf: ParsedElf | null, topN = 30): ProfileSummary {
    return {
      pc: this.pcs.summary(elf?.symbols ?? null, topN),
      isrs: this.excs.summary().map((r) => ({ ...r, name: exceptionName(r.exc, elf?.vectors) })),
      isrElapsed: this.excs.elapsed,
      isrSource: this.source,
      markerGlitches: this.markers.glitches,
    };
  }
}
