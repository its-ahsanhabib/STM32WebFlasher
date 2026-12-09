import { readU32le, u32le, hex32, sleep } from '../../util/bytes';
import { FlasherError, ProtocolError, UnsupportedError } from '../../util/errors';
import { Logger, nullLogger } from '../../util/log';

/** USB product IDs of ST-LINK probes and their bulk endpoint numbers. */
export interface StLinkModel {
  name: string;
  v: 2 | 3;
  out: number;
  in: number;
  /** Bulk IN endpoint that carries captured SWO bytes. */
  trace: number;
}

export const STLINK_MODELS: Record<number, StLinkModel> = {
  0x3748: { name: 'ST-LINK/V2', v: 2, out: 2, in: 1, trace: 3 },
  0x374b: { name: 'ST-LINK/V2-1', v: 2, out: 1, in: 1, trace: 2 },
  0x3752: { name: 'ST-LINK/V2-1', v: 2, out: 1, in: 1, trace: 2 },
  0x374e: { name: 'STLINK-V3', v: 3, out: 1, in: 1, trace: 2 },
  0x374f: { name: 'STLINK-V3', v: 3, out: 1, in: 1, trace: 2 },
  0x3753: { name: 'STLINK-V3', v: 3, out: 1, in: 1, trace: 2 },
  0x3754: { name: 'STLINK-V3', v: 3, out: 1, in: 1, trace: 2 },
  0x3757: { name: 'STLINK-V3PWR', v: 3, out: 1, in: 1, trace: 2 },
};

export const STLINK_FILTERS: USBDeviceFilter[] = Object.keys(STLINK_MODELS).map((pid) => ({
  vendorId: 0x0483,
  productId: Number(pid),
}));

// Command bytes (from the ST-LINK firmware protocol as used by OpenOCD / stlink-org)
const C = {
  GET_VERSION: 0xf1,
  DEBUG: 0xf2,
  DFU: 0xf3,
  SWIM: 0xf4,
  GET_CURRENT_MODE: 0xf5,
  GET_TARGET_VOLTAGE: 0xf7,
  GET_VERSION_EX: 0xfb,
} as const;
const D = {
  READMEM_32: 0x07,
  WRITEMEM_32: 0x08,
  READMEM_8: 0x0c,
  WRITEMEM_8: 0x0d,
  EXIT: 0x21,
  ENTER: 0x30,
  READ_IDCODES: 0x31,
  RESETSYS: 0x32,
  WRITE_DEBUG_REG: 0x35,
  READ_DEBUG_REG: 0x36,
  GETLASTRWSTATUS: 0x3b,
  GETLASTRWSTATUS2: 0x3e,
  DRIVE_NRST: 0x3c,
  READMEM_16: 0x47,
  WRITEMEM_16: 0x48,
  ENTER_SWD: 0xa3,
  SWD_SET_FREQ: 0x43,
  SET_COM_FREQ: 0x61,
  GET_COM_FREQ: 0x62,
  START_TRACE_RX: 0x40,
  STOP_TRACE_RX: 0x41,
  GET_TRACE_NB: 0x42,
} as const;
/** Probe-side SWO buffer size requested when capture starts (as OpenOCD does). */
const TRACE_BUF = 4096;
/** DEMCR.TRCENA: keeps DWT/ITM/TPIU powered; cleared only on request. */
const TRCENA = 1 << 24;
const MODE = { DFU: 0, MASS: 1, DEBUG: 2, SWIM: 3, BOOTLOADER: 4 } as const;
const STATUS_OK = 0x80;

const STATUS_TEXT: Record<number, string> = {
  0x81: 'fault',
  0x09: 'no device connected (check SWDIO/SWCLK/GND and target power)',
  0x0d: 'AP wait',
  0x0e: 'AP fault',
  0x10: 'DP wait',
  0x12: 'DP fault',
  0x14: 'SWD protocol error',
  0x15: 'SWD write error',
  0x16: 'SWD parity error',
  0x1a: 'SWD Debug Port error',
};

export const MAX_RW = 1024;

/** ST-LINK/V2 SWD clock (kHz) → SWD_SET_FREQ divisor, as in OpenOCD's stlink driver. */
export const V2_SWD_SPEEDS: [number, number][] = [
  [4000, 0], [1800, 1], [1200, 2], [950, 3], [480, 7], [240, 15], [125, 31], [100, 40], [50, 79], [25, 158], [15, 265], [5, 798],
];

/** The fastest speed in `available` that is not above `khz` (the slowest one when all are faster). */
export function pickSpeed(available: number[], khz: number): number {
  const sorted = [...available].sort((a, b) => b - a);
  return sorted.find((s) => s <= khz) ?? sorted[sorted.length - 1];
}

/** ST-LINK V2/V2-1/V3 over WebUSB: version, SWD entry, memory and debug-register access. */
export class StLink {
  readonly model: StLinkModel;
  stlinkVersion = 0;
  jtagVersion = 0;
  private iface = 0;
  /** Serialises command/response pairs: SWO polling and flash jobs share the command endpoint. */
  private lock: Promise<unknown> = Promise.resolve();

  constructor(readonly device: USBDevice, private log: Logger = nullLogger) {
    const m = STLINK_MODELS[device.productId];
    if (!m) throw new UnsupportedError(`Unknown ST-LINK product id 0x${device.productId.toString(16)}`);
    this.model = m;
  }

  get maxWrite8(): number {
    return this.model.v === 3 ? 512 : 64;
  }
  get has16bit(): boolean {
    return this.model.v === 3 || this.jtagVersion >= 26;
  }

  async open(): Promise<void> {
    const d = this.device;
    if (!d.opened) await d.open();
    if (!d.configuration) await d.selectConfiguration(1);
    try {
      await d.claimInterface(this.iface);
    } catch (e) {
      throw new FlasherError(
        `Cannot claim ST-LINK: ${(e as Error).message}. Close STM32CubeProgrammer/IDE/OpenOCD. ` +
          'Linux: install the udev rule from docs/udev/49-stm32.rules.',
      );
    }
    await this.readVersion();
    await this.leaveCurrentMode();
  }

  async close(): Promise<void> {
    try {
      await this.cmd([C.DEBUG, D.EXIT], 0);
    } catch {
      /* ignore */
    }
    try {
      await this.device.releaseInterface(this.iface);
      await this.device.close();
    } catch {
      /* ignore */
    }
  }

  // ---- transport ----
  private xfer(cmd: number[], inLen: number, outData?: Uint8Array): Promise<Uint8Array> {
    const run = this.lock.then(() => this.xferNow(cmd, inLen, outData));
    this.lock = run.catch(() => undefined);
    return run;
  }

  private async xferNow(cmd: number[], inLen: number, outData?: Uint8Array): Promise<Uint8Array> {
    const frame = new Uint8Array(16);
    frame.set(cmd);
    const w = await this.device.transferOut(this.model.out, frame);
    if (w.status !== 'ok') throw new ProtocolError(`ST-LINK USB write failed: ${w.status}`);
    if (outData && outData.length) {
      const w2 = await this.device.transferOut(this.model.out, outData);
      if (w2.status !== 'ok') throw new ProtocolError(`ST-LINK USB data write failed: ${w2.status}`);
    }
    if (!inLen) return new Uint8Array(0);
    const r = await this.device.transferIn(this.model.in, inLen);
    if (r.status !== 'ok' || !r.data) throw new ProtocolError(`ST-LINK USB read failed: ${r.status}`);
    return new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
  }

  private cmd(cmd: number[], inLen: number, outData?: Uint8Array): Promise<Uint8Array> {
    return this.xfer(cmd, inLen, outData);
  }

  private check(status: number, what: string): void {
    if (status !== STATUS_OK) {
      throw new ProtocolError(`ST-LINK ${what} failed: ${STATUS_TEXT[status] ?? '0x' + status.toString(16)}`);
    }
  }

  // ---- probe management ----
  private async readVersion(): Promise<void> {
    if (this.model.v === 3) {
      const b = await this.cmd([C.GET_VERSION_EX, 0x80], 12);
      this.stlinkVersion = b[0];
      this.jtagVersion = b[2];
    } else {
      const b = await this.cmd([C.GET_VERSION, 0x80], 6);
      const v = (b[0] << 8) | b[1];
      this.stlinkVersion = (v >> 12) & 0xf;
      this.jtagVersion = (v >> 6) & 0x3f;
    }
    this.log.debug(`${this.model.name} firmware V${this.stlinkVersion}J${this.jtagVersion}`);
    if (this.model.v === 2 && this.jtagVersion < 22) {
      this.log.warn('Old ST-LINK firmware; please upgrade it with STLinkUpgrade for reliable operation.');
    }
  }

  async firmwareString(): Promise<string> {
    return `V${this.stlinkVersion}J${this.jtagVersion}`;
  }

  private async leaveCurrentMode(): Promise<void> {
    const b = await this.cmd([C.GET_CURRENT_MODE], 2);
    switch (b[0]) {
      case MODE.DFU:
        await this.cmd([C.DFU, 0x07], 0);
        break;
      case MODE.DEBUG:
        await this.cmd([C.DEBUG, D.EXIT], 0);
        break;
      case MODE.SWIM:
        await this.cmd([C.SWIM, 0x01], 0);
        break;
    }
  }

  async targetVoltage(): Promise<number> {
    const b = await this.cmd([C.GET_TARGET_VOLTAGE], 8);
    const a0 = readU32le(b, 0);
    const a1 = readU32le(b, 4);
    return a0 ? (2 * a1 * 1.2) / a0 : 0;
  }

  /**
   * Sets the SWD clock; call before enterSwd so the connection itself runs at that speed.
   * Returns the speed used in kHz, or null when this probe firmware cannot set it (V2 before J22).
   */
  async setSwdSpeed(khz: number): Promise<number | null> {
    if (this.model.v === 3) {
      const r = await this.cmd([C.DEBUG, D.GET_COM_FREQ, 0], 52);
      this.check(r[0], 'read SWD speeds');
      const n = Math.min(r[8], 10);
      const list = Array.from({ length: n }, (_, i) => readU32le(r, 12 + 4 * i)).filter((x) => x > 0);
      if (!list.length) return null;
      const pick = pickSpeed(list, khz);
      const b = await this.cmd([C.DEBUG, D.SET_COM_FREQ, 0, 0, ...u32le(pick)], 8);
      this.check(b[0], 'set SWD speed');
      return pick;
    }
    if (this.jtagVersion < 22) return null;
    const pick = pickSpeed(V2_SWD_SPEEDS.map(([k]) => k), khz);
    const div = V2_SWD_SPEEDS.find(([k]) => k === pick)![1];
    const b = await this.cmd([C.DEBUG, D.SWD_SET_FREQ, div & 0xff, div >> 8], 2);
    this.check(b[0], 'set SWD speed');
    return pick;
  }

  async enterSwd(): Promise<void> {
    const b = await this.cmd([C.DEBUG, D.ENTER, D.ENTER_SWD], 2);
    this.check(b[0], 'enter SWD');
  }

  /** Hardware reset via NRST line (if wired). */
  async driveNrst(low: boolean): Promise<void> {
    await this.cmd([C.DEBUG, D.DRIVE_NRST, low ? 0 : 1], 2);
  }

  // ---- memory access ----
  async readReg32(a: number): Promise<number> {
    const b = await this.cmd([C.DEBUG, D.READ_DEBUG_REG, ...u32le(a)], 8);
    this.check(b[0], `read 0x${hex32(a)}`);
    return readU32le(b, 4);
  }

  async writeReg32(a: number, v: number): Promise<void> {
    const b = await this.cmd([C.DEBUG, D.WRITE_DEBUG_REG, ...u32le(a), ...u32le(v)], 2);
    this.check(b[0], `write 0x${hex32(a)}`);
  }

  private async lastRwStatus(what: string): Promise<void> {
    const useV2 = this.model.v === 3 || this.jtagVersion >= 15;
    const b = await this.cmd([C.DEBUG, useV2 ? D.GETLASTRWSTATUS2 : D.GETLASTRWSTATUS], useV2 ? 12 : 2);
    this.check(b[0], what);
  }

  /** Read `len` bytes (multiple of 4, ≤ MAX_RW) at a word-aligned address. */
  async readMem32(a: number, len: number): Promise<Uint8Array> {
    const b = await this.cmd([C.DEBUG, D.READMEM_32, ...u32le(a), len & 0xff, len >> 8], len);
    await this.lastRwStatus(`read memory at 0x${hex32(a)}`);
    return b.slice(0, len);
  }

  async readMem8(a: number, len: number): Promise<Uint8Array> {
    const b = await this.cmd([C.DEBUG, D.READMEM_8, ...u32le(a), len & 0xff, len >> 8], Math.max(len, 2));
    await this.lastRwStatus(`read memory at 0x${hex32(a)}`);
    return b.slice(0, len);
  }

  async writeMem32(a: number, data: Uint8Array): Promise<void> {
    const n = data.length;
    await this.cmd([C.DEBUG, D.WRITEMEM_32, ...u32le(a), n & 0xff, n >> 8], 0, data);
    await this.lastRwStatus(`write memory at 0x${hex32(a)}`);
  }

  async writeMem16(a: number, data: Uint8Array): Promise<void> {
    if (!this.has16bit) {
      throw new UnsupportedError('This ST-LINK firmware lacks 16-bit memory writes (need V2J26+). Upgrade the probe firmware.');
    }
    const n = data.length;
    await this.cmd([C.DEBUG, D.WRITEMEM_16, ...u32le(a), n & 0xff, n >> 8], 0, data);
    await this.lastRwStatus(`write memory at 0x${hex32(a)}`);
  }

  async writeMem8(a: number, data: Uint8Array): Promise<void> {
    const n = data.length;
    await this.cmd([C.DEBUG, D.WRITEMEM_8, ...u32le(a), n & 0xff, n >> 8], 0, data);
    await this.lastRwStatus(`write memory at 0x${hex32(a)}`);
  }

  /** Arbitrary-length, arbitrary-alignment read. */
  async read(a: number, len: number): Promise<Uint8Array> {
    const out = new Uint8Array(len);
    let o = 0;
    while (o < len) {
      const cur = a + o;
      if (cur % 4 || len - o < 4) {
        const n = Math.min(4 - (cur % 4), len - o);
        out.set(await this.readMem8(cur, n), o);
        o += n;
      } else {
        const n = Math.min(MAX_RW, (len - o) & ~3);
        out.set(await this.readMem32(cur, n), o);
        o += n;
      }
    }
    return out;
  }

  // ---- Cortex-M core control ----
  /** Start sampling the SWO pin at `baud` (the target's TPIU must be set to the same rate). */
  async startTrace(baud: number): Promise<void> {
    const b = await this.cmd([C.DEBUG, D.START_TRACE_RX, TRACE_BUF & 0xff, TRACE_BUF >> 8, ...u32le(baud)], 2);
    this.check(b[0], 'start SWO capture');
  }

  async stopTrace(): Promise<void> {
    const b = await this.cmd([C.DEBUG, D.STOP_TRACE_RX], 2);
    this.check(b[0], 'stop SWO capture');
  }

  /** Number of captured SWO bytes waiting in the probe. */
  async traceAvailable(): Promise<number> {
    const b = await this.cmd([C.DEBUG, D.GET_TRACE_NB], 2);
    return b[0] | (b[1] << 8);
  }

  /** Read captured SWO bytes from the trace endpoint (call after traceAvailable). */
  async readTrace(n: number): Promise<Uint8Array> {
    const r = await this.device.transferIn(this.model.trace, n);
    if (r.status !== 'ok' || !r.data) throw new ProtocolError(`ST-LINK SWO read failed: ${r.status}`);
    return new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
  }

  static readonly DHCSR = 0xe000edf0;
  static readonly DEMCR = 0xe000edfc;
  static readonly AIRCR = 0xe000ed0c;

  async halt(): Promise<void> {
    await this.writeReg32(StLink.DHCSR, 0xa05f0003);
  }

  /** Reset the core and keep it halted at the reset vector. */
  async resetHalt(): Promise<void> {
    await this.writeReg32(StLink.DHCSR, 0xa05f0003);
    const trc = (await this.readReg32(StLink.DEMCR)) & TRCENA;
    await this.writeReg32(StLink.DEMCR, trc | 0x00000001); // VC_CORERESET
    await this.writeReg32(StLink.AIRCR, 0x05fa0004); // SYSRESETREQ
    for (let i = 0; i < 50; i++) {
      await sleep(10);
      try {
        if ((await this.readReg32(StLink.DHCSR)) & (1 << 17)) break; // S_HALT
      } catch {
        /* core still in reset */
      }
    }
    await this.writeReg32(StLink.DEMCR, trc);
  }

  /** Resume a halted core. */
  async run(): Promise<void> {
    await this.writeReg32(StLink.DHCSR, 0xa05f0001);
  }

  /** Reset and let the application run. Trace (TRCENA) stays enabled if it was. */
  async resetRun(): Promise<void> {
    const trc = (await this.readReg32(StLink.DEMCR).catch(() => 0)) & TRCENA;
    await this.writeReg32(StLink.DEMCR, trc);
    await this.writeReg32(StLink.AIRCR, 0x05fa0004);
    await sleep(20);
    try {
      await this.writeReg32(StLink.DHCSR, 0xa05f0000); // release debug halt
    } catch {
      /* ignore */
    }
  }
}

// ---- SWO capture (the probe samples the SWO pin as UART and buffers it) ----

/** Highest SWO baud the probe can sample. */
export function traceMaxHz(st: StLink): number {
  return st.model.v === 3 ? 24_000_000 : 2_000_000;
}

/** SWO capture needs the SWD API v2 commands (V2 firmware J13 and later, any V3). */
export function supportsTrace(st: StLink): boolean {
  return st.model.v === 3 || st.jtagVersion >= 13;
}

export async function requestStLink(): Promise<USBDevice> {
  if (!('usb' in navigator)) throw new UnsupportedError('WebUSB is not available in this browser. Use Chrome or Edge.');
  return navigator.usb.requestDevice({ filters: STLINK_FILTERS });
}
