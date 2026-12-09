// Copied from DD-SWOV (https://github.com/its-ahsanhabib/DD-SWOV, src/core/profiler.ts @ 84abcf1, MIT).
// See src/core/swo/README.md before changing it.
/**
 * DWT-based zero-instrumentation profilers:
 *  - ExceptionProfiler: reconstructs interrupt nesting/preemption from DWT exception trace packets.
 *  - PcProfiler: aggregates periodic DWT PC samples into per-function CPU share.
 * Times are in seconds (converted from ITM timestamps by the engine).
 */
import type { SymbolTable } from './elfParser';

export interface ExcStatRow {
  exc: number;
  count: number;
  /** Inclusive duration (entry to exit, including nested preemption), seconds. */
  minDur: number;
  maxDur: number;
  avgDur: number;
  /** Self time (excluding time preempted by higher-priority exceptions), seconds. */
  selfTime: number;
  cpuPct: number;
  active: boolean;
}

export interface GanttSegment {
  /** exception number */
  e: number;
  /** start / end, seconds */
  a: number;
  b: number;
  /** nesting depth (0 = first level above thread mode) */
  d: number;
}

interface Frame {
  exc: number;
  enter: number;
  resume: number;
  self: number;
}

interface Acc {
  count: number;
  min: number;
  max: number;
  sum: number;
  self: number;
}

const MAX_DEPTH = 64;

export class ExceptionProfiler {
  private stack: Frame[] = [];
  private acc = new Map<number, Acc>();
  private firstTime = -1;
  private lastTime = 0;
  dirty = false;

  constructor(private readonly onSegment?: (s: GanttSegment) => void) {}

  event(exc: number, fn: number, time: number): void {
    if (this.firstTime < 0) this.firstTime = time;
    if (time < this.lastTime - 1) {
      // Time went backwards (replay restart / reconnect): start over.
      this.reset();
      this.firstTime = time;
    }
    this.lastTime = Math.max(this.lastTime, time);
    this.dirty = true;

    if (fn === 1) {
      const top = this.stack[this.stack.length - 1];
      if (top) {
        top.self += time - top.resume;
        this.onSegment?.({ e: top.exc, a: top.resume, b: time, d: this.stack.length - 1 });
      }
      if (this.stack.length >= MAX_DEPTH) this.stack.shift();
      this.stack.push({ exc, enter: time, resume: time, self: 0 });
      return;
    }
    if (fn === 2) {
      let idx = -1;
      for (let i = this.stack.length - 1; i >= 0; i--) {
        if (this.stack[i].exc === exc) {
          idx = i;
          break;
        }
      }
      if (idx < 0) return; // exit for an entry we never saw (connected mid-exception)
      const f = this.stack[idx];
      f.self += time - f.resume;
      this.onSegment?.({ e: f.exc, a: f.resume, b: time, d: idx });
      this.record(f.exc, time - f.enter, f.self);
      this.stack.length = idx;
      const below = this.stack[idx - 1];
      if (below) below.resume = time;
      return;
    }
    if (fn === 3) {
      // Return to `exc` (0 = thread mode): the preempted handler resumes now.
      const top = this.stack[this.stack.length - 1];
      if (top && top.exc === exc) top.resume = time;
    }
  }

  private record(exc: number, dur: number, self: number): void {
    let a = this.acc.get(exc);
    if (!a) {
      a = { count: 0, min: Infinity, max: 0, sum: 0, self: 0 };
      this.acc.set(exc, a);
    }
    a.count++;
    a.sum += dur;
    a.self += self;
    if (dur < a.min) a.min = dur;
    if (dur > a.max) a.max = dur;
  }

  /** Drop the nesting stack (after an ITM overflow the enter/exit pairing is unreliable). */
  resync(): void {
    this.stack = [];
  }

  reset(): void {
    this.stack = [];
    this.acc.clear();
    this.firstTime = -1;
    this.lastTime = 0;
    this.dirty = true;
  }

  get activeStack(): number[] {
    return this.stack.map((f) => f.exc);
  }

  get elapsed(): number {
    return this.firstTime < 0 ? 0 : this.lastTime - this.firstTime;
  }

  summary(): ExcStatRow[] {
    const elapsed = this.elapsed;
    const active = new Set(this.activeStack);
    const rows: ExcStatRow[] = [];
    for (const [exc, a] of this.acc) {
      rows.push({
        exc,
        count: a.count,
        minDur: a.count ? a.min : 0,
        maxDur: a.max,
        avgDur: a.count ? a.sum / a.count : 0,
        selfTime: a.self,
        cpuPct: elapsed > 0 ? (100 * a.self) / elapsed : 0,
        active: active.has(exc),
      });
    }
    for (const exc of active) {
      if (!this.acc.has(exc)) {
        rows.push({ exc, count: 0, minDur: 0, maxDur: 0, avgDur: 0, selfTime: 0, cpuPct: 0, active: true });
      }
    }
    rows.sort((x, y) => y.cpuPct - x.cpuPct || x.exc - y.exc);
    return rows;
  }
}

export interface HotspotRow {
  name: string;
  addr: number;
  count: number;
  pct: number;
}

export interface PcSummary {
  total: number;
  sleep: number;
  sleepPct: number;
  unresolved: number;
  rows: HotspotRow[];
  symbolsLoaded: boolean;
}

const MAX_UNIQUE_PCS = 262144;

export class PcProfiler {
  private counts = new Map<number, number>();
  private total = 0;
  private sleep = 0;
  dirty = false;

  add(pc: number): void {
    this.total++;
    this.dirty = true;
    const c = this.counts.get(pc);
    if (c !== undefined) this.counts.set(pc, c + 1);
    else if (this.counts.size < MAX_UNIQUE_PCS) this.counts.set(pc, 1);
  }

  addSleep(): void {
    this.total++;
    this.sleep++;
    this.dirty = true;
  }

  reset(): void {
    this.counts.clear();
    this.total = 0;
    this.sleep = 0;
    this.dirty = true;
  }

  summary(symbols: SymbolTable | null, topN = 50): PcSummary {
    const agg = new Map<string, { addr: number; count: number }>();
    let unresolved = 0;
    for (const [pc, count] of this.counts) {
      const fn = symbols?.lookupFunction(pc);
      let key: string;
      let addr: number;
      if (fn) {
        key = fn.name;
        addr = fn.addr;
      } else {
        unresolved += count;
        // Without symbols, bucket by 256-byte region so the table stays readable.
        addr = (pc & ~0xff) >>> 0;
        key = `0x${addr.toString(16).toUpperCase().padStart(8, '0')}`;
      }
      const e = agg.get(key);
      if (e) e.count += count;
      else agg.set(key, { addr, count });
    }
    const total = this.total;
    const rows = [...agg.entries()]
      .map(([name, v]) => ({ name, addr: v.addr, count: v.count, pct: total ? (100 * v.count) / total : 0 }))
      .sort((a, b) => b.count - a.count)
      .slice(0, topN);
    return {
      total,
      sleep: this.sleep,
      sleepPct: total ? (100 * this.sleep) / total : 0,
      unresolved,
      rows,
      symbolsLoaded: !!symbols,
    };
  }
}
