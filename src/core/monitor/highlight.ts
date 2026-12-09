import { stripAnsi } from '../swo/ansi';

export const HIGHLIGHT_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'] as const;
export type HighlightColor = (typeof HIGHLIGHT_COLORS)[number];

/** A user rule: lines matching `pattern` (regex, case ignored) get `color`. */
export interface HighlightRule {
  pattern: string;
  color: HighlightColor;
}

/** Null when the pattern is not a valid regex. */
export function compilePattern(pattern: string): RegExp | null {
  try {
    return pattern ? new RegExp(pattern, 'i') : null;
  } catch {
    return null;
  }
}

/** Returns a matcher giving the first matching rule's colour for a line (ANSI ignored). Invalid rules are skipped. */
export function compileRules(rules: readonly HighlightRule[]): (text: string) => HighlightColor | null {
  const compiled = rules.map((r) => [compilePattern(r.pattern), r.color] as const).filter((x): x is [RegExp, HighlightColor] => !!x[0]);
  if (!compiled.length) return () => null;
  return (text) => {
    const t = text.includes('\x1b') ? stripAnsi(text) : text;
    for (const [re, c] of compiled) if (re.test(t)) return c;
    return null;
  };
}

/** Keeps only well-formed rules, for data read back from storage. */
export function cleanRules(x: unknown): HighlightRule[] {
  if (!Array.isArray(x)) return [];
  return x
    .filter(
      (r): r is HighlightRule =>
        !!r && typeof r.pattern === 'string' && r.pattern.length > 0 && (HIGHLIGHT_COLORS as readonly string[]).includes(r.color),
    )
    .map((r) => ({ pattern: r.pattern, color: r.color }))
    .slice(0, 30);
}
