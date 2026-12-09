import { ReactNode, useEffect, useRef, useState } from 'react';
import { niceTicks, SeriesStore, shortNumber } from '../core/plot/series';
import { download } from './download';

export const PLOT_COLORS = ['#4fc3f7', '#ffb74d', '#81c784', '#e57373', '#ba68c8', '#fff176', '#4db6ac', '#f06292', '#90a4ae', '#aed581'];
const PAD = { l: 58, r: 12, t: 8, b: 22 };

interface PlotProps {
  store: SeriesStore;
  names: readonly string[];
  colorOf: (name: string) => string;
  /** Visible span in ms, or null for everything kept. */
  windowMs: number | null;
  /** Right edge while paused; null follows the newest point. */
  frozenAt: number | null;
  active: boolean;
  height?: number;
}

/** Canvas line chart of some series, redrawn at most 10 times a second while it changes. */
export function LivePlot({ store, names, colorOf, windowMs, frozenAt, active, height = 220 }: PlotProps) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const hover = useRef<number | null>(null);
  const dirty = useRef(true);
  const props = useRef({ names, colorOf, windowMs, frozenAt, height });
  props.current = { names, colorOf, windowMs, frozenAt, height };
  dirty.current = true;

  useEffect(() => {
    if (!active) return;
    let lastV = -1;
    let lastW = 0;
    let nextAt = 0;
    const id = setInterval(() => {
      const w = wrap.current?.clientWidth ?? 0;
      if (store.version === lastV && w === lastW && !dirty.current) return;
      // Keep drawing under ~10% of the main thread: SWO capture needs it to poll the probe in time.
      const t0 = performance.now();
      if (t0 < nextAt) return;
      lastV = store.version;
      lastW = w;
      dirty.current = false;
      draw();
      nextAt = t0 + (performance.now() - t0) * 10;
    }, 100);
    return () => clearInterval(id);
  }, [active, store]); // eslint-disable-line react-hooks/exhaustive-deps

  const draw = () => {
    const cv = canvas.current;
    const el = wrap.current;
    if (!cv || !el) return;
    const { names, colorOf, windowMs, frozenAt, height } = props.current;
    const dpr = window.devicePixelRatio || 1;
    const W = el.clientWidth;
    const H = height;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
      cv.style.width = `${W}px`;
      cv.style.height = `${H}px`;
    }
    const ctx = cv.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    const pw = W - PAD.l - PAD.r;
    const ph = H - PAD.t - PAD.b;
    const message = (m: string) => {
      ctx.fillStyle = '#7d8796';
      ctx.textAlign = 'center';
      ctx.fillText(m, W / 2, H / 2);
    };
    const shown = names.map((n) => store.series.get(n)).filter((s) => !!s && s.length > 0) as NonNullable<ReturnType<typeof store.series.get>>[];
    if (!shown.length || pw < 50) return message(names.length ? 'Waiting for values…' : 'Pick a series to plot');
    const tEnd = frozenAt ?? Math.max(...shown.map((s) => s.lastTime));
    let tStart = windowMs ? tEnd - windowMs : Math.min(...shown.map((s) => s.firstTime));
    if (!(tEnd > tStart)) tStart = tEnd - 1000;

    let lo = Infinity;
    let hi = -Infinity;
    const ranges = shown.map((s) => {
      const a = Math.max(0, s.lowerBound(tStart) - 1);
      const b = s.lowerBound(tEnd + 1e-6);
      for (let k = a; k < b; k++) {
        const v = s.valueAt(k);
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      return [a, b] as const;
    });
    if (!Number.isFinite(lo)) return message('No values in this time window');
    if (hi === lo) {
      hi += Math.abs(hi) * 0.05 || 1;
      lo -= Math.abs(lo) * 0.05 || 1;
    } else {
      const m = (hi - lo) * 0.06;
      hi += m;
      lo -= m;
    }
    const X = (t: number) => PAD.l + ((t - tStart) / (tEnd - tStart)) * pw;
    const Y = (v: number) => PAD.t + (1 - (v - lo) / (hi - lo)) * ph;

    // grid and axes
    ctx.strokeStyle = '#1d2733';
    ctx.fillStyle = '#7d8796';
    ctx.lineWidth = 1;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const v of niceTicks(lo, hi, Math.max(2, Math.floor(ph / 40)))) {
      const y = Math.round(Y(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(PAD.l, y);
      ctx.lineTo(W - PAD.r, y);
      ctx.stroke();
      ctx.fillText(shortNumber(v), PAD.l - 6, y);
    }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const spanS = (tEnd - tStart) / 1000;
    for (const s of niceTicks(-spanS, 0, Math.max(2, Math.floor(pw / 90)))) {
      const x = Math.round(X(tEnd + s * 1000)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, PAD.t);
      ctx.lineTo(x, PAD.t + ph);
      ctx.stroke();
      ctx.fillText(s === 0 ? (frozenAt ? 'paused' : 'now') : `${shortNumber(s)} s`, x, PAD.t + ph + 5);
    }

    // lines: min/max per pixel column when points are denser than pixels
    ctx.save();
    ctx.beginPath();
    ctx.rect(PAD.l, PAD.t, pw, ph);
    ctx.clip();
    ctx.lineWidth = 1.5;
    shown.forEach((s, i) => {
      const [a, b] = ranges[i];
      ctx.strokeStyle = colorOf(s.name);
      ctx.beginPath();
      const dense = b - a > pw * 2;
      let col = NaN;
      let mn = 0;
      let mx = 0;
      for (let k = a; k < b; k++) {
        const x = X(s.timeAt(k));
        const y = Y(s.valueAt(k));
        if (!dense) {
          if (k === a) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
          continue;
        }
        const c = Math.floor(x);
        if (c !== col) {
          if (!Number.isNaN(col)) {
            ctx.lineTo(col, mn);
            ctx.lineTo(col, mx);
          } else ctx.moveTo(c, y);
          col = c;
          mn = mx = y;
        } else {
          if (y < mn) mn = y;
          if (y > mx) mx = y;
        }
      }
      if (dense && !Number.isNaN(col)) {
        ctx.lineTo(col, mn);
        ctx.lineTo(col, mx);
      }
      ctx.stroke();
      if (b - a === 1) {
        ctx.fillStyle = colorOf(s.name);
        ctx.fillRect(X(s.timeAt(a)) - 2, Y(s.valueAt(a)) - 2, 4, 4);
      }
    });
    ctx.restore();

    // hover readout: nearest point of each series
    const hx = hover.current;
    if (hx !== null && hx >= PAD.l && hx <= W - PAD.r) {
      const t = tStart + ((hx - PAD.l) / pw) * (tEnd - tStart);
      ctx.strokeStyle = '#5a6675';
      ctx.beginPath();
      ctx.moveTo(hx + 0.5, PAD.t);
      ctx.lineTo(hx + 0.5, PAD.t + ph);
      ctx.stroke();
      const rows: [string, string][] = [];
      for (const s of shown) {
        let k = s.lowerBound(t);
        if (k >= s.length || (k > 0 && t - s.timeAt(k - 1) < s.timeAt(k) - t)) k--;
        if (k < 0) continue;
        const v = s.valueAt(k);
        rows.push([s.name, shortNumber(v)]);
        ctx.fillStyle = colorOf(s.name);
        ctx.beginPath();
        ctx.arc(X(s.timeAt(k)), Y(v), 3, 0, Math.PI * 2);
        ctx.fill();
      }
      const title = `${shortNumber((t - tEnd) / 1000)} s`;
      const tw = Math.max(ctx.measureText(title).width, ...rows.map(([n, v]) => ctx.measureText(`${n}  ${v}`).width)) + 22;
      const th = 16 * (rows.length + 1) + 6;
      const bx = hx + tw + 14 > W ? hx - tw - 10 : hx + 10;
      ctx.fillStyle = 'rgba(11, 15, 21, .92)';
      ctx.strokeStyle = '#2a3542';
      ctx.fillRect(bx, PAD.t + 4, tw, th);
      ctx.strokeRect(bx + 0.5, PAD.t + 4.5, tw, th);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillStyle = '#9aa4b2';
      ctx.fillText(title, bx + 8, PAD.t + 8);
      rows.forEach(([n, v], i) => {
        const y = PAD.t + 8 + 16 * (i + 1);
        ctx.fillStyle = colorOf(n);
        ctx.fillRect(bx + 8, y + 3, 7, 7);
        ctx.fillStyle = '#d6dde6';
        ctx.fillText(`${n}  ${v}`, bx + 20, y);
      });
    }
  };

  return (
    <div ref={wrap} className="liveplot">
      <canvas
        ref={canvas}
        onMouseMove={(e) => {
          hover.current = e.nativeEvent.offsetX;
          dirty.current = true;
        }}
        onMouseLeave={() => {
          hover.current = null;
          dirty.current = true;
        }}
      />
    </div>
  );
}

const WINDOWS: [string, number | null][] = [
  ['5 s', 5_000],
  ['10 s', 10_000],
  ['30 s', 30_000],
  ['1 min', 60_000],
  ['5 min', 300_000],
  ['All', null],
];
/** New series shown without asking; the rest wait in the Series list. */
const AUTO_SELECT = 4;

/** Group for the Series list: SWO ports, the log tag before the first dot, or "Other values". */
export function seriesGroup(name: string): string {
  if (/^port \d+$/.test(name)) return 'SWO ports';
  const dot = name.indexOf('.');
  return dot > 0 ? name.slice(0, dot) : 'Other values';
}

/** Plot with a searchable series list, a legend of the shown series, time window, pause, clear and CSV export. */
export function PlotPanel({ store, active, hint, fileName }: { store: SeriesStore; active: boolean; hint: ReactNode; fileName: string }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [win, setWin] = useState(2); // 30 s
  const [frozenAt, setFrozenAt] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [, setTick] = useState(0);
  const seen = useRef(new Set<string>());
  /** Set once the user changes the selection; until then new series fill it up to AUTO_SELECT. */
  const touched = useRef(false);
  const pickerRef = useRef<HTMLDivElement>(null);

  // Pick up new series (the first few are shown right away) and refresh the readouts.
  useEffect(() => {
    if (!active) return;
    let lastV = -1;
    const id = setInterval(() => {
      if (store.version === lastV) return;
      lastV = store.version;
      if (!store.series.size && seen.current.size) {
        seen.current.clear();
        touched.current = false;
        setSelected(new Set());
      }
      const fresh = [...store.series.keys()].filter((n) => !seen.current.has(n));
      if (fresh.length) {
        fresh.forEach((n) => seen.current.add(n));
        if (!touched.current)
          setSelected((sel) => {
            const next = new Set(sel);
            for (const n of fresh) if (next.size < AUTO_SELECT) next.add(n);
            return next;
          });
      }
      setTick((x) => x + 1);
    }, 250);
    return () => clearInterval(id);
  }, [active, store]);

  // Close the Series list on a click outside it or Escape.
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => !pickerRef.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('mousedown', down);
      document.removeEventListener('keydown', key);
    };
  }, [open]);

  const names = [...store.series.keys()];
  const colorOf = (n: string) => PLOT_COLORS[Math.max(0, names.indexOf(n)) % PLOT_COLORS.length];
  const shown = names.filter((n) => selected.has(n));
  const set = (list: string[], on: boolean) => {
    touched.current = true;
    setSelected((sel) => {
      const next = new Set(sel);
      for (const n of list) {
        if (on) next.add(n);
        else next.delete(n);
      }
      return next;
    });
  };
  const q = search.trim().toLowerCase();
  const matching = names.filter((n) => !q || n.toLowerCase().includes(q));
  const groups = new Map<string, string[]>();
  for (const n of matching) {
    const g = seriesGroup(n);
    groups.set(g, [...(groups.get(g) ?? []), n]);
  }
  const exportCsv = () =>
    download(`${fileName}-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`, store.toCsv(shown), 'text/csv');

  return (
    <div className="plotpanel">
      <div className="plotbar">
        <select value={win} onChange={(e) => setWin(Number(e.target.value))} title="Time window">
          {WINDOWS.map(([l], i) => <option key={l} value={i}>Window: {l}</option>)}
        </select>
        <button className={'small' + (frozenAt !== null ? ' on' : '')} onClick={() => setFrozenAt(frozenAt === null ? store.lastTime : null)} disabled={!names.length}>
          {frozenAt !== null ? '▶ Live' : '⏸ Pause'}
        </button>
        <button className="small" onClick={() => store.clear()} disabled={!names.length}>Clear</button>
        <button className="small" onClick={exportCsv} disabled={!shown.length} title="The shown series as CSV">CSV</button>
        <div className="seriespicker" ref={pickerRef}>
          <button className={'small' + (open ? ' on' : '')} onClick={() => setOpen(!open)} disabled={!names.length} aria-expanded={open}>
            Series: {shown.length} of {names.length} ▾
          </button>
          {open && (
            <div className="seriesmenu" role="dialog" aria-label="Series to plot">
              <div className="seriesmenu-top">
                <input autoFocus placeholder="Search series" value={search} onChange={(e) => setSearch(e.target.value)} />
                <button className="small" onClick={() => set(matching, true)} disabled={!matching.length}>All</button>
                <button className="small" onClick={() => set(q ? matching : names, false)}>None</button>
              </div>
              <div className="seriesmenu-list">
                {[...groups].map(([g, list]) => {
                  const on = list.filter((n) => selected.has(n)).length;
                  return (
                    <div key={g} className="seriesgroup">
                      <label className="grouphead">
                        <input
                          type="checkbox"
                          checked={on === list.length}
                          ref={(el) => el && (el.indeterminate = on > 0 && on < list.length)}
                          onChange={(e) => set(list, e.target.checked)}
                        />
                        {g} <span className="muted">{on}/{list.length}</span>
                      </label>
                      {list.map((n) => {
                        const s = store.series.get(n)!;
                        return (
                          <label key={n} className="seriesrow" title={`${s.count.toLocaleString()} values, min ${shortNumber(s.min)}, max ${shortNumber(s.max)}`}>
                            <input type="checkbox" checked={selected.has(n)} onChange={(e) => set([n], e.target.checked)} />
                            <i style={{ background: colorOf(n) }} />
                            <span className="nm">{n}</span>
                            <span className="muted v">{shortNumber(s.last)}</span>
                          </label>
                        );
                      })}
                    </div>
                  );
                })}
                {!matching.length && <div className="muted">No series match “{search}”.</div>}
              </div>
            </div>
          )}
        </div>
        <span className="legend">
          {shown.map((n) => {
            const s = store.series.get(n)!;
            return (
              <span key={n} className="legenditem" title={`${s.count.toLocaleString()} values, min ${shortNumber(s.min)}, max ${shortNumber(s.max)}`}>
                <i style={{ background: colorOf(n) }} />
                {n} <b>{shortNumber(s.last)}</b>
                <button className="x" onClick={() => set([n], false)} aria-label={`Hide ${n}`}>×</button>
              </span>
            );
          })}
          {!names.length && <span className="muted">{hint}</span>}
          {names.length > 0 && !shown.length && <span className="muted">Nothing shown: pick series from the list.</span>}
        </span>
      </div>
      <LivePlot store={store} names={shown} colorOf={colorOf} windowMs={WINDOWS[win][1]} frozenAt={frozenAt} active={active} />
    </div>
  );
}
