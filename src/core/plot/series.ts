/** Time series for the live plotter (Serial and SWO tabs). Times are in milliseconds on any steady clock. */

export class Series {
  private t: Float64Array;
  private v: Float64Array;
  private start = 0;
  length = 0;
  count = 0;
  last = NaN;
  min = Infinity;
  max = -Infinity;

  /** Starts small and doubles while it fills, up to `cap` points; then the oldest points go. */
  constructor(
    readonly name: string,
    readonly cap = 300_000,
  ) {
    const n = Math.min(cap, 1024);
    this.t = new Float64Array(n);
    this.v = new Float64Array(n);
  }

  private get size(): number {
    return this.t.length;
  }

  private grow(): void {
    const n = Math.min(this.cap, this.size * 2);
    const t = new Float64Array(n);
    const v = new Float64Array(n);
    for (let k = 0; k < this.length; k++) {
      t[k] = this.timeAt(k);
      v[k] = this.valueAt(k);
    }
    this.t = t;
    this.v = v;
    this.start = 0;
  }

  push(t: number, v: number): void {
    if (this.length === this.size && this.size < this.cap) this.grow();
    const i = (this.start + this.length) % this.size;
    this.t[i] = t;
    this.v[i] = v;
    if (this.length < this.size) this.length++;
    else this.start = (this.start + 1) % this.size;
    this.count++;
    this.last = v;
    if (v < this.min) this.min = v;
    if (v > this.max) this.max = v;
  }

  timeAt(k: number): number {
    return this.t[(this.start + k) % this.size];
  }

  valueAt(k: number): number {
    return this.v[(this.start + k) % this.size];
  }

  /** Index of the first point with time >= t (binary search; times only grow). */
  lowerBound(t: number): number {
    let lo = 0;
    let hi = this.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.timeAt(mid) < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  get firstTime(): number {
    return this.length ? this.timeAt(0) : NaN;
  }

  get lastTime(): number {
    return this.length ? this.timeAt(this.length - 1) : NaN;
  }
}

export class SeriesStore {
  readonly series = new Map<string, Series>();
  version = 0;

  constructor(
    private readonly cap = 300_000,
    private readonly maxSeries = 64,
  ) {}

  /** Adds a point; ignores non-finite values and new names past `maxSeries`. Times going backwards are clamped. */
  add(name: string, t: number, v: number): void {
    if (!Number.isFinite(v) || !Number.isFinite(t)) return;
    let s = this.series.get(name);
    if (!s) {
      if (this.series.size >= this.maxSeries) return;
      s = new Series(name, this.cap);
      this.series.set(name, s);
    }
    s.push(Math.max(t, s.lastTime || -Infinity), v);
    this.version++;
  }

  /** Newest time over all series (NaN when empty). */
  get lastTime(): number {
    let t = NaN;
    for (const s of this.series.values()) if (!(s.lastTime <= t)) t = s.lastTime;
    return t;
  }

  get firstTime(): number {
    let t = NaN;
    for (const s of this.series.values()) if (!(s.firstTime >= t)) t = s.firstTime;
    return t;
  }

  clear(): void {
    this.series.clear();
    this.version++;
  }

  /** Long-format CSV: one row per point, `t0` subtracted so time starts at 0 seconds. */
  toCsv(names: readonly string[] = [...this.series.keys()]): string {
    const t0 = this.firstTime;
    const rows: [number, string, number][] = [];
    for (const n of names) {
      const s = this.series.get(n);
      if (!s) continue;
      for (let k = 0; k < s.length; k++) rows.push([s.timeAt(k), n, s.valueAt(k)]);
    }
    rows.sort((a, b) => a[0] - b[0]);
    const q = (x: string) => (/[",\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x);
    return ['time_s,series,value', ...rows.map(([t, n, v]) => `${((t - t0) / 1000).toFixed(6)},${q(n)},${v}`)].join('\n') + '\n';
  }
}

/** Round axis ticks ("nice numbers") covering [lo, hi] with about `count` steps. */
export function niceTicks(lo: number, hi: number, count = 5): number[] {
  if (!(hi > lo)) return [lo];
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(+v.toPrecision(12));
  return out;
}

/** A short number for axis labels and readouts: 1234 → "1234", 0.000123 → "1.23e-4", 1e7 → "1e+7". */
export function shortNumber(v: number): string {
  if (!Number.isFinite(v)) return '–';
  const a = Math.abs(v);
  if (a !== 0 && (a >= 1e6 || a < 1e-3)) return v.toExponential(2).replace(/\.?0+e/, 'e');
  return String(+v.toPrecision(5));
}
