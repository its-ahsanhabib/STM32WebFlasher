import { useState } from 'react';
import { Flasher } from './useFlasher';
import { HexDump } from './HexDump';
import { EraseMode, program } from '../core/flasher/operations';
import { FileKind, MemoryImage, parseFirmware } from '../core/formats';
import { addr, formatSize, parseNumber } from '../core/util/bytes';
import { inFlash, planErase } from '../core/targets/geometry';

interface Loaded {
  name: string;
  bytes: Uint8Array;
  kind: FileKind;
  image: MemoryImage;
}

export function ProgramView({ f }: { f: Flasher }) {
  const [file, setFile] = useState<Loaded | null>(null);
  const [binAddr, setBinAddr] = useState('0x08000000');
  const [erase, setErase] = useState<EraseMode>('sectors');
  const [verify, setVerify] = useState(true);
  const [runAfter, setRunAfter] = useState(false);
  const [drag, setDrag] = useState(false);

  const load = async (fl: File, base = binAddr) => {
    try {
      const bytes = new Uint8Array(await fl.arrayBuffer());
      const { kind, image } = parseFirmware(fl.name, bytes, parseNumber(base));
      setFile({ name: fl.name, bytes, kind, image });
      f.logger.info(`Loaded ${fl.name}: ${kind.toUpperCase()}, ${formatSize(image.byteCount)}, ${image.segments.length} segment(s)`);
      if (kind === 'elf') f.loadElf(fl.name, bytes); // symbols for the Serial tab's fault decoder
    } catch (e) {
      f.logger.error(`Cannot load ${fl.name}: ${(e as Error).message}`);
    }
  };

  const changeBinAddr = (v: string) => {
    setBinAddr(v);
    if (file?.kind === 'bin') {
      try {
        setFile({ ...file, image: new MemoryImage([{ address: parseNumber(v), data: file.bytes }]) });
      } catch {
        /* incomplete input */
      }
    }
  };

  const start = () => {
    if (!file) return;
    if (erase === 'mass' && !confirm('Full chip erase will wipe the entire flash. Continue?')) return;
    f.run('Programming', (ctx) => program(ctx, file.image, { erase, verify, run: runAfter }));
  };

  const plan = f.target && file ? safePlan(f.target.flash, file.image) : null;

  return (
    <div className="view">
      <div
        className={'drop' + (drag ? ' over' : '')}
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          const fl = e.dataTransfer.files[0];
          if (fl) load(fl);
        }}
      >
        <label className="filebtn">
          <input type="file" accept=".hex,.ihex,.bin,.elf,.axf,.out,.srec,.s19,.s28,.s37,.mot" onChange={(e) => e.target.files?.[0] && load(e.target.files[0])} />
          Browse…
        </label>
        <span>{file ? <b>{file.name}</b> : 'Drop a .hex / .bin / .elf / .srec file here'}</span>
      </div>

      <div className="cols">
        <section className="card">
          <h3>Options</h3>
          <div className="form">
            {file?.kind === 'bin' && (
              <label>
                Start address (.bin)
                <input className="mono" value={binAddr} onChange={(e) => changeBinAddr(e.target.value)} />
              </label>
            )}
            <label>
              Erase before programming
              <select value={erase} onChange={(e) => setErase(e.target.value as EraseMode)}>
                <option value="sectors">Only sectors used by the file</option>
                <option value="mass">Full chip erase</option>
                <option value="none">Skip erase</option>
              </select>
            </label>
            <label className="check">
              <input type="checkbox" checked={verify} onChange={(e) => setVerify(e.target.checked)} /> Verify after programming
            </label>
            <label className="check">
              <input type="checkbox" checked={runAfter} onChange={(e) => setRunAfter(e.target.checked)} /> Run after programming
            </label>
          </div>
          <button className="primary big" onClick={start} disabled={!file || !f.target || !!f.busy}>
            Start Programming
          </button>
          {!f.target && <p className="hint">Connect to a target first.</p>}
        </section>

        <section className="card">
          <h3>File</h3>
          {file ? (
            <>
              <dl className="info">
                <dt>Format</dt>
                <dd>{file.kind.toUpperCase()}</dd>
                <dt>Size</dt>
                <dd>{formatSize(file.image.byteCount)}</dd>
                <dt>Range</dt>
                <dd className="mono">
                  {addr(file.image.start)} – {addr(file.image.end - 1)}
                </dd>
                {file.image.entry !== undefined && (
                  <>
                    <dt>Entry</dt>
                    <dd className="mono">{addr(file.image.entry)}</dd>
                  </>
                )}
                {plan && (
                  <>
                    <dt>Erase plan</dt>
                    <dd>{plan}</dd>
                  </>
                )}
              </dl>
              <table className="segs">
                <thead>
                  <tr><th>Segment</th><th>Start</th><th>End</th><th>Size</th></tr>
                </thead>
                <tbody>
                  {file.image.segments.map((s, i) => (
                    <tr key={i}>
                      <td>{i}</td>
                      <td className="mono">{addr(s.address)}</td>
                      <td className="mono">{addr(s.address + s.data.length - 1)}</td>
                      <td>{formatSize(s.data.length)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : (
            <p className="muted">No file loaded</p>
          )}
        </section>
      </div>

      {file && (
        <>
          <h4 className="sub">File contents</h4>
          <HexDump address={file.image.start} data={file.image.toFlat().data} />
        </>
      )}
    </div>
  );
}

function safePlan(geo: Parameters<typeof planErase>[0], image: MemoryImage): string {
  try {
    const s = planErase(geo, image);
    const outside = image.segments.some((x) => !inFlash(geo, x.address, x.data.length));
    if (outside) return '⚠ file extends outside flash';
    return `${s.length} sector(s), ${formatSize(s.reduce((n, x) => n + x.size, 0))}`;
  } catch {
    return '—';
  }
}
