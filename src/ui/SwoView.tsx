import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Flasher } from './useFlasher';
import { download } from './download';
import { defaultPortTypes, numericValue, PORT_TYPES, PortType, SwoLine, SwoSession, SwoStats } from '../core/swo/session';
import { SeriesStore } from '../core/plot/series';
import { extractValues } from '../core/monitor/values';
import { PlotPanel } from './LivePlot';
import { ProfilePanel } from './ProfilePanel';
import { SwoSource } from '../core/swo/source';
import { ClockGuess } from '../core/swo/clock';
import { stripAnsi } from '../core/swo/ansi';
import { Colored } from './Ansi';
import { errorMessage } from '../core/util/errors';

/** Most recent lines rendered; older ones stay in the buffer and in exports. */
const SHOWN = 1000;
/**
 * Repaint interval while capturing. The ST-LINK/V2-1 holds only ~26 ms of SWO at full rate, so
 * the page must never block for long: repaint rarely and cheaply (see Row).
 */
const REPAINT_MS = 250;

/** One log row. Memoised: rows already on screen are skipped when the list scrolls on. */
const Row = memo(function Row({ l, text, showTime }: { l: SwoLine; text: string; showTime: boolean }) {
  return (
    <div className={'swoline ' + l.kind}>
      {showTime && <span className="t">{fmtTime(l.t)}</span>}
      <span className="p" style={{ color: l.port >= 0 ? PORT_COLORS[l.port % PORT_COLORS.length] : undefined }}>{l.port < 0 ? '--' : l.port}</span>
      <span className="x">{l.kind === 'text' ? <Colored text={text} /> : text}</span>
    </div>
  );
});
const BAUDS = [2_000_000, 1_000_000, 500_000, 250_000, 115_200];
const PORT_COLORS = ['#7fd1ff', '#c3a6ff', '#8ee3a8', '#ffcf7a', '#ff9fb2', '#9fe3e3'];
const TYPE_LABELS: Record<PortType, string> = {
  text: 'text', int: 'int', uint: 'uint', hex: 'hex', float32: 'float32', hide: 'hide',
};

const fmtTime = (t: number) => t.toFixed(6).padStart(12);
const mhz = (hz: number) => String(+(hz / 1e6).toFixed(4));

/**
 * SWO console. Stays mounted while other tabs are shown (it is only hidden), so a capture
 * keeps running and its buffer survives tab switches.
 */
export function SwoView({ f, active }: { f: Flasher; active: boolean }) {
  const source: SwoSource | null = f.target ? f.programmer.current?.swo ?? null : null;
  const [cpuMHz, setCpuMHz] = useState('16');
  const [clock, setClock] = useState<ClockGuess | null>(null);
  const [hseMHz, setHseMHz] = useState('8');
  const [baud, setBaud] = useState(2_000_000);
  const [portTypes, setPortTypes] = useState<PortType[]>(defaultPortTypes);
  const [configure, setConfigure] = useState(true);
  const [timestamps, setTimestamps] = useState(true);
  const [resetTarget, setResetTarget] = useState(false);
  const [pcSampling, setPcSampling] = useState(false);
  const [showProfile, setShowProfile] = useState(false);
  const [running, setRunning] = useState(false);
  const [portFilter, setPortFilter] = useState<number | 'all'>('all');
  const [query, setQuery] = useState('');
  const [showTime, setShowTime] = useState(true);
  const [follow, setFollow] = useState(true);
  const [showPlot, setShowPlot] = useState(false);
  const plotStore = useRef(new SeriesStore());
  const [, setTick] = useState(0);
  const session = useRef<SwoSession | null>(null);
  const runningSource = useRef<SwoSource | null>(null);
  const rate = useRef({ bytes: 0, at: performance.now(), kbps: 0 });
  const body = useRef<HTMLDivElement>(null);

  // Repaint at most every 100 ms while capturing; release packets held for timestamps when idle.
  useEffect(() => {
    let lastVersion = -1;
    let lastPaint = 0;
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
      if (active && s.version !== lastVersion && now - lastPaint >= REPAINT_MS) {
        lastVersion = s.version;
        lastPaint = now;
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

  const applyClock = useCallback((g: ClockGuess | null, hse: string) => {
    if (g?.hz) setCpuMHz(mhz(g.hz));
    else if (g?.hseRatio && Number(hse) > 0) setCpuMHz(mhz(g.hseRatio * Number(hse) * 1e6));
  }, []);

  const detect = useCallback(async () => {
    if (!source?.detectClock || source.unavailable) return;
    try {
      const g = await source.detectClock();
      setClock(g);
      if (!g) {
        f.logger.info('SWO: the clock tree of this family is not modelled; enter the CPU clock yourself.');
        return;
      }
      applyClock(g, hseMHz);
      f.logger.info(`SWO clock: ${g.describe}${g.hseRatio ? ` — enter the HSE frequency (assuming ${hseMHz} MHz)` : ''}`);
    } catch (e) {
      f.logger.warn(`SWO: could not read the clock settings: ${errorMessage(e)}`);
    }
  }, [source, hseMHz, applyClock, f.logger]);

  // Read the clock once per connection, so the prescaler matches the running firmware.
  useEffect(() => {
    setClock(null);
    if (source && !source.unavailable) void detect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source]);

  const setType = (port: number, type: PortType) => {
    setPortTypes((t) => t.map((x, i) => (i === port ? type : x)));
    session.current?.setPortType(port, type);
  };

  const start = async () => {
    if (!source) return;
    const cpuHz = Number(cpuMHz) * 1e6;
    if (!(cpuHz > 0)) return f.logger.error('SWO: enter the CPU clock (HCLK) in MHz');
    const s = new SwoSession({ cpuHz, portTypes });
    session.current = s;
    // Plot: number ports by port, and key=value pairs printed on text ports. Times restart with the session.
    const plot = plotStore.current;
    plot.clear();
    s.onLine((l) => {
      const ms = l.t * 1000;
      if (l.kind === 'data') {
        const v = numericValue(s.portType(l.port), l.value!, l.size!);
        if (v !== null) plot.add(`port ${l.port}`, ms, v);
      } else if (l.kind === 'text') for (const v of extractValues(l.text)) plot.add(v.name, ms, v.value);
    });
    rate.current = { bytes: 0, at: performance.now(), kbps: 0 };
    try {
      const warnings = await source.start(
        { cpuHz, baud, configureTarget: configure, timestamps, pcSampling: configure && pcSampling, portMask: 0xffffffff, resetTarget },
        (chunk) => s.feed(chunk),
        (e) => {
          f.logger.error(`SWO capture stopped: ${errorMessage(e)}`);
          runningSource.current = null;
          setRunning(false);
        },
        () => s.gap(),
      );
      warnings.forEach((w) => f.logger.warn(`SWO: ${w}`));
      runningSource.current = source;
      setRunning(true);
      f.logger.success(`SWO capture started: ${baud.toLocaleString()} baud, CPU clock ${cpuMHz} MHz`);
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
  const counts = s?.portCounts;
  // Ports worth listing: seen in the stream, or set to something other than the default.
  const defaults = useMemo(defaultPortTypes, []);
  const listed = portTypes.map((_, i) => i).filter((i) => i === 0 || (counts?.[i] ?? 0) > 0 || portTypes[i] !== defaults[i]);
  const tabPorts = listed.filter((p) => portTypes[p] !== 'hide' && (counts?.[p] ?? 0) > 0);
  const hidden = listed.filter((p) => portTypes[p] === 'hide' && (counts?.[p] ?? 0) > 0);

  const shown = useMemo(() => {
    if (!s) return [] as { l: SwoLine; text: string; key: string }[];
    const parts = s.partials();
    const lines = s.lines;
    let q: RegExp | null = null;
    try {
      q = query ? new RegExp(query, 'i') : null;
    } catch {
      q = null;
    }
    // Newest first without copying the whole buffer: unfinished lines, then finished ones from the end.
    // Keys are absolute line numbers, so React keeps rows that are still on screen.
    const out: { l: SwoLine; text: string; key: string }[] = [];
    const total = parts.length + lines.length;
    for (let j = total - 1; j >= 0 && out.length < SHOWN; j--) {
      const fromParts = j >= lines.length;
      const l = fromParts ? parts[j - lines.length] : lines[j];
      if (portFilter !== 'all' && l.port !== portFilter && l.port !== -1) continue;
      const text = s.display(l);
      if (q && !q.test(stripAnsi(text))) continue;
      out.push({ l, text, key: fromParts ? `p${l.port}` : String(s.dropped + j) });
    }
    return out.reverse();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s, s?.version, portFilter, query, portTypes]);

  useLayoutEffect(() => {
    if (follow && body.current) body.current.scrollTop = body.current.scrollHeight;
  });

  const exportTxt = () => {
    if (!s) return;
    const text = s.lines
      .map((l) => `${fmtTime(l.t)}  ${l.port < 0 ? '--' : String(l.port).padStart(2)}  ${stripAnsi(s.display(l))}`)
      .join('\n');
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
          <span className="inline">
            <input className="narrow" value={cpuMHz} onChange={(e) => setCpuMHz(e.target.value)} disabled={running} />
            {source.detectClock && (
              <button className="small" onClick={detect} disabled={running} title="Read the clock settings from the target">Detect</button>
            )}
          </span>
        </label>
        {clock?.hseRatio && (
          <label>
            HSE (MHz)
            <input
              className="narrow"
              value={hseMHz}
              disabled={running}
              onChange={(e) => {
                setHseMHz(e.target.value);
                applyClock(clock, e.target.value);
              }}
              title="Crystal or external clock frequency on HSE"
            />
          </label>
        )}
        <label>
          SWO baud
          <select value={baud} onChange={(e) => setBaud(Number(e.target.value))} disabled={running}>
            {BAUDS.filter((b) => b <= source.maxBaud).map((b) => <option key={b} value={b}>{b.toLocaleString()}</option>)}
          </select>
        </label>
        <div className="checks">
          <label className="check"><input type="checkbox" checked={configure} onChange={(e) => setConfigure(e.target.checked)} disabled={running} />Set up SWO on the target</label>
          <label className="check"><input type="checkbox" checked={timestamps} onChange={(e) => setTimestamps(e.target.checked)} disabled={running || !configure} />ITM timestamps</label>
          <label className="check" title="DWT PC sampling at about 1 kHz, for the profiler's hotspot table"><input type="checkbox" checked={pcSampling} onChange={(e) => setPcSampling(e.target.checked)} disabled={running || !configure} />PC sampling</label>
          <label className="check"><input type="checkbox" checked={resetTarget} onChange={(e) => setResetTarget(e.target.checked)} disabled={running} />Reset target on start</label>
        </div>
        <span className="grow" />
        {running ? (
          <button className="primary danger" onClick={stop}>Stop</button>
        ) : (
          <button className="primary" onClick={start} disabled={!!f.busy}>Start capture</button>
        )}
      </div>
      {clock && <div className="muted clocknote">Clock: {clock.describe}{clock.hseRatio ? ` (= ${cpuMHz} MHz with HSE at ${hseMHz} MHz)` : ''}</div>}

      <div className="porttypes">
        {listed.map((p) => (
          <label key={p} className="porttype" title={p === 31 ? 'DD-SWOV ISR markers use port 31' : undefined}>
            <span className="mono" style={{ color: PORT_COLORS[p % PORT_COLORS.length] }}>P{p}</span>
            <select value={portTypes[p]} onChange={(e) => setType(p, e.target.value as PortType)}>
              {PORT_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABELS[t]}</option>)}
            </select>
            {counts && counts[p] > 0 && <span className="muted cnt">{counts[p].toLocaleString()}</span>}
          </label>
        ))}
        <select
          className="addport"
          value=""
          onChange={(e) => e.target.value && setType(Number(e.target.value), portTypes[Number(e.target.value)] === 'int' ? 'text' : 'int')}
          title="Configure another port before it appears"
        >
          <option value="">+ port</option>
          {portTypes.map((_, i) => i).filter((i) => !listed.includes(i)).map((i) => <option key={i} value={i}>Port {i}</option>)}
        </select>
      </div>

      <div className="toolbar swobar">
        <div className="porttabs">
          <button className={portFilter === 'all' ? 'on' : ''} onClick={() => setPortFilter('all')}>All</button>
          {tabPorts.map((p) => (
            <button key={p} className={portFilter === p ? 'on' : ''} onClick={() => setPortFilter(p)}>Port {p}</button>
          ))}
        </div>
        <input className="swofilter" placeholder="Filter (regex)" value={query} onChange={(e) => setQuery(e.target.value)} />
        <label className="check"><input type="checkbox" checked={showTime} onChange={(e) => setShowTime(e.target.checked)} />Time</label>
        <label className="check"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />Follow</label>
        <span className="grow" />
        <button className={'small' + (showPlot ? ' on' : '')} onClick={() => setShowPlot(!showPlot)} title="Plot int/uint/float32 ports and key=value text">
          📈 Plot{plotStore.current.series.size ? ` (${plotStore.current.series.size})` : ''}
        </button>
        <button className={'small' + (showProfile ? ' on' : '')} onClick={() => setShowProfile(!showProfile)} title="Interrupt timing (ISR markers on port 31) and PC-sampling hotspots">
          ⏱ Profile
        </button>
        <button className="small" onClick={() => s?.clear()} disabled={!s}>Clear</button>
        <button className="small" onClick={exportTxt} disabled={!s?.lines.length}>Export .txt</button>
      </div>

      {showPlot && (
        <PlotPanel
          store={plotStore.current}
          active={active}
          fileName="swo-plot"
          hint={<>No numbers yet. Ports set to int, uint, hex or float32 are plotted, and <code>key=value</code> in text.</>}
        />
      )}

      {showProfile && <ProfilePanel f={f} profile={s?.profile ?? null} active={active} pcSampling={configure && pcSampling} />}

      <div className="swobody mono" ref={body}>
        {!s && <div className="muted swohint">Press Start capture. Firmware writes to ITM stimulus ports (printf → ITM_SendChar on port 0) appear here.</div>}
        {shown.map(({ l, text, key }) => <Row key={key} l={l} text={text} showTime={showTime} />)}
      </div>

      <div className="swostats muted">
        {stats ? (
          <>
            {running ? '● capturing' : '○ stopped'} · {(stats.bytes / 1024).toFixed(1)} KB · {rate.current.kbps.toFixed(1)} KB/s · {stats.packets.toLocaleString()} packets ·
            overflows <b className={stats.overflows ? 'bad' : ''}>{stats.overflows}</b> ·
            probe overruns <b className={stats.probeOverruns ? 'bad' : ''} title="The ST-LINK's buffer was full, so SWO bytes were lost before reaching the page">{stats.probeOverruns}</b> · sync losses <b className={stats.syncLosses ? 'bad' : ''}>{stats.syncLosses}</b> ·
            time {stats.timeSource === 'itm' ? 'ITM' : 'host'}
            {hidden.length > 0 && ` · hidden: ${hidden.map((p) => `port ${p} (${counts![p].toLocaleString()})`).join(', ')}`}
            {s && s.dropped > 0 ? ` · ${s.dropped.toLocaleString()} old lines dropped` : ''}
          </>
        ) : (
          'No capture yet'
        )}
      </div>
    </div>
  );
}
