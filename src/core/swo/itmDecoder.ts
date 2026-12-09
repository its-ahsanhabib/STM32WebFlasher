// Copied from DD-SWOV (https://github.com/its-ahsanhabib/DD-SWOV, src/core/itmDecoder.ts @ 84abcf1, MIT).
// See src/core/swo/README.md before changing it.
/**
 * ARM CoreSight ITM / DWT streaming packet decoder (ARMv7-M / ARMv8-M, Appendix D "Debug ITM and DWT
 * Packet Protocol").
 *
 * - Byte-by-byte state machine: input may be split at any byte boundary across feed() calls.
 * - Zero DOM / zero Node dependencies: runs in Node, a worker thread or a browser.
 * - Packet objects carry `o` (absolute byte offset of the packet's first byte in the decoder's input
 *   stream) and `n` (packet length in bytes) so a hex inspector can annotate raw bytes.
 *
 * Timestamps: an ITM local-timestamp packet is emitted *after* the packet(s) it relates to and carries
 * the cycle delta since the previous timestamp packet. With `deferTimestamps` (default) the decoder
 * holds decoded packets until the following timestamp packet arrives and stamps them with the
 * reconstructed cycle count, giving exact per-packet times. Call `flush()` to release held packets
 * early (for example when the target stops emitting timestamps).
 */

interface PacketBase {
  /** Absolute byte offset of the first byte of this packet in the decoder's input stream. */
  o: number;
  /** Packet length in bytes (header + payload). */
  n: number;
}

export type ExceptionFunction = 0 | 1 | 2 | 3;
export const EXC_FN_ENTER = 1;
export const EXC_FN_EXIT = 2;
export const EXC_FN_RETURN = 3;

export type SyncPacket = PacketBase & { type: 'sync' };
export type OverflowPacket = PacketBase & { type: 'overflow' };
/** Local timestamp. `delta` is in target cycles (or prescaled cycles), `time` is the running total. */
export type LtsPacket = PacketBase & { type: 'lts'; delta: number; tc: number; time: number };
export type Gts1Packet = PacketBase & { type: 'gts1'; value: number; wrap: boolean; clkch: boolean; time: number };
export type Gts2Packet = PacketBase & { type: 'gts2'; value: number; time: number };
export type ExtensionPacket = PacketBase & { type: 'ext'; page: number; sh: number };
export type StimulusPacket = PacketBase & { type: 'stim'; port: number; size: 1 | 2 | 4; value: number; time: number };
export type EventCounterPacket = PacketBase & { type: 'event'; flags: number; time: number };
export type ExceptionPacket = PacketBase & { type: 'exc'; exc: number; fn: ExceptionFunction; time: number };
export type PcSamplePacket = PacketBase & { type: 'pc'; pc: number; sleep: boolean; time: number };
export type DataPcPacket = PacketBase & { type: 'dataPc'; comp: number; pc: number; time: number };
export type DataAddrPacket = PacketBase & { type: 'dataAddr'; comp: number; addr: number; time: number };
export type DataValuePacket = PacketBase & {
  type: 'dataVal';
  comp: number;
  write: boolean;
  size: 1 | 2 | 4;
  value: number;
  time: number;
};
/** Hardware source packet with a discriminator/size combination we do not interpret. */
export type HardwarePacket = PacketBase & { type: 'hw'; disc: number; size: 1 | 2 | 4; value: number; time: number };
export type InvalidPacket = PacketBase & { type: 'invalid'; byte: number };

export type ItmPacket =
  | SyncPacket
  | OverflowPacket
  | LtsPacket
  | Gts1Packet
  | Gts2Packet
  | ExtensionPacket
  | StimulusPacket
  | EventCounterPacket
  | ExceptionPacket
  | PcSamplePacket
  | DataPcPacket
  | DataAddrPacket
  | DataValuePacket
  | HardwarePacket
  | InvalidPacket;

/** Event counter packet flag bits (DWT Discriminator 0). */
export const EVENT_FLAGS = ['CPI', 'EXC', 'SLEEP', 'LSU', 'FOLD', 'CYC'] as const;

export interface ItmDecoderOptions {
  /**
   * When true, after an invalid header the decoder discards everything until a synchronization packet.
   * When false (default) it keeps parsing header-by-header and declares sync recovered after 8
   * consecutive well-formed packets or a sync packet. Lenient mode suits SWO links where the target
   * never emits periodic sync packets (DWT_CTRL.SYNCTAP = 0).
   */
  strictSync?: boolean;
  /**
   * Apply stimulus page extension packets (port = page * 32 + id). Default true. Cortex-M3/M4/M7
   * have only ports 0..31 and never send page changes, so turning this off stops dropped bytes that
   * look like a page packet from inventing ports such as 16446. (Local change, see README.md.)
   */
  stimulusPages?: boolean;
  /** Stamp packets with the timestamp packet that follows them (default true). */
  deferTimestamps?: boolean;
  /** Maximum packets held while waiting for a timestamp before they are flushed anyway. */
  maxPending?: number;
  /**
   * Timestamp ticks to add per local timestamp packet. Measured on a Cortex-M7 (STM32F722) against
   * DWT_CYCCNT: every LTS delta is exactly one cycle short of the real interval, so summing raw
   * deltas makes ITM time run slow by one cycle per packet. Default 0 (raw sum).
   */
  ltsBias?: number;
}

export interface ItmDecoderStats {
  bytes: number;
  packets: number;
  syncs: number;
  overflows: number;
  syncLosses: number;
  invalid: number;
  timestamps: number;
}

const ST_HEADER = 0;
const ST_FIXED = 1;
const ST_CONT = 2;
const ST_SYNC = 3;
const ST_HUNT = 4;

const K_STIM = 0;
const K_HW = 1;
const K_LTS1 = 2;
const K_GTS1 = 3;
const K_GTS2 = 4;
const K_EXT = 5;

const POW8 = [1, 0x100, 0x10000, 0x1000000];
const POW7 = [1, 2 ** 7, 2 ** 14, 2 ** 21, 2 ** 28, 2 ** 35, 2 ** 42];
const TWO_26 = 2 ** 26;
const RECOVER_RUN = 8;

export class ItmDecoder {
  readonly stats: ItmDecoderStats = {
    bytes: 0,
    packets: 0,
    syncs: 0,
    overflows: 0,
    syncLosses: 0,
    invalid: 0,
    timestamps: 0,
  };
  /** Reconstructed local time: sum of all local-timestamp deltas (cycles). */
  time = 0;
  /** Reconstructed global timestamp (cycles), combining GTS1 low bits and GTS2 high bits. */
  globalTime = 0;
  /** True once any local timestamp packet has been decoded. */
  tsSeen = false;

  private st = ST_HEADER;
  private hdr = 0;
  private kind = 0;
  private need = 0;
  private got = 0;
  private acc = 0;
  private maxCont = 0;
  private zeros = 0;
  private start = 0;
  private offset = 0;
  private lost = false;
  private goodRun = 0;
  private gtsLow = 0;
  private gtsHigh = 0;
  private page = 0;
  private pending: ItmPacket[] = [];
  private readonly strict: boolean;
  private readonly pages: boolean;
  private readonly defer: boolean;
  private readonly maxPending: number;
  private readonly ltsBias: number;

  constructor(
    private readonly sink: (p: ItmPacket) => void,
    opts: ItmDecoderOptions = {},
  ) {
    this.strict = opts.strictSync ?? false;
    this.pages = opts.stimulusPages ?? true;
    this.defer = opts.deferTimestamps ?? true;
    this.maxPending = opts.maxPending ?? 8192;
    this.ltsBias = opts.ltsBias ?? 0;
  }

  /** Absolute offset of the next byte that will be fed. */
  get position(): number {
    return this.offset;
  }

  /** False while recovering from an invalid header (or hunting for a sync packet in strict mode). */
  get inSync(): boolean {
    return !this.lost && this.st !== ST_HUNT;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  /**
   * Bytes are known to be missing before the next `feed` (e.g. the probe's buffer overflowed): drop
   * any half-read packet and treat the stream as out of sync until it parses cleanly again.
   * (Local change, see README.md.)
   */
  markGap(): void {
    this.st = ST_HEADER;
    this.zeros = 0;
    this.page = 0;
    if (!this.lost) {
      this.lost = true;
      this.stats.syncLosses++;
    }
    this.goodRun = 0;
  }

  /** Reset parser state (keeps stats unless `clearStats`). */
  reset(clearStats = false): void {
    this.flush();
    this.st = ST_HEADER;
    this.zeros = 0;
    this.lost = false;
    this.goodRun = 0;
    this.page = 0;
    this.time = 0;
    this.globalTime = 0;
    this.gtsLow = 0;
    this.gtsHigh = 0;
    this.tsSeen = false;
    if (clearStats) {
      for (const k of Object.keys(this.stats) as (keyof ItmDecoderStats)[]) this.stats[k] = 0;
    }
  }

  feed(data: Uint8Array): void {
    for (let i = 0; i < data.length; i++) {
      this.byte(data[i]);
      this.offset++;
    }
    this.stats.bytes += data.length;
    // Without timestamps there is nothing to wait for: release packets at the end of each chunk.
    if (this.pending.length > 0 && !this.tsSeen) this.flush();
  }

  /** Release any packets held while waiting for a timestamp. */
  flush(): void {
    if (this.pending.length === 0) return;
    const p = this.pending;
    this.pending = [];
    for (let i = 0; i < p.length; i++) this.sink(p[i]);
  }

  // ---------------------------------------------------------------------------------------------

  private byte(b: number): void {
    switch (this.st) {
      case ST_HEADER:
        this.header(b);
        return;
      case ST_FIXED:
        this.acc += b * POW8[this.got];
        if (++this.got === this.need) this.finishFixed();
        return;
      case ST_CONT: {
        this.acc += (b & 0x7f) * POW7[this.got];
        this.got++;
        const more = (b & 0x80) !== 0;
        if (!more || this.got >= this.maxCont) this.finishCont(b, more);
        return;
      }
      case ST_SYNC:
        if (b === 0x00) {
          this.zeros++;
          return;
        }
        if (b === 0x80 && this.zeros >= 5) {
          this.st = ST_HEADER;
          this.emitSync(this.start);
          return;
        }
        // Not a synchronization packet: the zero bytes were garbage. Re-process b in the new state.
        this.st = ST_HEADER;
        this.invalid(0x00, this.start, this.zeros);
        this.byte(b);
        return;
      case ST_HUNT:
        if (b === 0x00) {
          this.zeros++;
          return;
        }
        if (b === 0x80 && this.zeros >= 5) {
          this.st = ST_HEADER;
          this.emitSync(this.offset - this.zeros);
        }
        this.zeros = 0;
        return;
    }
  }

  private header(b: number): void {
    this.start = this.offset;
    this.hdr = b;

    if (b === 0x00) {
      this.st = ST_SYNC;
      this.zeros = 1;
      return;
    }
    if (b === 0x70) {
      this.stats.overflows++;
      this.ok();
      this.emit({ type: 'overflow', o: this.start, n: 1 });
      return;
    }
    const ss = b & 0x03;
    if (ss !== 0) {
      // Source packet: software (stimulus port) when bit 2 == 0, hardware (DWT) when bit 2 == 1.
      this.kind = b & 0x04 ? K_HW : K_STIM;
      this.need = ss === 3 ? 4 : ss;
      this.got = 0;
      this.acc = 0;
      this.st = ST_FIXED;
      return;
    }
    if ((b & 0x0f) === 0x00) {
      if ((b & 0x80) === 0) {
        // Local timestamp format 2: single byte, TS[2:0] in bits [6:4] (1..6; 0 = sync, 7 = overflow).
        this.applyLocalTs((b >> 4) & 0x07, 0, this.start, 1);
        return;
      }
      if ((b & 0xc0) === 0xc0) {
        // Local timestamp format 1: TC in bits [5:4], 1-4 continuation payload bytes.
        this.beginCont(K_LTS1, 4);
        return;
      }
      this.invalid(b, this.start, 1);
      return;
    }
    if ((b & 0x0b) === 0x08) {
      // Extension packet: C | EX[2:0] | 1 | SH | 0 0
      if (b & 0x80) {
        this.beginCont(K_EXT, 4);
      } else {
        this.finishExt(0);
      }
      return;
    }
    if (b === 0x94) {
      this.beginCont(K_GTS1, 4);
      return;
    }
    if (b === 0xb4) {
      this.beginCont(K_GTS2, 7);
      return;
    }
    this.invalid(b, this.start, 1);
  }

  private beginCont(kind: number, max: number): void {
    this.kind = kind;
    this.maxCont = max;
    this.got = 0;
    this.acc = 0;
    this.st = ST_CONT;
  }

  private finishCont(last: number, malformed: boolean): void {
    this.st = ST_HEADER;
    const n = this.offset - this.start + 1;
    if (malformed) {
      // Continuation bit still set on the last permitted byte.
      this.invalid(this.hdr, this.start, n);
      return;
    }
    switch (this.kind) {
      case K_LTS1:
        this.applyLocalTs(this.acc, (this.hdr >> 4) & 0x03, this.start, n);
        return;
      case K_GTS1: {
        let v = this.acc;
        let wrap = false;
        let clkch = false;
        if (this.got === 4) {
          // 4th byte: 0 | Wrap | ClkCh | TS[25:21]
          v -= (last & 0x60) * POW7[3];
          wrap = (last & 0x40) !== 0;
          clkch = (last & 0x20) !== 0;
        }
        // A shorter packet only updates the low-order bits it carries.
        const bits = Math.min(7 * this.got, 26);
        const keepMask = TWO_26 / 2 ** bits;
        const upper = Math.floor(this.gtsLow / 2 ** bits) % keepMask;
        this.gtsLow = upper * 2 ** bits + v;
        if (wrap) this.gtsHigh += 1;
        this.globalTime = this.gtsHigh * TWO_26 + this.gtsLow;
        this.stats.timestamps++;
        this.ok();
        this.emit({ type: 'gts1', value: v, wrap, clkch, time: this.globalTime, o: this.start, n });
        return;
      }
      case K_GTS2:
        this.gtsHigh = this.acc;
        this.globalTime = this.gtsHigh * TWO_26 + this.gtsLow;
        this.stats.timestamps++;
        this.ok();
        this.emit({ type: 'gts2', value: this.acc, time: this.globalTime, o: this.start, n });
        return;
      case K_EXT:
        this.finishExt(this.acc);
        return;
    }
  }

  private finishExt(payload: number): void {
    const n = this.offset - this.start + 1;
    const sh = (this.hdr >> 2) & 1;
    const page = ((this.hdr >> 4) & 0x07) + payload * 8;
    // SH = 0: stimulus port page register. Ignored while sync is lost: a corrupted byte that happens
    // to look like an extension packet would otherwise misroute every later packet to port page*32+n
    // (seen on real ST-LINK captures with dropped bytes; Cortex-M3/M4/M7 never emit page changes).
    if (sh === 0 && !this.lost && this.pages) this.page = page;
    this.st = ST_HEADER;
    this.ok();
    this.emit({ type: 'ext', page, sh, o: this.start, n });
  }

  private finishFixed(): void {
    this.st = ST_HEADER;
    const size = this.need as 1 | 2 | 4;
    const v = this.acc; // assembled little-endian, unsigned (< 2^32)
    const id = this.hdr >> 3;
    const o = this.start;
    const n = size + 1;
    const time = this.time;
    this.ok();

    if (this.kind === K_STIM) {
      this.emit({ type: 'stim', port: this.page * 32 + id, size, value: v, time, o, n });
      return;
    }

    // Hardware source (DWT) packets, by discriminator.
    if (id === 0 && size === 1) {
      this.emit({ type: 'event', flags: v & 0x3f, time, o, n });
      return;
    }
    if (id === 1 && size === 2) {
      this.emit({ type: 'exc', exc: v & 0x1ff, fn: ((v >> 12) & 0x03) as ExceptionFunction, time, o, n });
      return;
    }
    if (id === 2) {
      if (size === 4) {
        this.emit({ type: 'pc', pc: v, sleep: false, time, o, n });
        return;
      }
      if (size === 1) {
        // 1-byte PC sample: 0x00 means the processor was sleeping (WFI/WFE).
        this.emit({ type: 'pc', pc: 0, sleep: true, time, o, n });
        return;
      }
    }
    if (id >= 8 && id <= 23) {
      const type = id >> 3; // 1: PC / address, 2: data value
      const comp = (id >> 1) & 0x03;
      const x = id & 1;
      if (type === 1) {
        if (x === 0 && size === 4) {
          this.emit({ type: 'dataPc', comp, pc: v, time, o, n });
          return;
        }
        if (x === 1 && size === 2) {
          this.emit({ type: 'dataAddr', comp, addr: v, time, o, n });
          return;
        }
      } else {
        this.emit({ type: 'dataVal', comp, write: x === 1, size, value: v, time, o, n });
        return;
      }
    }
    this.emit({ type: 'hw', disc: id, size, value: v, time, o, n });
  }

  private applyLocalTs(delta: number, tc: number, o: number, n: number): void {
    this.time += delta + this.ltsBias;
    this.tsSeen = true;
    this.stats.timestamps++;
    this.ok();
    if (this.defer && this.pending.length > 0) {
      const t = this.time;
      for (const p of this.pending) {
        if ('time' in p && p.type !== 'gts1' && p.type !== 'gts2') (p as { time: number }).time = t;
      }
      this.flush();
    }
    this.stats.packets++;
    this.sink({ type: 'lts', delta, tc, time: this.time, o, n });
  }

  private emitSync(o: number): void {
    this.stats.syncs++;
    this.stats.packets++;
    this.lost = false;
    this.goodRun = 0;
    this.page = 0; // a sync re-establishes a known state: stimulus page 0
    const n = this.offset - o + 1;
    this.zeros = 0;
    this.emit({ type: 'sync', o, n }, true);
  }

  /** Called for every well-formed packet: tracks recovery from a lost-sync episode. */
  private ok(): void {
    if (this.lost && ++this.goodRun >= RECOVER_RUN) {
      this.lost = false;
      this.goodRun = 0;
    }
  }

  private invalid(byte: number, o: number, n: number): void {
    this.stats.invalid++;
    if (!this.lost) {
      this.lost = true;
      this.stats.syncLosses++;
    }
    this.goodRun = 0;
    this.emit({ type: 'invalid', byte, o, n }, true);
    if (this.strict) {
      this.st = ST_HUNT;
      this.zeros = 0;
    }
  }

  private emit(p: ItmPacket, uncounted = false): void {
    if (!uncounted) this.stats.packets++;
    if (this.defer) {
      // Queued (even before the first timestamp) so ordering is preserved; released by the next
      // local timestamp, at the end of feed() while no timestamps have been seen, or by flush().
      this.pending.push(p);
      if (this.pending.length >= this.maxPending) this.flush();
    } else {
      this.sink(p);
    }
  }
}

/** Human-readable one-line description of a packet (hex inspector annotations, logs). */
export function describePacket(p: ItmPacket, excName?: (n: number) => string): string {
  const hex = (v: number, w = 8) => '0x' + (v >>> 0).toString(16).toUpperCase().padStart(w, '0');
  switch (p.type) {
    case 'sync':
      return 'SYNC';
    case 'overflow':
      return 'OVERFLOW';
    case 'lts':
      return `LTS Δ${p.delta} TC=${p.tc}`;
    case 'gts1':
      return `GTS1 ${hex(p.value, 7)}${p.wrap ? ' WRAP' : ''}${p.clkch ? ' CLKCH' : ''}`;
    case 'gts2':
      return `GTS2 ${hex(p.value, 6)}`;
    case 'ext':
      return `EXT page=${p.page}${p.sh ? ' (HW)' : ''}`;
    case 'stim': {
      const ch = p.size === 1 && p.value >= 0x20 && p.value < 0x7f ? ` '${String.fromCharCode(p.value)}'` : '';
      return `STIM P${p.port} ${p.size}B ${hex(p.value, p.size * 2)}${ch}`;
    }
    case 'event':
      return `EVT ${EVENT_FLAGS.filter((_, i) => p.flags & (1 << i)).join('|') || '-'}`;
    case 'exc': {
      const fn = ['?', 'ENTER', 'EXIT', 'RETURN'][p.fn];
      return `EXC ${p.exc}${excName ? ' ' + excName(p.exc) : ''} ${fn}`;
    }
    case 'pc':
      return p.sleep ? 'PC SLEEP' : `PC ${hex(p.pc)}`;
    case 'dataPc':
      return `DWT${p.comp} PC ${hex(p.pc)}`;
    case 'dataAddr':
      return `DWT${p.comp} ADDR+${hex(p.addr, 4)}`;
    case 'dataVal':
      return `DWT${p.comp} ${p.write ? 'WR' : 'RD'} ${hex(p.value, p.size * 2)}`;
    case 'hw':
      return `HW disc=${p.disc} ${hex(p.value, p.size * 2)}`;
    case 'invalid':
      return `INVALID ${hex(p.byte, 2)}`;
  }
}

/** Category used for colouring packets in the hex inspector. */
export function packetCategory(p: ItmPacket): string {
  switch (p.type) {
    case 'stim':
      return 'stim';
    case 'lts':
    case 'gts1':
    case 'gts2':
      return 'ts';
    case 'sync':
      return 'sync';
    case 'overflow':
    case 'invalid':
      return 'err';
    case 'ext':
      return 'ext';
    default:
      return 'hw';
  }
}
