import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Flasher } from './useFlasher';
import { download } from './download';
import { Colored } from './Ansi';
import { usePersistent } from './persist';
import { MonitorLine, MonitorSession } from '../core/monitor/session';
import { LEVEL_NAMES, LOG_LEVELS, LogLevel } from '../core/monitor/logline';
import { MonitorLink, openSerialMonitor, openSimulatedMonitor, SerialFormat } from '../core/monitor/link';
import { CommandHistory, cleanSavedCommands, SavedCommand } from '../core/monitor/history';
import { findPort, parsePortId, pause, PortId, portId, portLabel, waitForPort } from '../core/monitor/reconnect';
import { asciiOf, hexOf, hexRows } from '../core/monitor/hexrows';
import { cleanRules, compilePattern, compileRules, HIGHLIGHT_COLORS, HighlightColor, HighlightRule } from '../core/monitor/highlight';
import { clockTime, deltaTime, formatLogLine, LineRecorder } from '../core/monitor/recorder';
import { extractValues } from '../core/monitor/values';
import { FaultCollector } from '../core/monitor/fault';
import { SeriesStore } from '../core/plot/series';
import { PlotPanel } from './LivePlot';
import { CapturedFault, FaultPanel } from './FaultPanel';
import { isWebSerialSupported, requestSerialPort } from '../core/transport/serial';
import { stripAnsi } from '../core/swo/ansi';
import { errorMessage } from '../core/util/errors';

const SHOWN = 3000;
const HEX_ROWS = 2000;
const BAUDS = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1_000_000, 1_500_000, 2_000_000];
const FORMATS: Record<string, Omit<SerialFormat, 'baudRate'>> = {
  '8N1': { dataBits: 8, parity: 'none', stopBits: 1 },
  '8E1': { dataBits: 8, parity: 'even', stopBits: 1 },
  '8O1': { dataBits: 8, parity: 'odd', stopBits: 1 },
  '8N2': { dataBits: 8, parity: 'none', stopBits: 2 },
  '7E1': { dataBits: 7, parity: 'even', stopBits: 1 },
};
const EOL: Record<string, string> = { LF: '\n', CRLF: '\r\n', CR: '\r', None: '' };
const TIME_MODES = { clock: 'Clock', delta: 'Δ since previous', off: 'Off' } as const;
type TimeMode = keyof typeof TIME_MODES;

const num = (ok: (n: number) => boolean) => (x: unknown) => (typeof x === 'number' && ok(x) ? x : null);
const oneOf = <T extends string>(keys: readonly T[]) => (x: unknown) => (typeof x === 'string' && (keys as readonly string[]).includes(x) ? (x as T) : null);
const bool = (x: unknown) => (typeof x === 'boolean' ? x : null);
const strings = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : null);

/** File System Access API (Chrome / Edge); not in TypeScript's DOM types yet. */
type SavePicker = (o: { suggestedName: string; types: { description: string; accept: Record<string, string[]> }[] }) => Promise<{
  name: string;
  createWritable(): Promise<{ write(d: string): Promise<void>; close(): Promise<void> }>;
}>;
const savePicker = (): SavePicker | undefined => (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;

interface Pause {
  seq: number;
  at: number;
  why: 'error' | 'manual';
}

/**
 * Serial monitor in the style of `idf.py monitor`: the target's UART log with error / warning /
 * info / debug / verbose levels, filters, and plain-text and hex modes. Owns its own serial port, so
 * it can run next to an ST-LINK connection. Stays mounted while hidden, like the SWO tab.
 */
export function SerialView({ f, active }: { f: Flasher; active: boolean }) {
  const [useSim, setUseSim] = useState(!isWebSerialSupported());
  const [baud, setBaud] = usePersistent('serial.baud', 115200, num((n) => BAUDS.includes(n)));
  const [format, setFormat] = usePersistent('serial.format', '8N1', oneOf(Object.keys(FORMATS)));
  const [eol, setEol] = usePersistent('serial.eol', 'CRLF', oneOf(Object.keys(EOL)));
  const [autoReconnect, setAutoReconnect] = usePersistent('serial.autoReconnect', true, bool);
  const [lastPort, setLastPort] = usePersistent<PortId | null>('serial.lastPort', null, parsePortId);
  const [saved, setSaved] = usePersistent<SavedCommand[]>('serial.saved', [], cleanSavedCommands);
  const [historyList, setHistoryList] = usePersistent<string[]>('serial.history', [], strings);
  const [timeMode, setTimeMode] = usePersistent<TimeMode>('serial.time', 'clock', oneOf(Object.keys(TIME_MODES) as TimeMode[]));
  const [rules, setRules] = usePersistent<HighlightRule[]>('serial.highlights', [], cleanRules);
  const [pauseOnError, setPauseOnError] = usePersistent('serial.pauseOnError', false, bool);
  const [link, setLink] = useState<MonitorLink | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [plain, setPlain] = useState(false);
  const [hex, setHex] = useState(false);
  const [levels, setLevels] = useState<Record<LogLevel, boolean>>({ E: true, W: true, I: true, D: true, V: true });
  const [showUnleveled, setShowUnleveled] = useState(true);
  const [tag, setTag] = useState('');
  const [query, setQuery] = useState('');
  const [follow, setFollow] = useState(true);
  const [paused, setPaused] = useState<Pause | null>(null);
  const [showRules, setShowRules] = useState(false);
  const [newRule, setNewRule] = useState<HighlightRule>({ pattern: '', color: 'yellow' });
  const [recording, setRecording] = useState<{ name: string; rec: LineRecorder } | null>(null);
  const [signals, setSignals] = useState<{ dtr: boolean | null; rts: boolean | null }>({ dtr: null, rts: null });
  const [input, setInput] = useState('');
  const [showPlot, setShowPlot] = useState(false);
  const [showFault, setShowFault] = useState(false);
  const [fault, setFault] = useState<CapturedFault | null>(null);
  const [faultCount, setFaultCount] = useState(0);
  const [, setTick] = useState(0);
  const plotStore = useRef(new SeriesStore());
  const faults = useRef(
    new FaultCollector((lines, at) => {
      setFault({ lines, at });
      if (lines.length === 1) {
        setFaultCount((n) => n + 1);
        setShowFault(true);
        f.logger.error(`Serial monitor: fault reported by the target at ${clockTime(at)}. See the fault decoder.`);
      }
    }),
  );
  const session = useRef(new MonitorSession());
  const body = useRef<HTMLDivElement>(null);
  const linkRef = useRef<MonitorLink | null>(null);
  const portRef = useRef<SerialPort | null>(null);
  const reconRef = useRef<AbortController | null>(null);
  const history = useRef(new CommandHistory(historyList));
  // Callbacks that run long after the render that made them read current settings through a ref.
  const live = useRef({ autoReconnect, lastPort, useSim, pauseOnError, paused });
  live.current = { autoReconnect, lastPort, useSim, pauseOnError, paused };

  useEffect(() => {
    let last = -1;
    const id = setInterval(() => {
      const v = session.current.version;
      if (active && v !== last) {
        last = v;
        setTick((x) => x + 1);
      }
    }, 100);
    return () => clearInterval(id);
  }, [active]);

  // Every received line: numbers for the plot, fault dumps for the decoder, and pause on the first error.
  useEffect(
    () =>
      session.current.onLine((l) => {
        if (l.kind === 'rx') {
          for (const v of extractValues(l.text, l.tag)) plotStore.current.add(v.name, l.at, v.value);
          faults.current.line(l.text, l.at);
        }
        const { pauseOnError: on, paused: p } = live.current;
        if (on && !p && l.kind === 'rx' && l.level === 'E' && l.seq) {
          const next: Pause = { seq: l.seq, at: l.at, why: 'error' };
          live.current.paused = next;
          setPaused(next);
        }
      }),
    [],
  );

  // Recording: append every finished line to the chosen file.
  useEffect(() => (recording ? session.current.onLine((l) => recording.rec.add(l)) : undefined), [recording]);

  // Stop reconnecting, recording and close the port when the app goes away.
  const recRef = useRef(recording);
  recRef.current = recording;
  useEffect(
    () => () => {
      reconRef.current?.abort();
      void linkRef.current?.close();
      void recRef.current?.rec.close();
    },
    [],
  );

  // DTR/RTS state is unknown until the user sets it on a new connection.
  useEffect(() => setSignals({ dtr: null, rts: null }), [link]);

  const onClose = (error?: string) => {
    linkRef.current = null;
    setLink(null);
    if (!error) return;
    f.logger.error(`Serial monitor: ${error}`);
    session.current.note(`--- ${error} ---`);
    const { autoReconnect: auto, lastPort: id, useSim: sim } = live.current;
    if (auto && !sim && id) void reconnect(id);
  };

  const attach = (l: MonitorLink, what: string) => {
    linkRef.current = l;
    setLink(l);
    session.current.note(`--- ${what} ---`);
    f.logger.success(`Serial monitor ${what}`);
  };

  const openPort = async (port: SerialPort, how: 'connected' | 'reconnected') => {
    const l = await openSerialMonitor(port, { baudRate: baud, ...FORMATS[format] }, (c) => session.current.feed(c), onClose);
    portRef.current = port;
    setLastPort(portId(port));
    attach(l, `${how}: ${l.name} at ${baud} baud ${format}`);
  };

  /** Waits for the port to come back after an unplug or re-enumeration, then reopens it. */
  const reconnect = async (id: PortId) => {
    reconRef.current?.abort();
    const ac = new AbortController();
    reconRef.current = ac;
    setWaiting(true);
    session.current.note(`--- waiting for ${portLabel(id)} to come back ---`);
    try {
      for (;;) {
        const port = await waitForPort(navigator.serial, id, ac.signal);
        try {
          await openPort(port, 'reconnected');
          break;
        } catch {
          // Linux often holds a freshly enumerated ACM port for a moment: try again shortly.
          await pause(1000, ac.signal);
        }
      }
    } catch (e) {
      if ((e as DOMException)?.name !== 'AbortError') f.logger.error(`Serial monitor: ${errorMessage(e)}`);
    } finally {
      if (reconRef.current === ac) {
        reconRef.current = null;
        setWaiting(false);
      }
    }
  };

  const cancelReconnect = () => {
    reconRef.current?.abort();
    session.current.note('--- reconnect cancelled ---');
  };

  /** Opens the remembered port without the picker when Chrome still grants it; `choose` forces the picker. */
  const connect = async (choose = false) => {
    try {
      if (useSim) {
        attach(openSimulatedMonitor((c) => session.current.feed(c), onClose), 'connected: simulated device');
        return;
      }
      let port: SerialPort | null = null;
      if (!choose && lastPort) port = await findPort(navigator.serial, lastPort, portRef.current);
      await openPort(port ?? (await requestSerialPort()), 'connected');
    } catch (e) {
      if ((e as DOMException)?.name === 'NotFoundError') return f.logger.warn('Serial monitor: no port selected');
      f.logger.error(`Serial monitor: ${errorMessage(e)}`);
    }
  };

  const disconnect = async () => {
    const l = linkRef.current;
    linkRef.current = null;
    setLink(null);
    await l?.close();
    session.current.note('--- disconnected ---');
  };

  // Reset: through the connected programmer when it can (ST-LINK), else the simulated firmware.
  const programmer = f.target ? f.programmer.current : null;
  const resetVia = programmer?.resetTarget ? (programmer.kind === 'stlink' ? 'ST-LINK' : programmer.kind.toUpperCase()) : link?.resetTarget ? 'simulator' : null;
  const resetTarget = async () => {
    session.current.note(`--- target reset (${resetVia}) ---`);
    if (programmer?.resetTarget) {
      const p = programmer;
      await f.run('Reset target', () => p.resetTarget!());
    } else await link?.resetTarget?.();
  };

  const toggleSignal = async (which: 'dtr' | 'rts') => {
    if (!link?.setSignals) return;
    const value = !signals[which];
    try {
      await link.setSignals(which === 'dtr' ? { dataTerminalReady: value } : { requestToSend: value });
      setSignals((s) => ({ ...s, [which]: value }));
      session.current.note(`--- ${which.toUpperCase()} ${value ? 'on' : 'off'} ---`);
    } catch (e) {
      f.logger.error(`Serial monitor: cannot set ${which.toUpperCase()}: ${errorMessage(e)}`);
    }
  };

  const sendText = async (text: string) => {
    if (!link || (!text && EOL[eol] === '')) return false;
    try {
      const bytes = new TextEncoder().encode(text + EOL[eol]);
      await link.write(bytes);
      session.current.sent(bytes);
      session.current.note(text, 'tx');
      return true;
    } catch (e) {
      f.logger.error(`Serial monitor send failed: ${errorMessage(e)}`);
      return false;
    }
  };

  const send = async () => {
    const text = input;
    if (!(await sendText(text))) return;
    history.current.push(text);
    setHistoryList([...history.current.list()]);
    setInput('');
  };

  const onSendKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') return void send();
    const next = e.key === 'ArrowUp' ? history.current.up(input) : e.key === 'ArrowDown' ? history.current.down() : undefined;
    if (next === undefined) return;
    e.preventDefault();
    if (next !== null) setInput(next);
  };

  const saveCommand = () => {
    const text = input.trim() ? input : history.current.list().at(-1);
    if (!text) return;
    const label = window.prompt('Button label for this command', text);
    if (label === null) return;
    setSaved([...saved.filter((c) => c.text !== text), { label: label.trim() || text, text }]);
  };

  const togglePause = () => {
    if (paused) return setPaused(null);
    const last = session.current.lines.at(-1);
    if (last?.seq) setPaused({ seq: last.seq, at: last.at, why: 'manual' });
  };

  const startRecording = async () => {
    const pick = savePicker();
    if (!pick) return;
    try {
      const handle = await pick({
        suggestedName: `serial-${new Date().toISOString().replace(/[:.]/g, '-')}.log`,
        types: [{ description: 'Log file', accept: { 'text/plain': ['.log', '.txt'] } }],
      });
      const rec = new LineRecorder(await handle.createWritable(), (e) => {
        f.logger.error(`Serial monitor: writing ${handle.name} failed: ${errorMessage(e)}`);
        setRecording(null);
      });
      setRecording({ name: handle.name, rec });
      session.current.note(`--- recording to ${handle.name} ---`);
      f.logger.info(`Serial monitor: recording to ${handle.name}`);
    } catch (e) {
      if ((e as DOMException)?.name !== 'AbortError') f.logger.error(`Serial monitor: ${errorMessage(e)}`);
    }
  };

  const stopRecording = async () => {
    const r = recording;
    if (!r) return;
    session.current.note(`--- recording stopped ---`);
    setRecording(null);
    await r.rec.close();
    f.logger.success(`Serial monitor: saved ${r.rec.lines.toLocaleString()} lines to ${r.name}`);
  };

  const addRule = () => {
    if (!compilePattern(newRule.pattern)) return;
    setRules([...rules.filter((r) => r.pattern !== newRule.pattern), newRule]);
    setNewRule({ pattern: '', color: newRule.color });
  };

  const s = session.current;
  const tags = useMemo(() => [...s.tags].sort((a, b) => a[0].localeCompare(b[0])), [s, s.version]); // eslint-disable-line react-hooks/exhaustive-deps
  const highlight = useMemo(() => compileRules(rules), [rules]);

  const shown = useMemo(() => {
    const pending = paused ? null : s.pending();
    const all = pending ? [...s.lines, pending] : s.lines;
    let q: RegExp | null = null;
    try {
      q = query ? new RegExp(query, 'i') : null;
    } catch {
      q = null;
    }
    const out: MonitorLine[] = [];
    for (let i = all.length - 1; i >= 0 && out.length < SHOWN; i--) {
      const l = all[i];
      if (paused && l.seq !== undefined && l.seq > paused.seq) continue;
      if (!plain && l.kind === 'rx') {
        if (l.level ? !levels[l.level] : !showUnleveled) continue;
        if (tag && l.tag !== tag) continue;
      }
      if (q && !q.test(stripAnsi(l.text))) continue;
      out.push(l);
    }
    return out.reverse();
  }, [s, s.version, plain, levels, showUnleveled, tag, query, paused]); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo(() => (hex ? hexRows(s.raw, HEX_ROWS) : []), [s, s.version, hex]); // eslint-disable-line react-hooks/exhaustive-deps
  const newSincePause = paused ? s.lines.filter((l) => (l.seq ?? 0) > paused.seq).length : 0;

  useLayoutEffect(() => {
    if ((follow || paused) && body.current) body.current.scrollTop = body.current.scrollHeight;
  });

  const exportTxt = () => {
    download(`serial-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`, s.lines.map(formatLogLine).join('\n') + '\n', 'text/plain');
  };

  const toggleLevel = (lv: LogLevel) => setLevels((x) => ({ ...x, [lv]: !x[lv] }));
  const only = (lv: LogLevel) => {
    setLevels({ E: lv === 'E', W: lv === 'W', I: lv === 'I', D: lv === 'D', V: lv === 'V' });
    setShowUnleveled(false);
  };

  const status = link
    ? `● ${link.name}`
    : waiting && lastPort
      ? `◌ waiting for ${portLabel(lastPort)}…`
      : !useSim && lastPort
        ? `○ last port: ${portLabel(lastPort)}`
        : '○ not connected';

  const timeCell = (l: MonitorLine, prev: MonitorLine | undefined) =>
    timeMode === 'off' ? null : <span className="t">{timeMode === 'clock' ? clockTime(l.at) : prev ? deltaTime(l.at - prev.at) : '+0.000'}</span>;
  const hlClass = (l: MonitorLine) => {
    const c: HighlightColor | null = l.kind === 'rx' ? highlight(l.text) : null;
    return c ? ` hl hl-${c}` : '';
  };
  const canRecord = !!savePicker();

  return (
    <div className="view serial" style={{ display: active ? undefined : 'none' }}>
      <div className="toolbar">
        <label>
          Source
          <select value={useSim ? 'sim' : 'port'} onChange={(e) => setUseSim(e.target.value === 'sim')} disabled={!!link || waiting}>
            <option value="port" disabled={!isWebSerialSupported()}>Serial port</option>
            <option value="sim">Simulator</option>
          </select>
        </label>
        <label>
          Baud
          <select value={baud} onChange={(e) => setBaud(Number(e.target.value))} disabled={!!link || waiting || useSim}>
            {BAUDS.map((b) => <option key={b} value={b}>{b.toLocaleString()}</option>)}
          </select>
        </label>
        <label>
          Format
          <select value={format} onChange={(e) => setFormat(e.target.value)} disabled={!!link || waiting || useSim}>
            {Object.keys(FORMATS).map((k) => <option key={k}>{k}</option>)}
          </select>
        </label>
        {link ? (
          <button className="primary danger" onClick={disconnect}>Disconnect</button>
        ) : waiting ? (
          <button className="primary danger" onClick={cancelReconnect}>Stop waiting</button>
        ) : (
          <>
            <button
              className="primary"
              onClick={() => connect()}
              title={!useSim && lastPort ? `Reopen ${portLabel(lastPort)} if it is plugged in, else pick a port` : 'Pick a port'}
            >
              Connect
            </button>
            {!useSim && lastPort && (
              <button className="small" onClick={() => connect(true)} title="Pick a different serial port">Choose…</button>
            )}
          </>
        )}
        <span className="muted linkname">{status}</span>
        <label className="check" title="When the port disappears (unplugged, board re-enumerated), reopen it as soon as it is back">
          <input type="checkbox" checked={autoReconnect} onChange={(e) => setAutoReconnect(e.target.checked)} disabled={useSim} />
          Auto-reconnect
        </label>
        <button
          className="small"
          onClick={resetTarget}
          disabled={!resetVia || !!f.busy}
          title={
            resetVia
              ? `Reset the target through the ${resetVia} and keep watching, to capture the boot log. Connecting the ST-LINK halts the core; this also starts it again.`
              : 'Connect an ST-LINK in the Connection panel to reset the target from here'
          }
        >
          ⟲ Reset target
        </button>
        {link?.setSignals && (
          <span className="signals">
            {(['dtr', 'rts'] as const).map((k) => (
              <button
                key={k}
                className={'small sig' + (signals[k] ? ' on' : signals[k] === false ? ' off' : '')}
                onClick={() => void toggleSignal(k)}
                aria-pressed={!!signals[k]}
                title={`${k.toUpperCase()} line: ${signals[k] === null ? 'not set yet' : signals[k] ? 'on (asserted)' : 'off'}. Click to switch. Some boards use DTR/RTS for reset or boot mode.`}
              >
                {k.toUpperCase()}
              </button>
            ))}
          </span>
        )}
        <span className="grow" />
        <button
          className={'small plaintoggle' + (plain ? ' on' : '')}
          onClick={() => setPlain(!plain)}
          disabled={hex}
          title="Show the raw text without log levels, colours or filters"
          aria-pressed={plain}
        >
          {plain ? 'Plain text: on' : 'Plain text: off'}
        </button>
        <button
          className={'small plaintoggle' + (hex ? ' on' : '')}
          onClick={() => setHex(!hex)}
          title="Show the bytes as hex and ASCII, received and sent (last 1 MiB)"
          aria-pressed={hex}
        >
          {hex ? 'Hex: on' : 'Hex: off'}
        </button>
      </div>

      <div className="toolbar swobar">
        {!plain && !hex && (
          <div className="levels">
            {LOG_LEVELS.map((lv) => (
              <button
                key={lv}
                className={`lvl lvl-${lv}` + (levels[lv] ? ' on' : '')}
                onClick={() => toggleLevel(lv)}
                onDoubleClick={() => only(lv)}
                title={`${LEVEL_NAMES[lv]}: click to show or hide, double-click to show only this level`}
              >
                {LEVEL_NAMES[lv]} <span className="cnt">{s.levelCounts[lv]}</span>
              </button>
            ))}
            <button className={'lvl lvl-none' + (showUnleveled ? ' on' : '')} onClick={() => setShowUnleveled(!showUnleveled)} title="Lines with no log level">
              Other
            </button>
            <select value={tag} onChange={(e) => setTag(e.target.value)} title="Filter by component tag">
              <option value="">All tags</option>
              {tags.map(([t, n]) => <option key={t} value={t}>{t} ({n})</option>)}
            </select>
          </div>
        )}
        {!hex && <input className="swofilter" placeholder="Search (regex)" value={query} onChange={(e) => setQuery(e.target.value)} />}
        <select className="timesel" value={timeMode} onChange={(e) => setTimeMode(e.target.value as TimeMode)} title="Time column: clock time, or time since the previous line">
          {Object.entries(TIME_MODES).map(([k, v]) => <option key={k} value={k}>Time: {v}</option>)}
        </select>
        <label className="check"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />Follow</label>
        {!hex && (
          <>
            <label className="check" title="Stop the view at the first error line so it does not scroll away; data keeps arriving">
              <input type="checkbox" checked={pauseOnError} onChange={(e) => setPauseOnError(e.target.checked)} />
              Pause on error
            </label>
            <button className={'small' + (paused ? ' on' : '')} onClick={togglePause} title="Freeze the view; data keeps arriving">
              {paused ? '▶ Resume' : '⏸ Pause'}
            </button>
          </>
        )}
        <span className="grow" />
        <button className={'small' + (showPlot ? ' on' : '')} onClick={() => setShowPlot(!showPlot)} title="Plot numbers from the log: key=value pairs, or lines of bare numbers">
          📈 Plot{plotStore.current.series.size ? ` (${plotStore.current.series.size})` : ''}
        </button>
        <button
          className={'small' + (showFault ? ' on' : '') + (faultCount ? ' faultbtn' : '')}
          onClick={() => setShowFault(!showFault)}
          title="Decode a Cortex-M fault dump (HardFault, BusFault …) with your ELF's symbols"
        >
          ⚠ Fault{faultCount ? ` (${faultCount})` : ''}
        </button>
        {!hex && (
          <button className={'small' + (showRules ? ' on' : '')} onClick={() => setShowRules(!showRules)} title="Colour lines that match your own patterns">
            Highlight{rules.length ? ` (${rules.length})` : ''}
          </button>
        )}
        {recording ? (
          <button className="small rec on" onClick={() => void stopRecording()} title={`Recording to ${recording.name}`}>
            ■ Stop recording ({recording.rec.lines.toLocaleString()})
          </button>
        ) : (
          <button
            className="small rec"
            onClick={() => void startRecording()}
            disabled={!canRecord}
            title={canRecord ? 'Write every line to a file as it arrives, for long runs' : 'Recording to a file needs Chrome or Edge on desktop'}
          >
            ● Record…
          </button>
        )}
        <button className="small" onClick={() => s.clear()}>Clear</button>
        <button className="small" onClick={exportTxt} disabled={!s.lines.length}>Export .txt</button>
      </div>

      {showRules && !hex && (
        <div className="rules">
          <input
            className="mono"
            placeholder="Pattern (regex), e.g. timeout|overrun"
            value={newRule.pattern}
            onChange={(e) => setNewRule({ ...newRule, pattern: e.target.value })}
            onKeyDown={(e) => e.key === 'Enter' && addRule()}
            aria-invalid={!!newRule.pattern && !compilePattern(newRule.pattern)}
          />
          <select value={newRule.color} onChange={(e) => setNewRule({ ...newRule, color: e.target.value as HighlightColor })}>
            {HIGHLIGHT_COLORS.map((c) => <option key={c}>{c}</option>)}
          </select>
          <button className="small" onClick={addRule} disabled={!compilePattern(newRule.pattern)}>Add</button>
          {rules.map((r) => (
            <span key={r.pattern} className={`rule hl-${r.color}`}>
              <code>{r.pattern}</code>
              <button className="small x" onClick={() => setRules(rules.filter((x) => x !== r))} aria-label={`Remove ${r.pattern}`}>×</button>
            </span>
          ))}
          {!rules.length && <span className="muted">No rules yet. Matching lines get a coloured bar and background; the first matching rule wins.</span>}
        </div>
      )}

      {paused && !hex && (
        <div className="pausebar">
          ⏸ {paused.why === 'error' ? 'Paused at an error line' : 'Paused'} ({clockTime(paused.at)}) · {newSincePause.toLocaleString()} new lines since
          <button className="small" onClick={() => setPaused(null)}>▶ Resume</button>
        </div>
      )}

      {showFault && <FaultPanel f={f} fault={fault} onClose={() => setShowFault(false)} />}

      {showPlot && (
        <PlotPanel
          store={plotStore.current}
          active={active}
          fileName="serial-plot"
          hint={<>No numbers yet. Lines like <code>temp=23.5</code>, <code>I (5) adc: ch0=2197</code> or <code>12, 4.5, -3</code> are plotted.</>}
        />
      )}

      <div className={'swobody mono' + (plain && !hex ? ' plain' : '') + (hex ? ' hex' : '')} ref={body}>
        {!s.lines.length && !s.pending() && !s.raw.length && (
          <div className="muted swohint">
            Connect to the board's UART (for example the ST-LINK virtual COM port). ESP-IDF style lines such as
            <code> E (1234) TAG: message</code>, Zephyr logs and lines with ERROR / WARN / INFO / DEBUG are coloured by level.
          </div>
        )}
        {hex
          ? rows.map((r, i) => (
              <div key={i} className={'hrow ' + r.dir}>
                {timeMode !== 'off' && <span className="t">{timeMode === 'clock' ? clockTime(r.at) : i ? deltaTime(r.at - rows[i - 1].at) : '+0.000'}</span>}
                <span className="dir">{r.dir === 'rx' ? 'RX' : 'TX'}</span>
                <span className="off">{r.offset.toString(16).padStart(8, '0')}</span>
                <span className="hx">
                  {Array.from(r.bytes, (b, k) => (
                    <Fragment key={k}>{(k === 8 ? '  ' : k ? ' ' : '') + hexOf(b)}</Fragment>
                  ))}
                  {'   '.repeat(16 - r.bytes.length) + (r.bytes.length <= 8 ? ' ' : '')}
                </span>
                <span className="asc">{Array.from(r.bytes, asciiOf).join('')}</span>
              </div>
            ))
          : shown.map((l, i) =>
              plain ? (
                <div key={i} className={'mline ' + l.kind + hlClass(l)}>
                  {timeCell(l, shown[i - 1])}
                  <span className="x">{l.kind === 'tx' ? '> ' : ''}{stripAnsi(l.text)}</span>
                </div>
              ) : (
                <div key={i} className={`mline ${l.kind}` + (l.level ? ` L${l.level}` : '') + hlClass(l)}>
                  {timeCell(l, shown[i - 1])}
                  <span className={'badge' + (l.level ? ` b${l.level}` : '')}>{l.kind === 'tx' ? '>' : l.kind === 'event' ? '·' : l.level ?? ''}</span>
                  <span className="x">{l.text.includes('\x1b') ? <Colored text={l.text} /> : l.text}</span>
                </div>
              ),
            )}
      </div>

      <div className="macros">
        <span className="muted">Saved:</span>
        {saved.map((c) => (
          <span key={c.text} className="macro">
            <button className="small" onClick={() => void sendText(c.text)} disabled={!link} title={`Send "${c.text}"`}>{c.label}</button>
            <button className="small x" onClick={() => setSaved(saved.filter((x) => x !== c))} title={`Remove "${c.label}"`} aria-label={`Remove ${c.label}`}>
              ×
            </button>
          </span>
        ))}
        <button
          className="small"
          onClick={saveCommand}
          disabled={!input.trim() && !historyList.length}
          title="Save the command in the box (or the last one sent) as a one-click button"
        >
          + Save command
        </button>
        {!saved.length && <span className="muted">none yet. Type a command and click “+ Save command”.</span>}
      </div>

      <div className="sendbar">
        <input
          className="mono"
          placeholder={link ? 'Send to the device (Enter; ↑/↓ for history)' : 'Connect to send'}
          value={input}
          disabled={!link}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={onSendKey}
        />
        <select value={eol} onChange={(e) => setEol(e.target.value)} title="Line ending added to what you send">
          {Object.keys(EOL).map((k) => <option key={k}>{k}</option>)}
        </select>
        <button onClick={send} disabled={!link}>Send</button>
        <span className="muted swostats">
          {(s.bytes / 1024).toFixed(1)} KB · {s.lines.length.toLocaleString()} lines
          {s.dropped ? ` · ${s.dropped.toLocaleString()} old lines dropped` : ''}
          {recording ? ` · ● ${recording.name}` : ''}
        </span>
      </div>
    </div>
  );
}
