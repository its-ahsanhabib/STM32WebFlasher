import { useEffect, useRef, useState } from 'react';
import { Flasher } from './useFlasher';
import { download } from './download';

export function LogPanel({ f, open, onToggle }: { f: Flasher; open: boolean; onToggle: () => void }) {
  const [verbose, setVerbose] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [f.logs, verbose, open]);

  const shown = verbose ? f.logs : f.logs.filter((l) => l.level !== 'debug');
  const fmt = (d: Date) => d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0');

  return (
    <div className="log">
      <div className="loghead">
        <b>Log</b>
        <label className="check">
          <input type="checkbox" checked={verbose} onChange={(e) => setVerbose(e.target.checked)} /> Verbose
        </label>
        <span className="grow" />
        <button className="small" onClick={() => download('stm32-web-flasher.log', f.logs.map((l) => `${fmt(l.time)} ${l.level.toUpperCase()} ${l.message}`).join('\n'), 'text/plain')}>
          Save
        </button>
        <button className="small" onClick={f.clearLog}>Clear</button>
        <button className="small" onClick={onToggle} aria-expanded={open} title={open ? 'Hide the log' : 'Show the log'}>
          {open ? '▾ Hide' : '▴ Show'}
        </button>
      </div>
      {open && <div className="logbody" ref={box}>
        {shown.map((l, i) => (
          <div key={i} className={'line ' + l.level}>
            <span className="t">{fmt(l.time)}</span> {l.message}
          </div>
        ))}
      </div>}
    </div>
  );
}
