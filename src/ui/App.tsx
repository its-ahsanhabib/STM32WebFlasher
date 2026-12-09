import { useEffect, useState } from 'react';
import { useFlasher } from './useFlasher';
import { ConnectionPanel } from './ConnectionPanel';
import { MemoryView } from './MemoryView';
import { ProgramView } from './ProgramView';
import { EraseView } from './EraseView';
import { OptionBytesView } from './OptionBytesView';
import { SwoView } from './SwoView';
import { SerialView } from './SerialView';
import { SetupView } from './SetupView';
import { LogPanel } from './LogPanel';
import { usePersistent } from './persist';
import { isWebSerialSupported } from '../core/transport/serial';
import { isWebUsbSupported } from '../core/protocols/dfu/dfu';

type Tab = 'program' | 'memory' | 'erase' | 'ob' | 'swo' | 'serial' | 'setup';
const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: 'program', label: 'Program', icon: '⇩' },
  { id: 'memory', label: 'Memory', icon: '▦' },
  { id: 'erase', label: 'Erase', icon: '⌫' },
  { id: 'ob', label: 'Option Bytes', icon: '⚑' },
  { id: 'swo', label: 'SWO', icon: '≋' },
  { id: 'serial', label: 'Serial', icon: '⌨' },
  { id: 'setup', label: 'Setup', icon: '⚙' },
];

export function App() {
  const f = useFlasher();
  const [tab, setTab] = useState<Tab>('program');
  // On narrow screens the connection panel folds away once connected, and opens from the header.
  const [sideOpen, setSideOpen] = useState(true);
  const [logOpen, setLogOpen] = usePersistent('ui.logOpen', true);
  const connected = !!f.target;
  useEffect(() => setSideOpen(!connected), [connected]);
  const supported = isWebSerialSupported() || isWebUsbSupported();
  const pct = f.progress && f.progress.total ? Math.round((f.progress.done / f.progress.total) * 100) : 0;

  return (
    <div className={'app' + (sideOpen ? ' side-open' : '') + (logOpen ? '' : ' log-closed')}>
      <header>
        <div className="brand">
          <span className="logo">◆</span> STM32 Web Flasher
        </div>
        <span className="tag">UART · USB DFU · ST-LINK · SWO</span>
        <span className="grow" />
        <button
          className={'pill' + (f.target ? ' ok' : '')}
          onClick={() => setSideOpen(!sideOpen)}
          aria-expanded={sideOpen}
          title={sideOpen ? 'Hide the connection panel' : 'Show the connection panel'}
        >
          <span className="pilltext">{f.target ? `Connected · ${f.target.name}` : 'Disconnected'}</span>
          <span className="pillcaret">{sideOpen ? '▴' : '▾'}</span>
        </button>
      </header>
      {!supported && (
        <div className="banner">
          This browser has no Web Serial / WebUSB support. Open this page in Chrome or Edge on Windows or Linux. The Simulator
          still works.
        </div>
      )}
      <nav>
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? 'on' : ''} onClick={(e) => { setTab(t.id); e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }} title={t.label}>
            <span className="ico">{t.icon}</span>
            <span>{t.label}</span>
          </button>
        ))}
      </nav>
      <main>
        {tab === 'program' && <ProgramView f={f} />}
        {tab === 'memory' && <MemoryView f={f} />}
        {tab === 'erase' && <EraseView f={f} />}
        {tab === 'ob' && <OptionBytesView f={f} />}
        <SwoView f={f} active={tab === 'swo'} />
        <SerialView f={f} active={tab === 'serial'} />
        {tab === 'setup' && <SetupView />}
      </main>
      <ConnectionPanel f={f} />
      <footer>
        <div className="progress">
          <div className="bar" style={{ width: `${f.busy ? pct : f.progress ? 100 : 0}%` }} />
          <span className="ptext">
            {f.busy ? `${f.progress?.phase ?? f.busy}… ${f.progress ? pct + '%' : ''}` : f.progress ? 'Done' : 'Idle'}
          </span>
        </div>
        {f.busy && f.busy !== 'Connecting' && (
          <button className="small" onClick={f.cancel}>Cancel</button>
        )}
        <LogPanel f={f} open={logOpen} onToggle={() => setLogOpen(!logOpen)} />
      </footer>
    </div>
  );
}
