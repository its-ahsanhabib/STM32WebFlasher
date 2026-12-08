import { useMemo, useState } from 'react';
import { hex32, hex8 } from '../core/util/bytes';

const ROWS_PER_PAGE = 256;

interface Props {
  address: number;
  data: Uint8Array;
  /** Optional comparison buffer: differing bytes are highlighted. */
  compare?: Uint8Array;
  width?: 8 | 32;
}

export function HexDump({ address, data, compare, width = 8 }: Props) {
  const [page, setPage] = useState(0);
  const rows = Math.ceil(data.length / 16);
  const pages = Math.max(1, Math.ceil(rows / ROWS_PER_PAGE));
  const p = Math.min(page, pages - 1);

  const body = useMemo(() => {
    const out = [];
    const first = p * ROWS_PER_PAGE;
    for (let r = first; r < Math.min(rows, first + ROWS_PER_PAGE); r++) {
      const o = r * 16;
      const bytes = data.subarray(o, o + 16);
      const cells = [];
      if (width === 32) {
        for (let i = 0; i < bytes.length; i += 4) {
          let s = '';
          for (let k = 3; k >= 0; k--) s += i + k < bytes.length ? hex8(bytes[i + k]) : '  ';
          const diff = compare && [0, 1, 2, 3].some((k) => compare[o + i + k] !== bytes[i + k]);
          cells.push(<span key={i} className={'w32' + (diff ? ' diff' : '')}>{s}</span>);
        }
      } else {
        for (let i = 0; i < bytes.length; i++) {
          const diff = compare && compare[o + i] !== bytes[i];
          const ff = bytes[i] === 0xff;
          cells.push(<span key={i} className={'b' + (diff ? ' diff' : ff ? ' ff' : '')}>{hex8(bytes[i])}</span>);
        }
      }
      let ascii = '';
      for (const b of bytes) ascii += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.';
      out.push(
        <div className="hexrow" key={r}>
          <span className="haddr">{hex32(address + o)}</span>
          <span className="hbytes">{cells}</span>
          <span className="hascii">{ascii}</span>
        </div>,
      );
    }
    return out;
  }, [address, data, compare, width, p, rows]);

  return (
    <div className="hexdump">
      <div className="hexrow hexhead">
        <span className="haddr">Address</span>
        <span className="hbytes">
          {width === 32
            ? [0, 4, 8, 12].map((i) => <span key={i} className="w32">{hex8(i).padStart(8, ' ')}</span>)
            : Array.from({ length: 16 }, (_, i) => <span key={i} className="b">{hex8(i)}</span>)}
        </span>
        <span className="hascii">ASCII</span>
      </div>
      <div className="hexbody">{body}</div>
      {pages > 1 && (
        <div className="pager">
          <button onClick={() => setPage(0)} disabled={p === 0}>«</button>
          <button onClick={() => setPage(p - 1)} disabled={p === 0}>‹</button>
          <span>
            {hex32(address + p * ROWS_PER_PAGE * 16)} · page {p + 1} / {pages}
          </span>
          <button onClick={() => setPage(p + 1)} disabled={p >= pages - 1}>›</button>
          <button onClick={() => setPage(pages - 1)} disabled={p >= pages - 1}>»</button>
        </div>
      )}
    </div>
  );
}
