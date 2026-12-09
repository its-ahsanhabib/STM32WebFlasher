import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Flasher } from './useFlasher';
import { download } from './download';
import { Colored } from './Ansi';
import { MonitorLine, MonitorSession } from '../core/monitor/session';
import { LEVEL_NAMES, LOG_LEVELS, LogLevel } from '../core/monitor/logline';
import { MonitorLink, openSerialMonitor, openSimulatedMonitor, SerialFormat } from '../core/monitor/link';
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
  const [baud, setBaud] = useState(115200);
  const [format, setFormat] = useState('8N1');
  const [link, setLink] = useState<MonitorLink | null>(null);
  const [plain, setPlain] = useState(false);
  const [levels, setLevels] = useState<Record<LogLevel, boolean>>({ E: true, W: true, I: true, D: true, V: true });
  const [showUnleveled, setShowUnleveled] = useState(true);
  const [tag, setTag] = useState('');
  const [query, setQuery] = useState('');
  const [showTime, setShowTime] = useState(true);
  const [follow, setFollow] = useState(true);
  const [input, setInput] = useState('');
  const [eol, setEol] = useState('CRLF');
  const [, setTick] = useState(0);
  const session = useRef(new MonitorSession());
  const body = useRef<HTMLDivElement>(null);
  const linkRef = useRef<MonitorLink | null>(null);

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

  // Close the port when the app goes away.
  useEffect(() => () => void linkRef.current?.close(), []);

  const connect = async () => {
    const s = session.current;
    const onData = (c: Uint8Array) => s.feed(c);
    const onClose = (error?: string) => {
      if (error) {
        f.logger.error(`Serial monitor: ${error}`);
        s.note(`--- ${error} ---`);
      }
      linkRef.current = null;
      setLink(null);
    };
    try {
      const l = useSim
        ? openSimulatedMonitor(onData, onClose)
        : await openSerialMonitor(await requestSerialPort(), { baudRate: baud, ...FORMATS[format] }, onData, onClose);
      linkRef.current = l;
      setLink(l);
      const what = useSim ? 'simulated device' : `${l.name} at ${baud} baud ${format}`;
      s.note(`--- connected: ${what} ---`);
      f.logger.success(`Serial monitor connected: ${what}`);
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

  const send = async () => {
    if (!link || (!input && EOL[eol] === '')) return;
    try {
      await link.write(new TextEncoder().encode(input + EOL[eol]));
      session.current.note(input, 'tx');
      setInput('');
    } catch (e) {
      f.logger.error(`Serial monitor send failed: ${errorMessage(e)}`);
    }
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

  return (
    <div className="view serial" style={{ display: active ? undefined : 'none' }}>
      <div className="toolbar">
        <label>
          Source
          <select value={useSim ? 'sim' : 'port'} onChange={(e) => setUseSim(e.target.value === 'sim')} disabled={!!link}>
            <option value="port" disabled={!isWebSerialSupported()}>Serial port</option>
            <option value="sim">Simulator</option>
          </select>
        </label>
        <label>
          Baud
          <select value={baud} onChange={(e) => setBaud(Number(e.target.value))} disabled={!!link || useSim}>
            {BAUDS.map((b) => <option key={b} value={b}>{b.toLocaleString()}</option>)}
          </select>
        </label>
        <label>
          Format
          <select value={format} onChange={(e) => setFormat(e.target.value)} disabled={!!link || useSim}>
            {Object.keys(FORMATS).map((k) => <option key={k}>{k}</option>)}
          </select>
        </label>
        {link ? (
          <button className="primary danger" onClick={disconnect}>Disconnect</button>
        ) : (
          <button className="primary" onClick={connect}>Connect</button>
        )}
        <span className="muted linkname">{link ? `● ${link.name}` : '○ not connected'}</span>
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

      <div className="sendbar">
        <input
          className="mono"
          placeholder={link ? 'Send to the device (Enter)' : 'Connect to send'}
          value={input}
          disabled={!link}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void send()}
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
