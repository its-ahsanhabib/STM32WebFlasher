import { stripAnsi } from '../swo/ansi';

/** A number found in a log line, ready to plot. */
export interface Sample {
  name: string;
  value: number;
}

// Log prefixes that carry no values: ESP-IDF "I (1234) tag: ", Zephyr "[..] <inf> mod: ", "[ 12.345] ".
const PREFIXES = [/^[EWIDV] \([^)]*\) [^:\s][^:]{0,40}?: ?/, /^\[[^\]]*\] <\w{3}> [\w.-]+: ?/, /^\[[\d\s.:,]+\]\s*/];
const NUM = String.raw`[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?`;
// key=value or key: value; the value must not run on into more digits, a hex "x" or a clock ":12".
const PAIR = new RegExp(String.raw`(?<![\w.\[\]])([A-Za-z_][\w.\[\]]{0,31})\s*[=:]\s*(${NUM})(?![\d.]|[xX][0-9a-fA-F]|:\d)`, 'g');
const COLUMNS = new RegExp(String.raw`^\s*${NUM}(?:\s*[,;\t ]\s*${NUM})*\s*$`);
const COLUMN = new RegExp(NUM, 'g');

/**
 * Numbers in a log line: `key=value` / `key: value` pairs (named `tag.key` when the line has a tag,
 * e.g. ESP-IDF `I (5) adc: ch0=2197 mV` → `adc.ch0`), or a line of bare numbers like the Arduino
 * serial plotter takes (`12, 4.5, -3` → `col1`, `col2`, `col3`).
 */
export function extractValues(text: string, tag?: string): Sample[] {
  let t = text.includes('\x1b') ? stripAnsi(text) : text;
  for (const p of PREFIXES) t = t.replace(p, '');
  if (!t.trim()) return [];
  if (COLUMNS.test(t)) return (t.match(COLUMN) ?? []).slice(0, 16).map((v, i) => ({ name: `col${i + 1}`, value: Number(v) }));
  const out: Sample[] = [];
  for (const m of t.matchAll(PAIR)) {
    const value = Number(m[2]);
    if (Number.isFinite(value)) out.push({ name: tag ? `${tag}.${m[1]}` : m[1], value });
    if (out.length >= 16) break;
  }
  return out;
}
