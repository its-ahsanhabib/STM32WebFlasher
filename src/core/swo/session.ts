import { ItmDecoder, ItmPacket } from './itmDecoder';
import { TpiuDeformatter } from './tpiuDeformatter';

/**
 * Browser-side SWO decoding: raw SWO bytes → (optional TPIU deformatter) → ITM decoder →
 * console lines. This replaces DD-SWOV's Node engine for the flasher; the decoders are shared.
 */

export interface SwoLine {
  /** Stimulus port, or -1 for stream events (overflow, sync loss). */
  port: number;
  text: string;
  /** Seconds: ITM time when the target sends timestamps, else host time since start. */
  t: number;
  kind: 'text' | 'data' | 'event';
}

export interface SwoSessionOptions {
  cpuHz: number;
  /** Bit n set = port n carries text (printf); other ports are shown as numbers. */
  textPorts: number;
  /** ITM_TCR.TSPrescale divider (1, 4, 16 or 64). */
  tsPrescale?: number;
  tpiu?: boolean;
  maxLines?: number;
}

export interface SwoStats {
  bytes: number;
  packets: number;
  overflows: number;
  syncLosses: number;
  invalid: number;
  timeSource: 'itm' | 'host';
}

const MAX_LINE = 4096;

export class SwoSession {
  readonly lines: SwoLine[] = [];
  /** Lines dropped from the front when the buffer is full. */
  dropped = 0;
  /** Increments on every change, so a UI can poll cheaply. */
  version = 0;
  private readonly decoder: ItmDecoder;
  private readonly tpiu: TpiuDeformatter | null;
  private readonly partial = new Map<number, { text: string; t: number }>();
  private readonly start = performance.now();
  private readonly maxLines: number;
  private overflows = 0;
  private wasInSync = true;

  constructor(private readonly opts: SwoSessionOptions) {
    this.maxLines = opts.maxLines ?? 50_000;
    this.decoder = new ItmDecoder((p) => this.onPacket(p));
    this.tpiu = opts.tpiu ? new TpiuDeformatter() : null;
  }

  feed(chunk: Uint8Array): void {
    const itm = this.tpiu ? this.tpiu.feed(chunk) : chunk;
    if (itm.length) this.decoder.feed(itm);
    this.version++;
  }

  /** Release packets waiting for a timestamp (call when the stream goes quiet). */
  flush(): void {
    if (this.decoder.pendingCount) {
      this.decoder.flush();
      this.version++;
    }
  }

  /** Unfinished text lines, per port. */
  partials(): SwoLine[] {
    return [...this.partial].filter(([, p]) => p.text).map(([port, p]) => ({ port, text: p.text, t: p.t, kind: 'text' as const }));
  }

  get stats(): SwoStats {
    const s = this.decoder.stats;
    return {
      bytes: s.bytes,
      packets: s.packets,
      overflows: this.overflows,
      syncLosses: s.syncLosses,
      invalid: s.invalid,
      timeSource: this.decoder.tsSeen ? 'itm' : 'host',
    };
  }

  clear(): void {
    this.lines.length = 0;
    this.partial.clear();
    this.dropped = 0;
    this.version++;
  }

  private seconds(cycles: number): number {
    if (this.decoder.tsSeen) return (cycles * (this.opts.tsPrescale ?? 1)) / this.opts.cpuHz;
    return (performance.now() - this.start) / 1000;
  }

  private push(line: SwoLine): void {
    this.lines.push(line);
    if (this.lines.length > this.maxLines) {
      const n = this.lines.length - this.maxLines;
      this.lines.splice(0, n);
      this.dropped += n;
    }
  }

  private onPacket(p: ItmPacket): void {
    switch (p.type) {
      case 'stim': {
        const t = this.seconds(p.time);
        if (this.opts.textPorts & (1 << p.port)) this.text(p.port, p.size, p.value, t);
        else {
          const v = p.value >>> 0;
          const signed = p.size === 4 ? v | 0 : p.size === 2 ? (v << 16) >> 16 : (v << 24) >> 24;
          this.push({ port: p.port, text: `${signed}  (0x${v.toString(16).padStart(p.size * 2, '0')})`, t, kind: 'data' });
        }
        break;
      }
      case 'overflow':
        this.overflows++;
        this.push({ port: -1, text: 'ITM overflow: the target dropped trace data', t: this.seconds(this.decoder.time), kind: 'event' });
        break;
      case 'invalid':
        if (this.wasInSync) {
          this.push({ port: -1, text: 'Lost sync (check the CPU clock and baud rate)', t: this.seconds(this.decoder.time), kind: 'event' });
        }
        this.wasInSync = false;
        return;
      default:
        break;
    }
    this.wasInSync = this.decoder.inSync;
  }

  /** Text ports carry 1, 2 or 4 characters per packet (little-endian). */
  private text(port: number, size: number, value: number, t: number): void {
    let cur = this.partial.get(port);
    if (!cur) {
      cur = { text: '', t };
      this.partial.set(port, cur);
    }
    for (let i = 0; i < size; i++) {
      const c = (value >>> (8 * i)) & 0xff;
      if (c === 0x0a || cur.text.length >= MAX_LINE) {
        this.push({ port, text: cur.text, t: cur.t, kind: 'text' });
        cur.text = '';
        cur.t = t;
        if (c === 0x0a) continue;
      }
      if (c === 0x0d) continue;
      if (!cur.text) cur.t = t;
      cur.text += String.fromCharCode(c);
    }
  }
}
