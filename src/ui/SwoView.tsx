import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Flasher } from './useFlasher';
import { download } from './download';
import { SwoLine, SwoSession, SwoStats } from '../core/swo/session';
import { SwoSource } from '../core/swo/source';
import { errorMessage } from '../core/util/errors';

/** Most recent lines rendered; older ones stay in the buffer and in exports. */
const SHOWN = 2000;
const BAUDS = [2_000_000, 1_000_000, 500_000, 250_000, 115_200];
const PORT_COLORS = ['#7fd1ff', '#c3a6ff', '#8ee3a8', '#ffcf7a', '#ff9fb2', '#9fe3e3'];

function parsePorts(s: string): number | null {
  let mask = 0;
  for (const part of s.split(/[\s,]+/).filter(Boolean)) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 31) return null;
    mask |= 1 << n;
  }
  return mask >>> 0;
}

const fmtTime = (t: number) => t.toFixed(6).padStart(12);

/**
 * SWO console. Stays mounted while other tabs are shown (it is only hidden), so a capture
 * keeps running and its buffer survives tab switches.
 */
export function SwoView({ f, active }: { f: Flasher; active: boolean }) {
  const source: SwoSource | null = f.target ? f.programmer.current?.swo ?? null : null;
  const [cpuMHz, setCpuMHz] = useState('72');
  const [baud, setBaud] = useState(2_000_000);
  const [textPorts, setTextPorts] = useState('0');
  const [configure, setConfigure] = useState(true);
  const [timestamps, setTimestamps] = useState(true);
  const [resetTarget, setResetTarget] = useState(false);
  const [running, setRunning] = useState(false);
  const [portFilter, setPortFilter] = useState<number | 'all'>('all');
  const [query, setQuery] = useState('');
  const [showTime, setShowTime] = useState(true);
  const [follow, setFollow] = useState(true);
  const [, setTick] = useState(0);
  const session = useRef<SwoSession | null>(null);
  const runningSource = useRef<SwoSource | null>(null);
  const rate = useRef({ bytes: 0, at: performance.now(), kbps: 0 });
  const body = useRef<HTMLDivElement>(null);

  // Repaint at most every 100 ms while capturing; release packets held for timestamps when idle.
  useEffect(() => {
    let lastVersion = -1;
    const id = setInterval(() => {
      const s = session.current;
      if (!s) return;
      s.flush();
      const now = performance.now();
      const r = rate.current;
      if (now - r.at >= 1000) {
        r.kbps = (s.stats.bytes - r.bytes) / 1024 / ((now - r.at) / 1000);
        r.bytes = s.stats.bytes;
        r.at = now;
        setTick((x) => x + 1);
      }
      if (active && s.version !== lastVersion) {
        lastVersion = s.version;
        setTick((x) => x + 1);
      }
    }, 100);
    return () => clearInterval(id);
  }, [active]);

  // The connection went away: the capture is gone with it.
  useEffect(() => {
    if (runningSource.current && runningSource.current !== source) {
      runningSource.current = null;
      setRunning(false);
    }
  }, [source]);

  const start = async () => {
    if (!source) return;
    const cpuHz = Number(cpuMHz) * 1e6;
    const mask = parsePorts(textPorts);
    if (!(cpuHz > 0)) return f.logger.error('SWO: enter the CPU clock (HCLK) in MHz');
    if (mask === null) return f.logger.error('SWO: text ports must be numbers 0–31, separated by commas');
    const s = new SwoSession({ cpuHz, textPorts: mask });
    session.current = s;
    rate.current = { bytes: 0, at: performance.now(), kbps: 0 };
    try {
      const warnings = await source.start(
        { cpuHz, baud, configureTarget: configure, timestamps, portMask: 0xffffffff, resetTarget },
        (chunk) => s.feed(chunk),
        (e) => {
          f.logger.error(`SWO capture stopped: ${errorMessage(e)}`);
          runningSource.current = null;
          setRunning(false);
        },
      );
      warnings.forEach((w) => f.logger.warn(`SWO: ${w}`));
      runningSource.current = source;
      setRunning(true);
      f.logger.success(`SWO capture started at ${baud.toLocaleString()} baud`);
    } catch (e) {
      f.logger.error(`SWO start failed: ${errorMessage(e)}`);
    }
  };

  const stop = async () => {
    await runningSource.current?.stop().catch(() => undefined);
    runningSource.current = null;
    setRunning(false);
    f.logger.info('SWO capture stopped');
  };

  const s = session.current;
  const stats: SwoStats | null = s?.stats ?? null;
  const ports = useMemo(() => [...new Set((s?.lines ?? []).map((l) => l.port))].filter((p) => p >= 0).sort((a, b) => a - b), [s, s?.version]);
  const shown = useMemo(() => {
    if (!s) return [] as SwoLine[];
    const all = [...s.lines, ...s.partials()];
    let q: RegExp | null = null;
    try {
      q = query ? new RegExp(query, 'i') : null;
    } catch {
      q = null;
    }
    const out: SwoLine[] = [];
    for (let i = all.length - 1; i >= 0 && out.length < SHOWN; i--) {
      const l = all[i];
      if (portFilter !== 'all' && l.port !== portFilter && l.port !== -1) continue;
      if (q && !q.test(l.text)) continue;
      out.push(l);
    }
    return out.reverse();
  }, [s, s?.version, portFilter, query]);

  useLayoutEffect(() => {
    if (follow && body.current) body.current.scrollTop = body.current.scrollHeight;
  });

  const exportTxt = () => {
    if (!s) return;
    const text = s.lines.map((l) => `${fmtTime(l.t)}  ${l.port < 0 ? '--' : String(l.port).padStart(2)}  ${l.text}`).join('\n');
    download(`swo-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`, text + '\n', 'text/plain');
  };

  const style = { display: active ? undefined : 'none' };
  if (!f.target) return <div className="view" style={style}><div className="empty">Connect over ST-LINK to capture SWO trace (or use the Simulator).</div></div>;
  if (!source || source.unavailable) {
    return (
      <div className="view" style={style}>
        <div className="empty">
          {source?.unavailable ?? 'SWO needs an ST-LINK connection (SWD with the SWO pin wired). UART and USB DFU cannot capture it.'}
        </div>
      </div>
    );
  }

  return (
    <div className="view swo" style={style}>
      <div className="toolbar">
        <label>
          CPU clock (MHz)
          <input value={cpuMHz} onChange={(e) => setCpuMHz(e.target.value)} disabled={running} />
        </label>
        <label>
          SWO baud
          <select value={baud} onChange={(e) => setBaud(Number(e.target.value))} disabled={running}>
            {BAUDS.filter((b) => b <= source.maxBaud).map((b) => <option key={b} value={b}>{b.toLocaleString()}</option>)}
          </select>
        </label>
        <label>
          Text ports
          <input value={textPorts} onChange={(e) => setTextPorts(e.target.value)} disabled={running} title="Ports shown as text; others as numbers" />
        </label>
        <div className="checks">
          <label className="check"><input type="checkbox" checked={configure} onChange={(e) => setConfigure(e.target.checked)} disabled={running} />Set up SWO on the target</label>
          <label className="check"><input type="checkbox" checked={timestamps} onChange={(e) => setTimestamps(e.target.checked)} disabled={running || !configure} />ITM timestamps</label>
          <label className="check"><input type="checkbox" checked={resetTarget} onChange={(e) => setResetTarget(e.target.checked)} disabled={running} />Reset target on start</label>
        </div>
        <span className="grow" />
        {running ? (
          <button className="primary danger" onClick={stop}>Stop</button>
        ) : (
          <button className="primary" onClick={start} disabled={!!f.busy}>Start capture</button>
        )}
      </div>

      <div className="toolbar swobar">
        <div className="porttabs">
          <button className={portFilter === 'all' ? 'on' : ''} onClick={() => setPortFilter('all')}>All</button>
          {ports.map((p) => (
            <button key={p} className={portFilter === p ? 'on' : ''} onClick={() => setPortFilter(p)}>Port {p}</button>
          ))}
        </div>
        <input className="swofilter" placeholder="Filter (regex)" value={query} onChange={(e) => setQuery(e.target.value)} />
        <label className="check"><input type="checkbox" checked={showTime} onChange={(e) => setShowTime(e.target.checked)} />Time</label>
        <label className="check"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />Follow</label>
        <span className="grow" />
        <button className="small" onClick={() => s?.clear()} disabled={!s}>Clear</button>
        <button className="small" onClick={exportTxt} disabled={!s?.lines.length}>Export .txt</button>
      </div>

      <div className="swobody mono" ref={body}>
        {!s && <div className="muted swohint">Press Start capture. Firmware writes to ITM stimulus ports (printf → ITM_SendChar on port 0) appear here.</div>}
        {shown.map((l, i) => (
          <div key={i} className={'swoline ' + l.kind}>
            {showTime && <span className="t">{fmtTime(l.t)}</span>}
            <span className="p" style={{ color: l.port >= 0 ? PORT_COLORS[l.port % PORT_COLORS.length] : undefined }}>{l.port < 0 ? '--' : l.port}</span>
            <span className="x">{l.text}</span>
          </div>
        ))}
      </div>

      <div className="swostats muted">
        {stats ? (
          <>
            {running ? '● capturing' : '○ stopped'} · {(stats.bytes / 1024).toFixed(1)} KB · {rate.current.kbps.toFixed(1)} KB/s · {stats.packets} packets ·
            overflows <b className={stats.overflows ? 'bad' : ''}>{stats.overflows}</b> · sync losses <b className={stats.syncLosses ? 'bad' : ''}>{stats.syncLosses}</b> ·
            time {stats.timeSource === 'itm' ? 'ITM' : 'host'}
            {s && s.dropped > 0 ? ` · ${s.dropped} old lines dropped` : ''}
          </>
        ) : (
          'No capture yet'
        )}
      </div>
    </div>
  );
}
