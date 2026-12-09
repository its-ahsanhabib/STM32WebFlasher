import { stripAnsi } from '../swo/ansi';

/** Log levels as ESP-IDF names them: Error, Warning, Info, Debug, Verbose. */
export type LogLevel = 'E' | 'W' | 'I' | 'D' | 'V';
export const LOG_LEVELS: LogLevel[] = ['E', 'W', 'I', 'D', 'V'];
export const LEVEL_NAMES: Record<LogLevel, string> = { E: 'Error', W: 'Warn', I: 'Info', D: 'Debug', V: 'Verbose' };

export interface ParsedLine {
  level: LogLevel | null;
  /** Component tag (ESP-IDF "TAG:", Zephyr module), when the format has one. */
  tag?: string;
  /** Which format matched, for tests and tooltips. */
  format?: 'esp-idf' | 'zephyr' | 'keyword';
}

// ESP-IDF: "I (1234) wifi: connected" or "W (12:34:56.789) TAG: msg" (log timestamps may vary)
const ESP_IDF = /^([EWIDV]) \(([^)]{1,32})\) ([^:\s][^:]{0,40}?): ?/;
// Zephyr: "[00:00:01.234,567] <err> net: msg"
const ZEPHYR = /^\[[\d:.,\s]+\] <(err|wrn|inf|dbg)> ([^:\s][^:]{0,40}?): ?/;
const ZEPHYR_LEVEL: Record<string, LogLevel> = { err: 'E', wrn: 'W', inf: 'I', dbg: 'D' };
// Upper-case level words anywhere: "[ERROR]", "#12 WARN main loop", "INFO:"
const UPPER: [RegExp, LogLevel][] = [
  [/\b(ERROR|ERR|FATAL|CRITICAL|PANIC|HARDFAULT|ASSERT)\b/, 'E'],
  [/\b(WARN|WARNING|WRN)\b/, 'W'],
  [/\b(INFO|INF|NOTICE)\b/, 'I'],
  [/\b(DEBUG|DBG)\b/, 'D'],
  [/\b(VERBOSE|TRACE|VRB)\b/, 'V'],
];
// Any case, but only as a leading marker: "error: ...", "[warn] ...", "<info> ..."
const LEADING = /^\s*[[<(]?(error|err|fatal|warn(?:ing)?|info|debug|dbg|verbose|trace)[\]>):]/i;
const LEADING_LEVEL: Record<string, LogLevel> = {
  error: 'E', err: 'E', fatal: 'E', warn: 'W', warning: 'W', info: 'I', debug: 'D', dbg: 'D', verbose: 'V', trace: 'V',
};

/** Works out the log level (and tag) of one line of text; ANSI colours are ignored. */
export function parseLogLine(raw: string): ParsedLine {
  const text = stripAnsi(raw);
  let m = ESP_IDF.exec(text);
  if (m) return { level: m[1] as LogLevel, tag: m[3].trim(), format: 'esp-idf' };
  m = ZEPHYR.exec(text);
  if (m) return { level: ZEPHYR_LEVEL[m[1]], tag: m[2].trim(), format: 'zephyr' };
  m = LEADING.exec(text);
  if (m) return { level: LEADING_LEVEL[m[1].toLowerCase()], format: 'keyword' };
  for (const [re, level] of UPPER) if (re.test(text)) return { level, format: 'keyword' };
  return { level: null };
}
