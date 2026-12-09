import { LogLevel, parseLogLine } from './logline';
import { trimSlack } from '../swo/session';

export interface MonitorLine {
  /** Host time (ms since epoch) when the line started arriving. */
  at: number;
  /** Text as received, ANSI colours included, without the line ending. */
  text: string;
  /** 'rx' from the device, 'tx' sent by the user, 'event' from the monitor itself. */
  kind: 'rx' | 'tx' | 'event';
  level: LogLevel | null;
  tag?: string;
  /** Increasing number per finished line (the pending line has none). */
  seq?: number;
}

/** Bytes as they crossed the wire, for the hex view. */
export interface RawChunk {
  at: number;
  dir: 'rx' | 'tx';
  /** Offset of the first byte in this direction's stream. */
  offset: number;
  bytes: Uint8Array;
}

const RAW_LIMIT = 1 << 20;

/**
 * Serial monitor model: bytes → UTF-8 text → lines, each tagged with a log level.
 * Lines end on LF; CR is dropped, and a lone CR (progress bars) also ends a line.
 */
export class MonitorSession {
  readonly lines: MonitorLine[] = [];
  readonly levelCounts: Record<LogLevel, number> = { E: 0, W: 0, I: 0, D: 0, V: 0 };
  readonly tags = new Map<string, number>();
  bytes = 0;
  dropped = 0;
  version = 0;
  /** Recent raw bytes in both directions (about the last 1 MiB). */
  readonly raw: RawChunk[] = [];
  private rawBytes = 0;
  private txBytes = 0;
  private seq = 0;
  private listeners = new Set<(l: MonitorLine) => void>();
  private decoder = new TextDecoder('utf-8');
  private partial = '';
  private partialAt = 0;
  private lastWasCr = false;

  constructor(private readonly maxLines = 100_000) {}

  /** Calls `fn` with every finished line (received, sent or note) until the returned function is called. */
  onLine(fn: (l: MonitorLine) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  feed(chunk: Uint8Array, now = Date.now()): void {
    this.addRaw('rx', chunk, now, this.bytes);
    this.bytes += chunk.length;
    const text = this.decoder.decode(chunk, { stream: true });
    for (const ch of text) {
      if (ch === '\n') {
        if (!this.lastWasCr || this.partial) this.endLine();
        this.lastWasCr = false;
        continue;
      }
      if (ch === '\r') {
        this.endLine();
        this.lastWasCr = true;
        continue;
      }
      this.lastWasCr = false;
      if (!this.partial) this.partialAt = now;
      this.partial += ch;
      if (this.partial.length >= 8192) this.endLine();
    }
    this.version++;
  }

  /** The unfinished line, if any (shown live at the end). */
  pending(): MonitorLine | null {
    if (!this.partial) return null;
    return { at: this.partialAt, text: this.partial, kind: 'rx', ...parseLogLine(this.partial) };
  }

  /** Records bytes the user sent (shown in the hex view; the text goes through `note(..., 'tx')`). */
  sent(bytes: Uint8Array, now = Date.now()): void {
    this.addRaw('tx', bytes, now, this.txBytes);
    this.txBytes += bytes.length;
    this.version++;
  }

  /** A line from the monitor itself ("connected at 115200 baud") or text the user sent. */
  note(text: string, kind: 'tx' | 'event' = 'event', now = Date.now()): void {
    this.push({ at: now, text, kind, level: null });
    this.version++;
  }

  clear(): void {
    this.lines.length = 0;
    this.raw.length = 0;
    this.rawBytes = 0;
    this.dropped = 0;
    this.tags.clear();
    for (const k of Object.keys(this.levelCounts) as LogLevel[]) this.levelCounts[k] = 0;
    this.version++;
  }

  private endLine(): void {
    const text = this.partial;
    this.partial = '';
    if (!text && this.lastWasCr) return;
    const p = parseLogLine(text);
    if (p.level) this.levelCounts[p.level]++;
    if (p.tag) this.tags.set(p.tag, (this.tags.get(p.tag) ?? 0) + 1);
    this.push({ at: this.partialAt || Date.now(), text, kind: 'rx', level: p.level, tag: p.tag });
  }

  private addRaw(dir: 'rx' | 'tx', chunk: Uint8Array, at: number, offset: number): void {
    if (!chunk.length) return;
    this.raw.push({ at, dir, offset, bytes: chunk.slice() });
    this.rawBytes += chunk.length;
    while (this.rawBytes > RAW_LIMIT && this.raw.length > 1) this.rawBytes -= this.raw.shift()!.bytes.length;
  }

  private push(l: MonitorLine): void {
    l.seq = ++this.seq;
    this.lines.push(l);
    for (const fn of this.listeners) fn(l);
    // Trim in batches: removing one line from the front of a full 50 000-line array on every write
    // (thousands per second) stalls the page long enough for the ST-LINK to drop SWO bytes.
    if (this.lines.length > this.maxLines + trimSlack(this.maxLines)) {
      const n = this.lines.length - this.maxLines;
      this.lines.splice(0, n);
      this.dropped += n;
    }
  }
}
