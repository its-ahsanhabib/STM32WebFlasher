// Copied from DD-SWOV (https://github.com/its-ahsanhabib/DD-SWOV, src/ui/lib/ansi.ts @ 84abcf1, MIT).
// See src/core/swo/README.md before changing it.
/** Minimal ANSI SGR parser (colours, bold, dim, italic, underline, 256-colour and truecolour). */

export interface AnsiSpan {
  text: string;
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

const BASE = ['#1e293b', '#f87171', '#4ade80', '#facc15', '#60a5fa', '#e879f9', '#22d3ee', '#e2e8f0'];
const BRIGHT = ['#64748b', '#fca5a5', '#86efac', '#fde047', '#93c5fd', '#f0abfc', '#67e8f9', '#ffffff'];

function color256(n: number): string {
  if (n < 8) return BASE[n];
  if (n < 16) return BRIGHT[n - 8];
  if (n < 232) {
    const i = n - 16;
    const c = [Math.floor(i / 36), Math.floor(i / 6) % 6, i % 6].map((v) => (v ? 55 + v * 40 : 0));
    return `rgb(${c[0]},${c[1]},${c[2]})`;
  }
  const g = 8 + (n - 232) * 10;
  return `rgb(${g},${g},${g})`;
}

// eslint-disable-next-line no-control-regex
const SEQ = /\x1b\[([0-9;?]*)([ -/]*)([@-~])/g;

export function parseAnsi(input: string): AnsiSpan[] {
  if (input.indexOf('\x1b') < 0) return [{ text: input }];
  const spans: AnsiSpan[] = [];
  let style: Omit<AnsiSpan, 'text'> = {};
  let last = 0;
  SEQ.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SEQ.exec(input))) {
    if (m.index > last) spans.push({ text: input.slice(last, m.index), ...style });
    last = SEQ.lastIndex;
    if (m[3] !== 'm') continue; // only SGR affects rendering
    const codes = m[1] === '' ? [0] : m[1].split(';').map((x) => Number(x) || 0);
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) style = {};
      else if (c === 1) style = { ...style, bold: true };
      else if (c === 2) style = { ...style, dim: true };
      else if (c === 3) style = { ...style, italic: true };
      else if (c === 4) style = { ...style, underline: true };
      else if (c === 22) style = { ...style, bold: false, dim: false };
      else if (c === 23) style = { ...style, italic: false };
      else if (c === 24) style = { ...style, underline: false };
      else if (c >= 30 && c <= 37) style = { ...style, fg: BASE[c - 30] };
      else if (c >= 90 && c <= 97) style = { ...style, fg: BRIGHT[c - 90] };
      else if (c >= 40 && c <= 47) style = { ...style, bg: BASE[c - 40] };
      else if (c >= 100 && c <= 107) style = { ...style, bg: BRIGHT[c - 100] };
      else if (c === 39) style = { ...style, fg: undefined };
      else if (c === 49) style = { ...style, bg: undefined };
      else if ((c === 38 || c === 48) && codes[i + 1] === 5) {
        const col = color256(codes[i + 2] ?? 0);
        style = c === 38 ? { ...style, fg: col } : { ...style, bg: col };
        i += 2;
      } else if ((c === 38 || c === 48) && codes[i + 1] === 2) {
        const col = `rgb(${codes[i + 2] ?? 0},${codes[i + 3] ?? 0},${codes[i + 4] ?? 0})`;
        style = c === 38 ? { ...style, fg: col } : { ...style, bg: col };
        i += 4;
      }
    }
  }
  if (last < input.length) spans.push({ text: input.slice(last), ...style });
  return spans;
}

/** Text without escape sequences (local addition: used for filtering and export). */
export function stripAnsi(input: string): string {
  return input.indexOf('\x1b') < 0 ? input : input.replace(SEQ, '');
}
