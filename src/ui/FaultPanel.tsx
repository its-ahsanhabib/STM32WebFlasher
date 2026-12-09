import { useMemo, useState } from 'react';
import { Flasher } from './useFlasher';
import { analyseFault, excReturn } from '../core/monitor/fault';
import { clockTime } from '../core/monitor/recorder';
import { stripAnsi } from '../core/swo/ansi';

const ORDER = ['PC', 'LR', 'SP', 'MSP', 'PSP', 'PSR', 'R0', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12', 'EXC_RETURN', 'CFSR', 'HFSR', 'MMFAR', 'BFAR', 'AFSR', 'DFSR', 'SHCSR'];
const STATUS = new Set(['PSR', 'CFSR', 'HFSR', 'AFSR', 'DFSR', 'SHCSR']);
const hex = (a: number) => '0x' + (a >>> 0).toString(16).padStart(8, '0');

export interface CapturedFault {
  lines: string[];
  at: number;
}

/**
 * Decoded Cortex-M fault: likely cause, registers with symbol names, fault status bits.
 * Shows the last fault seen in the log, or decodes a pasted dump.
 */
export function FaultPanel({ f, fault, onClose }: { f: Flasher; fault: CapturedFault | null; onClose: () => void }) {
  const [pasted, setPasted] = useState('');
  const [usePaste, setUsePaste] = useState(false);
  const symbols = f.elf?.elf.symbols ?? null;
  const source = usePaste || !fault ? (pasted.trim() ? { lines: pasted.split(/\r?\n/), at: Date.now() } : null) : fault;
  const r = useMemo(() => (source ? analyseFault(source.lines, source.at, symbols) : null), [source?.lines, source?.at, symbols]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadElf = async (file: File) => f.loadElf(file.name, new Uint8Array(await file.arrayBuffer()));
  const sym = (name: string, v: number) => {
    if (STATUS.has(name)) return '';
    if (name === 'LR' || name === 'EXC_RETURN') {
      const er = excReturn(v);
      if (er) return er.replace('EXC_RETURN: ', '');
    }
    return symbols?.describe(v) ?? '';
  };
  const resolved = r && symbols ? r.addresses.map((a) => [a, symbols.lookupFunction(a) ? symbols.describe(a) : undefined] as const).filter(([, d]) => d) : [];

  return (
    <div className="faultpanel">
      <div className="faulthead">
        <b>{r ? `⚠ ${r.kind}${usePaste || !fault ? ' (pasted)' : ` at ${clockTime(r.at)}`}` : 'Fault decoder'}</b>
        <span className="muted symsrc">
          Symbols: {f.elf ? <>{f.elf.name} ({f.elf.elf.symbols.functions.length.toLocaleString()} functions)</> : 'none'}
        </span>
        <label className="small filebtn" title="Firmware .elf with symbols, to name the addresses. An ELF loaded in the Program tab is used automatically.">
          {f.elf ? 'Change ELF…' : 'Load ELF…'}
          <input type="file" accept=".elf,.axf,.out" onChange={(e) => e.target.files?.[0] && void loadElf(e.target.files[0])} />
        </label>
        {fault && (
          <button className="small" onClick={() => setUsePaste(!usePaste)}>{usePaste ? 'Show captured fault' : 'Paste a dump…'}</button>
        )}
        <span className="grow" />
        <button className="small" onClick={onClose} aria-label="Close fault decoder">×</button>
      </div>

      {(usePaste || !fault) && (
        <textarea
          className="mono faultpaste"
          placeholder={'Paste a fault dump, e.g.\nHardFault!\nR0 = 0x00000000 LR = 0x080012a7 PC = 0x08000d3c\nCFSR = 0x00008200 HFSR = 0x40000000 BFAR = 0x00000004'}
          value={pasted}
          onChange={(e) => setPasted(e.target.value)}
        />
      )}

      {r && (
        <div className="faultbody">
          <ul className="hints">
            {r.hints.map((h, i) => <li key={i}>{h}</li>)}
          </ul>
          {(r.cfsr.length > 0 || r.hfsr.length > 0) && (
            <div className="faultbits">
              {[...r.hfsr.map((b) => ['HFSR', b] as const), ...r.cfsr.map((b) => ['CFSR', b] as const)].map(([reg, b]) => (
                <div key={reg + b.name}><code>{reg}.{b.name}</code> {b.meaning}</div>
              ))}
            </div>
          )}
          {Object.keys(r.regs).length > 0 && (
            <table className="regs mono">
              <tbody>
                {Object.entries(r.regs)
                  .sort((a, b) => (ORDER.indexOf(a[0]) + 1 || 99) - (ORDER.indexOf(b[0]) + 1 || 99))
                  .map(([n, v]) => (
                    <tr key={n}>
                      <th>{n}</th>
                      <td>{hex(v)}</td>
                      <td className="sym">{sym(n, v)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          )}
          {r.addresses.length > 0 && (
            <div className="faultaddrs">
              {symbols ? (
                resolved.length ? (
                  <>
                    <span className="muted">Code addresses in the dump (stack words, possible callers):</span>
                    {resolved.map(([a, d]) => <div key={a} className="mono">{hex(a)} → {d}</div>)}
                  </>
                ) : (
                  <span className="muted">No other address in the dump is inside a function.</span>
                )
              ) : (
                <span className="muted">{r.addresses.length} more address(es) in the dump: load the ELF to name them.</span>
              )}
            </div>
          )}
          {!symbols && <div className="muted">Load the firmware's .elf (or open it in the Program tab) to see function names.</div>}
          <details>
            <summary className="muted">Dump ({r.lines.length} lines)</summary>
            <pre className="mono">{stripAnsi(r.lines.join('\n'))}</pre>
          </details>
        </div>
      )}
    </div>
  );
}
