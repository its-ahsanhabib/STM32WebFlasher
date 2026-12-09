import { useState } from 'react';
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
  const supported = isWebSerialSupported() || isWebUsbSupported();
  const pct = f.progress && f.progress.total ? Math.round((f.progress.done / f.progress.total) * 100) : 0;

  return (
    <div className="app">
      <header>
        <div className="brand">
          <span className="logo">◆</span> STM32 Web Flasher
        </div>
        <span className="tag">UART · USB DFU · ST-LINK · SWO</span>
        <span className="grow" />
        {f.target ? <span className="pill ok">Connected · {f.target.name}</span> : <span className="pill">Disconnected</span>}
      </header>
      {!supported && (
        <div className="banner">
          This browser has no Web Serial / WebUSB support. Open this page in Chrome or Edge on Windows or Linux. The Simulator
          still works.
        </div>
      )}
      <nav>
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? 'on' : ''} onClick={() => setTab(t.id)} title={t.label}>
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
        <LogPanel f={f} />
      </footer>
    </div>
  );
}
