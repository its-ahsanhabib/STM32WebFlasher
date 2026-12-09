import { ItmDecoder, ItmPacket } from './itmDecoder';
import { TpiuDeformatter } from './tpiuDeformatter';
import { MARKER_PORT, SwoProfile } from './profile';

/**
 * Browser-side SWO decoding: raw SWO bytes → (optional TPIU deformatter) → ITM decoder →
 * console lines. This replaces DD-SWOV's Node engine for the flasher; the decoders are shared.
 */

export interface SwoLine {
  /** Stimulus port, or -1 for stream events (overflow, sync loss). */
  port: number;
  /** Text of text and event lines; empty for data lines (see `value`). */
  text: string;
  /** Seconds: ITM time when the target sends timestamps, else host time since start. */
  t: number;
  kind: 'text' | 'data' | 'event';
  /** Raw value and write size of data lines; formatted when shown, so the port type can change later. */
  value?: number;
  size?: 1 | 2 | 4;
}

/**
 * How a stimulus port is shown. `text` assembles characters into lines; number types format
 * each write; `hide` drops the port (it is still counted), e.g. for ISR markers on port 31.
 */
export type PortType = 'text' | 'int' | 'uint' | 'hex' | 'float32' | 'hide';
export const PORT_TYPES: PortType[] = ['text', 'int', 'uint', 'hex', 'float32', 'hide'];

/** Port 0 is printf text, port 31 carries DD-SWOV's ISR markers, the rest are numbers. */
export function defaultPortTypes(): PortType[] {
  return Array.from({ length: 32 }, (_, i) => (i === 0 ? 'text' : i === 31 ? 'hide' : 'int'));
}

const f32 = new DataView(new ArrayBuffer(4));

/** Formats one stimulus write for a number port type. */
export function formatValue(type: PortType, value: number, size: 1 | 2 | 4): string {
  const v = value >>> 0;
  const hex = '0x' + v.toString(16).padStart(size * 2, '0');
  switch (type) {
    case 'uint':
      return String(v);
    case 'hex':
      return hex;
    case 'float32': {
      if (size !== 4) return `${hex} (not 32-bit)`;
      f32.setUint32(0, v);
      return String(+f32.getFloat32(0).toPrecision(7));
    }
    default: {
      const signed = size === 4 ? v | 0 : size === 2 ? (v << 16) >> 16 : (v << 24) >> 24;
      return `${signed}  (${hex})`;
    }
  }
}

/** The number a data write stands for under a port type, for plotting; null for text and hidden ports. */
export function numericValue(type: PortType, value: number, size: 1 | 2 | 4): number | null {
  const v = value >>> 0;
  switch (type) {
    case 'uint':
    case 'hex':
      return v;
    case 'int':
      return size === 4 ? v | 0 : size === 2 ? (v << 16) >> 16 : (v << 24) >> 24;
    case 'float32': {
      if (size !== 4) return null;
      f32.setUint32(0, v);
      return f32.getFloat32(0);
    }
    default:
      return null;
  }
}

export interface SwoSessionOptions {
  cpuHz: number;
  /** Type of each port 0..31 (defaults to defaultPortTypes()). */
  portTypes?: PortType[];
  /** ITM_TCR.TSPrescale divider (1, 4, 16 or 64). */
  tsPrescale?: number;
  tpiu?: boolean;
  maxLines?: number;
}

export interface SwoStats {
  bytes: number;
  packets: number;
  overflows: number;
  /** Times the probe's buffer was full, so SWO bytes were dropped before reaching the page. */
  probeOverruns: number;
  syncLosses: number;
  invalid: number;
  timeSource: 'itm' | 'host';
}

const MAX_LINE = 4096;

/** Extra lines allowed past the limit before a trim, so trims are rare (exact for small limits). */
export const trimSlack = (max: number) => (max >= 1000 ? Math.floor(max / 8) : 0);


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
  private probeOverruns = 0;
  private wasInSync = true;
  private readonly types: PortType[];
  /** Writes seen per port, hidden ports included. */
  readonly portCounts = new Array<number>(32).fill(0);
  private listeners = new Set<(l: SwoLine) => void>();
  /** PC-sampling hotspots and interrupt timing. */
  readonly profile: SwoProfile;

  constructor(private readonly opts: SwoSessionOptions) {
    this.maxLines = opts.maxLines ?? 50_000;
    this.types = [...(opts.portTypes ?? defaultPortTypes())];
    this.decoder = new ItmDecoder((p) => this.onPacket(p), { stimulusPages: false });
    this.tpiu = opts.tpiu ? new TpiuDeformatter() : null;
    this.profile = new SwoProfile(opts.cpuHz);
  }

  /** Calls `fn` with every finished line until the returned function is called. */
  onLine(fn: (l: SwoLine) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  feed(chunk: Uint8Array): void {
    const itm = this.tpiu ? this.tpiu.feed(chunk) : chunk;
    if (itm.length) this.decoder.feed(itm);
    this.version++;
  }

  /** The probe dropped bytes before the next chunk (its buffer was full): resynchronise and say so. */
  gap(): void {
    this.probeOverruns++;
    this.decoder.markGap();
    this.profile.resync();
    this.push({ port: -1, text: 'Probe buffer full: SWO data was lost (the page was too busy to read it in time)', t: this.seconds(this.decoder.time), kind: 'event' });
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
      probeOverruns: this.probeOverruns,
      syncLosses: s.syncLosses,
      invalid: s.invalid,
      timeSource: this.decoder.tsSeen ? 'itm' : 'host',
    };
  }

  portType(port: number): PortType {
    return this.types[port] ?? 'int';
  }

  /** Change how a port is shown. Number lines already captured follow; text only applies to new writes. */
  setPortType(port: number, type: PortType): void {
    if (this.types[port] === 'text' && type !== 'text') {
      const p = this.partial.get(port);
      if (p?.text) this.push({ port, text: p.text, t: p.t, kind: 'text' });
      this.partial.delete(port);
    }
    this.types[port] = type;
    this.version++;
  }

  /** The text a line shows (data lines are formatted with the port's current type). */
  display(l: SwoLine): string {
    return l.kind === 'data' ? formatValue(this.portType(l.port), l.value!, l.size!) : l.text;
  }

  clear(): void {
    this.lines.length = 0;
    this.partial.clear();
    this.portCounts.fill(0);
    this.dropped = 0;
    this.version++;
  }

  private seconds(cycles: number): number {
    if (this.decoder.tsSeen) return (cycles * (this.opts.tsPrescale ?? 1)) / this.opts.cpuHz;
    return (performance.now() - this.start) / 1000;
  }

  private push(line: SwoLine): void {
    this.lines.push(line);
    for (const fn of this.listeners) fn(line);
    // Trim in batches: removing one line from the front of a full 50 000-line array on every write
    // (thousands per second) stalls the page long enough for the ST-LINK to drop SWO bytes.
    if (this.lines.length > this.maxLines + trimSlack(this.maxLines)) {
      const n = this.lines.length - this.maxLines;
      this.lines.splice(0, n);
      this.dropped += n;
    }
  }

  private onPacket(p: ItmPacket): void {
    switch (p.type) {
      case 'stim': {
        this.portCounts[p.port]++;
        if (p.port === MARKER_PORT) this.profile.marker(p.value, p.size, this.seconds(p.time), this.decoder.tsSeen);
        const type = this.portType(p.port);
        if (type === 'hide') break;
        const t = this.seconds(p.time);
        if (type === 'text') this.text(p.port, p.size, p.value, t);
        else this.push({ port: p.port, text: '', t, kind: 'data', value: p.value >>> 0, size: p.size });
        break;
      }
      case 'pc':
        this.profile.pc(p.pc, p.sleep);
        break;
      case 'exc':
        this.profile.exception(p.exc, p.fn, this.seconds(p.time));
        break;
      case 'overflow':
        this.overflows++;
        this.profile.resync();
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
