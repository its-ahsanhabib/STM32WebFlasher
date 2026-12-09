import { useEffect, useState } from 'react';
import type { SwoProfile, ProfileSummary } from '../core/swo/profile';
import type { Flasher } from './useFlasher';

const REFRESH_MS = 500;

function dur(sec: number): string {
  if (sec >= 1) return `${sec.toFixed(2)} s`;
  if (sec >= 0.9995e-3) return `${(sec * 1e3).toFixed(2)} ms`;
  return `${(sec * 1e6).toFixed(1)} µs`;
}

/** Interrupt timing and PC-sampling hotspots for the SWO tab. */
export function ProfilePanel({ f, profile, active, pcSampling }: { f: Flasher; profile: SwoProfile | null; active: boolean; pcSampling: boolean }) {
  const [sum, setSum] = useState<ProfileSummary | null>(null);
  const elf = f.elf;

  useEffect(() => {
    if (!profile || !active) return;
    let last = -1;
    let lastElf: unknown = undefined;
    const tick = () => {
      if (profile.version === last && lastElf === elf) return;
      last = profile.version;
      lastElf = elf;
      setSum(profile.summary(elf?.elf ?? null));
    };
    tick();
    const id = setInterval(tick, REFRESH_MS);
    return () => clearInterval(id);
  }, [profile, active, elf]);

  const loadElf = async (file: File) => f.loadElf(file.name, new Uint8Array(await file.arrayBuffer()));
  const reset = () => {
    profile?.reset();
    setSum(profile?.summary(elf?.elf ?? null) ?? null);
  };
  const pc = sum?.pc;
  const maxPct = Math.max(1, ...(pc?.rows.map((r) => r.pct) ?? [1]));

  return (
    <div className="profilepanel">
      <div className="profilehead">
        <b>Profiler</b>
        <button className="small" onClick={reset} disabled={!profile}>Reset</button>
        <span className="grow" />
        <span className="muted symsrc">{elf ? `Symbols: ${elf.name}` : 'No ELF: addresses only'}</span>
        <label className="small filebtn" title="Firmware .elf with symbols, to name functions and interrupt handlers. An ELF loaded in the Program tab is used automatically.">
          {elf ? 'Change ELF…' : 'Load ELF…'}
          <input type="file" accept=".elf,.axf,.out" onChange={(e) => e.target.files?.[0] && void loadElf(e.target.files[0])} />
        </label>
      </div>
      <div className="profilecols">
        <section>
          <div className="profiletitle">
            Interrupts
            {sum?.isrSource && <span className="muted"> · from {sum.isrSource}, {dur(sum.isrElapsed)}</span>}
            {!!sum?.markerGlitches && <span className="muted"> · {sum.markerGlitches} bad markers skipped</span>}
          </div>
          {sum?.isrs.length ? (
            <table className="proftable mono">
              <thead>
                <tr><th>Handler</th><th>Count</th><th>Avg</th><th>Min</th><th>Max</th><th>CPU</th></tr>
              </thead>
              <tbody>
                {sum.isrs.map((r) => (
                  <tr key={r.exc} className={r.active ? 'activeisr' : undefined}>
                    <td title={`exception ${r.exc}`}>{r.name}</td>
                    <td>{r.count.toLocaleString()}</td>
                    <td>{dur(r.avgDur)}</td>
                    <td>{dur(r.minDur)}</td>
                    <td>{dur(r.maxDur)}</td>
                    <td>{r.cpuPct.toFixed(2)}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="muted profhint">
              No interrupt data. Write ISR markers to stimulus port 31 at handler entry and exit
              (DD-SWOV <code>swo_isr_event()</code>): exact timing, nothing lost.
            </div>
          )}
        </section>
        <section>
          <div className="profiletitle">
            Hotspots
            {pc && pc.total > 0 && (
              <span className="muted"> · {pc.total.toLocaleString()} PC samples, {pc.sleepPct.toFixed(1)}% asleep</span>
            )}
          </div>
          {pc && pc.rows.length ? (
            <table className="proftable mono">
              <thead>
                <tr><th>Function</th><th>Samples</th><th>CPU</th><th /></tr>
              </thead>
              <tbody>
                {pc.rows.map((r) => (
                  <tr key={r.name}>
                    <td title={`0x${r.addr.toString(16).toUpperCase().padStart(8, '0')}`}>{r.name}</td>
                    <td>{r.count.toLocaleString()}</td>
                    <td>{r.pct.toFixed(1)}%</td>
                    <td className="barcell"><span className="bar" style={{ width: `${(100 * r.pct) / maxPct}%` }} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="muted profhint">
              {pcSampling
                ? 'Waiting for PC samples…'
                : 'No PC samples. Tick "PC sampling" before starting (needs "Set up SWO on the target"), or enable DWT PC sampling in the firmware.'}
            </div>
          )}
          {pc && pc.total > 0 && !pc.symbolsLoaded && <div className="muted profhint">Load the firmware ELF to see function names.</div>}
        </section>
      </div>
    </div>
  );
}
