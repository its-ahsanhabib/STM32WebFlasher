import { useMemo, useState } from 'react';
import { Flasher } from './useFlasher';
import { eraseSectors, massErase } from '../core/flasher/operations';
import { addr, formatSize } from '../core/util/bytes';

export function EraseView({ f }: { f: Flasher }) {
  const [sel, setSel] = useState<Set<number>>(new Set());
  const sectors = useMemo(() => f.target?.flash.sectors ?? [], [f.target]);

  if (!f.target) return <div className="view"><div className="empty">Connect to a target to erase its flash.</div></div>;

  const toggle = (i: number) => {
    const n = new Set(sel);
    if (n.has(i)) n.delete(i);
    else n.add(i);
    setSel(n);
  };
  const all = sel.size === sectors.length;

  const doMass = () => {
    if (confirm('Erase the ENTIRE flash memory?')) f.run('Full chip erase', massErase);
  };
  const doSel = () => {
    const list = sectors.filter((s) => sel.has(s.index));
    if (confirm(`Erase ${list.length} sector(s)?`)) f.run('Sector erase', (ctx) => eraseSectors(ctx, list));
  };
  const doRdp = () => {
    if (!f.programmer.current?.readoutUnprotect) return;
    if (!confirm('Removing readout protection performs a FULL CHIP ERASE and resets the device. Continue?')) return;
    f.run('Readout unprotect', async (ctx) => {
      ctx.log.info('Removing readout protection…');
      await ctx.p.readoutUnprotect!();
      ctx.log.success('Readout protection removed');
    });
  };

  return (
    <div className="view">
      <div className="toolbar">
        <button className="primary danger" onClick={doMass} disabled={!!f.busy}>Full chip erase</button>
        <button onClick={doSel} disabled={!sel.size || !!f.busy}>Erase selected ({sel.size})</button>
        <span className="grow" />
        <button onClick={() => setSel(all ? new Set() : new Set(sectors.map((s) => s.index)))}>
          {all ? 'Select none' : 'Select all'}
        </button>
      </div>
      <div className="sectorgrid">
        {sectors.map((s) => (
          <label key={s.index} className={'sector' + (sel.has(s.index) ? ' on' : '')}>
            <input type="checkbox" checked={sel.has(s.index)} onChange={() => toggle(s.index)} />
            <span className="idx">#{s.index}</span>
            <span className="mono">{addr(s.address)}</span>
            <span className="sz">{formatSize(s.size)}</span>
          </label>
        ))}
      </div>
      {f.programmer.current?.readoutUnprotect && (
        <section className="card dangerzone">
          <h3>Danger zone</h3>
          <p>Disable readout protection (RDP level 1 → 0). This mass-erases the flash.</p>
          <button className="danger" onClick={doRdp} disabled={!!f.busy}>Remove readout protection</button>
        </section>
      )}
    </div>
  );
}
