import { useEffect, useMemo, useState } from 'react';
import { Flasher } from './useFlasher';
import {
  getField, ObField, ObGroup, ObValues, planObWrite, rdpLevel, setField,
} from '../core/targets/option-bytes';

const GROUPS: ObGroup[] = ['Protection', 'Reset and watchdog', 'Boot', 'Power', 'Memory', 'User data'];
const hexStr = (x: number, width: number) => '0x' + x.toString(16).toUpperCase().padStart(Math.ceil(width / 4), '0');

export function OptionBytesView({ f }: { f: Flasher }) {
  const ob = f.target ? f.programmer.current?.optionBytes ?? null : null;
  const [before, setBefore] = useState<ObValues | null>(null);
  const [edit, setEdit] = useState<ObValues | null>(null);

  // Values belong to one connection.
  useEffect(() => {
    setBefore(null);
    setEdit(null);
  }, [f.target]);

  const plan = useMemo(() => (ob && before && edit ? planObWrite(ob.spec, before, edit) : null), [ob, before, edit]);

  if (!f.target) return <div className="view"><div className="empty">Connect to a target to read its option bytes.</div></div>;
  if (!ob) {
    return (
      <div className="view">
        <div className="empty">
          Option bytes for {f.target.name} are not supported over this interface yet.
          <br />
          ST-LINK: F0, F1, F2, F3, F4, F7, G0, G4, L4 · UART bootloader: F0, F1, F3.
        </div>
      </div>
    );
  }

  const read = () =>
    f.run('Read option bytes', async (ctx) => {
      const v = await ob.read();
      setBefore(v);
      setEdit(v);
      ctx.log.success(`Option bytes read (RDP level ${rdpLevel(ob.spec, v)})`);
    });

  const apply = () => {
    if (!plan || !edit || plan.errors.length) return;
    const lines = plan.changes.map((c) => `• ${c.field.key}: ${show(c.field, c.from)} → ${show(c.field, c.to)}`);
    const msg = ['Write these option-byte changes?', '', ...lines, ...(plan.warnings.length ? ['', ...plan.warnings.map((w) => '⚠ ' + w)] : [])];
    if (!confirm(msg.join('\n'))) return;
    const target = edit;
    void f.run('Write option bytes', async (ctx) => {
      ctx.log.info(`Writing option bytes: ${plan.changes.map((c) => c.field.key).join(', ')}`);
      const r = await ob.write(target);
      if (r === 'disconnected') {
        ctx.log.success('Option bytes written. The target reset and the connection closed — reconnect to continue.');
        return 'disconnect' as const;
      }
      if (r === 'pending') ctx.log.success('Option bytes written. They take effect after the next reset or power cycle.');
      else ctx.log.success('Option bytes written; target reset and reconnected.');
      try {
        const v = await ob.read();
        setBefore(v);
        setEdit(v);
      } catch (e) {
        ctx.log.warn(`Could not read the option bytes back: ${(e as Error).message}`);
        setBefore(null);
        setEdit(null);
      }
      return 'ok' as const;
    }).then((r) => {
      if (r === 'disconnect') void f.disconnect();
    });
  };

  const fields = [ob.spec.rdp, ...ob.spec.fields];
  return (
    <div className="view">
      <div className="toolbar">
        <button className="primary" onClick={read} disabled={!!f.busy}>{before ? 'Re-read' : 'Read option bytes'}</button>
        <button className="danger" onClick={apply} disabled={!!f.busy || !plan || !!plan.errors.length}>
          Apply{plan && !plan.errors.length ? ` (${plan.changes.length})` : ''}
        </button>
        <button onClick={() => setEdit(before)} disabled={!!f.busy || !plan?.changes.length}>Revert</button>
        <span className="grow" />
        <span className="muted">{ob.spec.title} option bytes</span>
      </div>

      {!edit || !before ? (
        <div className="empty">Read the option bytes to view and edit them. Nothing is written until you press Apply.</div>
      ) : (
        <>
          {plan && (plan.warnings.length > 0 || plan.errors.some((e) => e !== 'Nothing to change')) && (
            <section className="card dangerzone">
              {plan.errors.filter((e) => e !== 'Nothing to change').map((e) => <p key={e} className="err">✕ {e}</p>)}
              {plan.warnings.map((w) => <p key={w}>⚠ {w}</p>)}
            </section>
          )}
          {GROUPS.map((g) => {
            const list = fields.filter((x) => x.group === g);
            if (!list.length) return null;
            return (
              <section key={g} className="card">
                <h3>{g}</h3>
                <table className="obtable">
                  <tbody>
                    {list.map((x) => (
                      <FieldRow
                        key={x.key}
                        field={x}
                        value={getField(edit, x)}
                        changed={getField(edit, x) !== getField(before, x)}
                        disabled={!!f.busy}
                        onChange={(n) => setEdit(setField(edit, x, n))}
                      />
                    ))}
                  </tbody>
                </table>
              </section>
            );
          })}
          <p className="muted mono">
            {ob.spec.regs.map((r) => `${r}=${hexStr(before[r] ?? 0, r.length > 5 ? 32 : 8)}`).join('  ')}
            {' · '}Bits not listed above are kept as read.
          </p>
        </>
      )}
    </div>
  );
}

function show(f: ObField, v: number): string {
  if (f.kind === 'bool') return String(v);
  if (f.kind === 'enum') return f.options!.find((o) => o.value === v)?.label.split(' — ')[0] ?? hexStr(v, f.width);
  return hexStr(v, f.width);
}

function FieldRow(props: { field: ObField; value: number; changed: boolean; disabled: boolean; onChange: (v: number) => void }) {
  const { field: x, value, changed, disabled, onChange } = props;
  const [text, setText] = useState(hexStr(value, x.width));
  useEffect(() => setText(hexStr(value, x.width)), [value, x.width]);

  let control;
  let meaning = x.help ?? '';
  if (x.kind === 'bool') {
    control = <input type="checkbox" checked={!!value} disabled={disabled} onChange={(e) => onChange(e.target.checked ? 1 : 0)} />;
    meaning = (value ? x.set : x.clear) ?? '';
    if (x.help) meaning += ` — ${x.help}`;
  } else if (x.kind === 'enum') {
    const known = x.options!.some((o) => o.value === value);
    control = (
      <select value={value} disabled={disabled} onChange={(e) => onChange(Number(e.target.value))}>
        {!known && <option value={value}>{hexStr(value, x.width)} (non-standard)</option>}
        {x.options!.map((o) => (
          <option key={o.value} value={o.value} disabled={x.key === 'RDP' && /Level 2/.test(o.label)}>
            {o.label}
          </option>
        ))}
      </select>
    );
  } else {
    const commit = () => {
      const n = Number(text.trim().startsWith('0x') ? text.trim() : '0x' + text.trim());
      if (Number.isInteger(n) && n >= 0 && n < 2 ** x.width) onChange(n);
      else setText(hexStr(value, x.width));
    };
    control = (
      <input
        className="mono hexin"
        value={text}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && commit()}
      />
    );
  }
  return (
    <tr className={changed ? 'changed' : ''}>
      <td className="mono key">{x.key === 'RDP' ? 'RDP' : x.label}</td>
      <td className="ctl">{control}</td>
      <td className="muted">{x.key === 'RDP' ? 'Level 2 is never offered: it is permanent.' : meaning}</td>
    </tr>
  );
}
