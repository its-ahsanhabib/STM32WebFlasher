import { useState } from 'react';
import { Flasher } from './useFlasher';
import { HexDump } from './HexDump';
import { readMemory } from '../core/flasher/operations';
import { addr, hex32, parseNumber } from '../core/util/bytes';
import { MemoryImage, writeIntelHex } from '../core/formats';
import { download } from './download';
import { contiguousEnd, describeFlash } from '../core/targets/geometry';

export function MemoryView({ f }: { f: Flasher }) {
  const [address, setAddress] = useState('0x08000000');
  const [size, setSize] = useState('0x400');
  const [width, setWidth] = useState<8 | 32>(32);
  const [buf, setBuf] = useState<{ address: number; data: Uint8Array } | null>(null);

  const read = async () => {
    let a: number, n: number;
    try {
      a = parseNumber(address);
      n = parseNumber(size);
    } catch (e) {
      f.logger.error((e as Error).message);
      return;
    }
    if (!n || n > 16 * 1024 * 1024) return f.logger.error('Size must be 1 B … 16 MB');
    const data = await f.run('Read', (ctx) => readMemory(ctx, a, n));
    if (data) setBuf({ address: a, data });
  };

  const readAll = () => {
    if (!f.target) return;
    const geo = f.target.flash;
    const end = contiguousEnd(geo);
    setAddress(addr(geo.base));
    setSize('0x' + (end - geo.base).toString(16).toUpperCase());
    if (end - geo.base < geo.size) {
      f.logger.info(`Flash is split into banks (${describeFlash(geo)}); selected bank 1. Read bank 2 by its address.`);
    }
  };

  const save = (kind: 'bin' | 'hex') => {
    if (!buf) return;
    const name = `dump_${hex32(buf.address)}_${buf.data.length}.${kind}`;
    if (kind === 'bin') download(name, buf.data);
    else download(name, writeIntelHex(new MemoryImage([{ address: buf.address, data: buf.data }])), 'text/plain');
  };

  return (
    <div className="view">
      <div className="toolbar">
        <label>
          Address <input className="mono" value={address} onChange={(e) => setAddress(e.target.value)} />
        </label>
        <label>
          Size <input className="mono" value={size} onChange={(e) => setSize(e.target.value)} />
        </label>
        <button onClick={readAll} disabled={!f.target}>Whole flash</button>
        <div className="seg small">
          <button className={width === 8 ? 'on' : ''} onClick={() => setWidth(8)}>8-bit</button>
          <button className={width === 32 ? 'on' : ''} onClick={() => setWidth(32)}>32-bit</button>
        </div>
        <span className="grow" />
        <button className="primary" onClick={read} disabled={!f.target || !!f.busy}>Read</button>
        <button onClick={() => save('bin')} disabled={!buf}>Save .bin</button>
        <button onClick={() => save('hex')} disabled={!buf}>Save .hex</button>
      </div>
      {buf ? <HexDump address={buf.address} data={buf.data} width={width} /> : <Empty f={f} />}
    </div>
  );
}

function Empty({ f }: { f: Flasher }) {
  return (
    <div className="empty">
      {f.target ? 'Choose an address range and press Read.' : 'Connect to a target to read its memory.'}
    </div>
  );
}
