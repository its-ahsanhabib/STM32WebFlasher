import { stripAnsi } from '../swo/ansi';
import { MonitorLine } from './session';

/** Wall-clock time with milliseconds, e.g. 14:03:27.091. */
export function clockTime(ms: number): string {
  const d = new Date(ms);
  return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

/** Elapsed time between lines: "+0.004", "+12.500" (seconds), or "+1:02.300" past a minute. */
export function deltaTime(ms: number): string {
  if (!(ms >= 0)) return '+?';
  if (ms < 60_000) return `+${(ms / 1000).toFixed(3)}`;
  const m = Math.floor(ms / 60_000);
  return `+${m}:${((ms % 60_000) / 1000).toFixed(3).padStart(6, '0')}`;
}

/** One line as written to a .txt export or log file: time, a "> " for sent text, and the text without ANSI. */
export function formatLogLine(l: MonitorLine): string {
  return `${clockTime(l.at)}  ${l.kind === 'tx' ? '> ' : ''}${stripAnsi(l.text)}`;
}

/** The part of FileSystemWritableFileStream the recorder uses. */
export interface WritableLike {
  write(data: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * Appends monitor lines to a file as they arrive. Lines are batched and written every `flushMs`
 * so a fast log does not turn into thousands of tiny writes.
 */
export class LineRecorder {
  private buf: string[] = [];
  private timer: ReturnType<typeof setInterval>;
  private writing: Promise<void> = Promise.resolve();
  private failed: unknown = null;
  lines = 0;
  bytes = 0;

  constructor(
    private readonly out: WritableLike,
    private readonly onError: (e: unknown) => void = () => undefined,
    flushMs = 500,
  ) {
    this.timer = setInterval(() => void this.flush(), flushMs);
  }

  add(l: MonitorLine): void {
    if (this.failed) return;
    const s = formatLogLine(l) + '\n';
    this.buf.push(s);
    this.lines++;
    this.bytes += s.length;
  }

  flush(): Promise<void> {
    if (!this.buf.length || this.failed) return this.writing;
    const data = this.buf.join('');
    this.buf = [];
    this.writing = this.writing.then(() =>
      this.out.write(data).catch((e) => {
        this.failed = e;
        clearInterval(this.timer);
        this.onError(e);
      }),
    );
    return this.writing;
  }

  /** Writes what is left and closes the file. */
  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.flush();
    await this.out.close().catch((e) => {
      if (!this.failed) this.onError(e);
    });
  }
}
