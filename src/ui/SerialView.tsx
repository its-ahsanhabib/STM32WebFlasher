import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Flasher } from './useFlasher';
import { download } from './download';
import { Colored } from './Ansi';
import { usePersistent } from './persist';
import { MonitorLine, MonitorSession } from '../core/monitor/session';
import { LEVEL_NAMES, LOG_LEVELS, LogLevel } from '../core/monitor/logline';
import { MonitorLink, openSerialMonitor, openSimulatedMonitor, SerialFormat } from '../core/monitor/link';
import { CommandHistory, cleanSavedCommands, SavedCommand } from '../core/monitor/history';
import { findPort, parsePortId, pause, PortId, portId, portLabel, waitForPort } from '../core/monitor/reconnect';
import { isWebSerialSupported, requestSerialPort } from '../core/transport/serial';
import { stripAnsi } from '../core/swo/ansi';
import { errorMessage } from '../core/util/errors';

const SHOWN = 3000;
const BAUDS = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1_000_000, 1_500_000, 2_000_000];
const FORMATS: Record<string, Omit<SerialFormat, 'baudRate'>> = {
  '8N1': { dataBits: 8, parity: 'none', stopBits: 1 },
  '8E1': { dataBits: 8, parity: 'even', stopBits: 1 },
  '8O1': { dataBits: 8, parity: 'odd', stopBits: 1 },
  '8N2': { dataBits: 8, parity: 'none', stopBits: 2 },
  '7E1': { dataBits: 7, parity: 'even', stopBits: 1 },
};
const EOL: Record<string, string> = { LF: '\n', CRLF: '\r\n', CR: '\r', None: '' };

const num = (ok: (n: number) => boolean) => (x: unknown) => (typeof x === 'number' && ok(x) ? x : null);
const oneOf = (keys: string[]) => (x: unknown) => (typeof x === 'string' && keys.includes(x) ? x : null);
const bool = (x: unknown) => (typeof x === 'boolean' ? x : null);
const strings = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : null);

const fmtClock = (ms: number) => {
  const d = new Date(ms);
  return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, '0')}`;
};

/**
 * Serial monitor in the style of `idf.py monitor`: the target's UART log with error / warning /
 * info / debug / verbose levels, filters, and a plain-text mode. Owns its own serial port, so it
 * can run next to an ST-LINK connection. Stays mounted while hidden, like the SWO tab.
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
  const [link, setLink] = useState<MonitorLink | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [plain, setPlain] = useState(false);
  const [levels, setLevels] = useState<Record<LogLevel, boolean>>({ E: true, W: true, I: true, D: true, V: true });
  const [showUnleveled, setShowUnleveled] = useState(true);
  const [tag, setTag] = useState('');
  const [query, setQuery] = useState('');
  const [showTime, setShowTime] = useState(true);
  const [follow, setFollow] = useState(true);
  const [input, setInput] = useState('');
  const [, setTick] = useState(0);
  const session = useRef(new MonitorSession());
  const body = useRef<HTMLDivElement>(null);
  const linkRef = useRef<MonitorLink | null>(null);
  const portRef = useRef<SerialPort | null>(null);
  const reconRef = useRef<AbortController | null>(null);
  const history = useRef(new CommandHistory(historyList));
  // onClose runs long after the render that opened the port: read settings through a ref.
  const live = useRef({ autoReconnect, lastPort, useSim });
  live.current = { autoReconnect, lastPort, useSim };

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

  // Stop reconnecting and close the port when the app goes away.
  useEffect(
    () => () => {
      reconRef.current?.abort();
      void linkRef.current?.close();
    },
    [],
  );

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

  const sendText = async (text: string) => {
    if (!link || (!text && EOL[eol] === '')) return false;
    try {
      await link.write(new TextEncoder().encode(text + EOL[eol]));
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

  const s = session.current;
  const tags = useMemo(() => [...s.tags].sort((a, b) => a[0].localeCompare(b[0])), [s, s.version]); // eslint-disable-line react-hooks/exhaustive-deps

  const shown = useMemo(() => {
    const pending = s.pending();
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
      if (!plain && l.kind === 'rx') {
        if (l.level ? !levels[l.level] : !showUnleveled) continue;
        if (tag && l.tag !== tag) continue;
      }
      if (q && !q.test(stripAnsi(l.text))) continue;
      out.push(l);
    }
    return out.reverse();
  }, [s, s.version, plain, levels, showUnleveled, tag, query]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    if (follow && body.current) body.current.scrollTop = body.current.scrollHeight;
  });

  const exportTxt = () => {
    const text = s.lines.map((l) => `${fmtClock(l.at)}  ${l.kind === 'tx' ? '> ' : ''}${stripAnsi(l.text)}`).join('\n');
    download(`serial-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`, text + '\n', 'text/plain');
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
        <span className="grow" />
        <button
          className={'small plaintoggle' + (plain ? ' on' : '')}
          onClick={() => setPlain(!plain)}
          title="Show the raw text without log levels, colours or filters"
          aria-pressed={plain}
        >
          {plain ? 'Plain text: on' : 'Plain text: off'}
        </button>
      </div>

      <div className="toolbar swobar">
        {!plain && (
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
        <input className="swofilter" placeholder="Search (regex)" value={query} onChange={(e) => setQuery(e.target.value)} />
        <label className="check"><input type="checkbox" checked={showTime} onChange={(e) => setShowTime(e.target.checked)} />Time</label>
        <label className="check"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />Follow</label>
        <span className="grow" />
        <button className="small" onClick={() => s.clear()}>Clear</button>
        <button className="small" onClick={exportTxt} disabled={!s.lines.length}>Export .txt</button>
      </div>

      <div className={'swobody mono' + (plain ? ' plain' : '')} ref={body}>
        {!s.lines.length && !s.pending() && (
          <div className="muted swohint">
            Connect to the board's UART (for example the ST-LINK virtual COM port). ESP-IDF style lines such as
            <code> E (1234) TAG: message</code>, Zephyr logs and lines with ERROR / WARN / INFO / DEBUG are coloured by level.
          </div>
        )}
        {shown.map((l, i) =>
          plain ? (
            <div key={i} className={'mline ' + l.kind}>
              {showTime && <span className="t">{fmtClock(l.at)}</span>}
              <span className="x">{l.kind === 'tx' ? '> ' : ''}{stripAnsi(l.text)}</span>
            </div>
          ) : (
            <div key={i} className={`mline ${l.kind}` + (l.level ? ` L${l.level}` : '')}>
              {showTime && <span className="t">{fmtClock(l.at)}</span>}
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
        </span>
      </div>
    </div>
  );
}
