import { addr as fmtAddr, sleep, u32le } from '../../util/bytes';
import { FlasherError, ProtocolError, throwIfAborted, UnsupportedError } from '../../util/errors';
import { Logger, nullLogger } from '../../util/log';
import { decodeStringDescriptor, DfuFunctional, parseConfigDescriptor } from './descriptors';
import { DfuMemoryLayout, parseDfuseLayout } from './layout';

const REQ = { DETACH: 0, DNLOAD: 1, UPLOAD: 2, GETSTATUS: 3, CLRSTATUS: 4, GETSTATE: 5, ABORT: 6 } as const;
export const STATE = {
  appIDLE: 0, appDETACH: 1, dfuIDLE: 2, dfuDNLOAD_SYNC: 3, dfuDNBUSY: 4, dfuDNLOAD_IDLE: 5,
  dfuMANIFEST_SYNC: 6, dfuMANIFEST: 7, dfuMANIFEST_WAIT_RESET: 8, dfuUPLOAD_IDLE: 9, dfuERROR: 10,
} as const;

const STATUS_TEXT = [
  'OK', 'errTARGET', 'errFILE', 'errWRITE', 'errERASE', 'errCHECK_ERASED', 'errPROG', 'errVERIFY',
  'errADDRESS', 'errNOTDONE', 'errFIRMWARE', 'errVENDOR', 'errUSBR', 'errPOR', 'errUNKNOWN', 'errSTALLEDPKT',
];

export interface DfuStatus {
  status: number;
  pollTimeout: number;
  state: number;
}

export const ST_DFU_FILTERS: USBDeviceFilter[] = [
  { vendorId: 0x0483, productId: 0xdf11 },
  { classCode: 0xfe, subclassCode: 0x01 },
];

export function isWebUsbSupported(): boolean {
  return typeof navigator !== 'undefined' && 'usb' in navigator;
}

export interface DfuAlt {
  alternate: number;
  name: string;
  layout: DfuMemoryLayout | null;
}

/** DFU 1.1 + ST DfuSe extensions over WebUSB. */
export class DfuDevice {
  interfaceNumber = 0;
  alts: DfuAlt[] = [];
  functional: DfuFunctional | null = null;
  transferSize = 1024;
  private currentAlt = -1;

  constructor(readonly device: USBDevice, private log: Logger = nullLogger) {}

  get productName(): string {
    return this.device.productName || 'DFU device';
  }

  async open(): Promise<void> {
    const d = this.device;
    if (!d.opened) await d.open();
    if (!d.configuration) await d.selectConfiguration(1);

    const raw = await this.readConfigDescriptor();
    const { interfaces, functional } = parseConfigDescriptor(raw);
    const dfuIfs = interfaces.filter((i) => i.cls === 0xfe && i.subclass === 0x01);
    if (!dfuIfs.length) throw new UnsupportedError('This USB device has no DFU interface');
    this.interfaceNumber = dfuIfs[0].number;
    this.functional = functional;
    if (functional?.transferSize) this.transferSize = functional.transferSize;

    try {
      await d.claimInterface(this.interfaceNumber);
    } catch (e) {
      throw new FlasherError(
        `Cannot claim DFU interface: ${(e as Error).message}. ` +
          'Windows: install the WinUSB driver for "STM32 BOOTLOADER" (Zadig or STM32CubeProgrammer driver). ' +
          'Linux: add the udev rule from docs/udev/49-stm32.rules.',
      );
    }

    this.alts = [];
    for (const i of dfuIfs.filter((x) => x.number === this.interfaceNumber)) {
      const name = i.iInterface ? await this.readString(i.iInterface).catch(() => '') : '';
      this.alts.push({ alternate: i.alternate, name, layout: parseDfuseLayout(name) });
    }
    this.log.debug(`DFU interface ${this.interfaceNumber}, transfer size ${this.transferSize}`);
    for (const a of this.alts) this.log.debug(`  alt ${a.alternate}: ${a.name}`);
  }

  async close(): Promise<void> {
    try {
      await this.device.releaseInterface(this.interfaceNumber);
    } catch {
      /* ignore */
    }
    try {
      await this.device.close();
    } catch {
      /* ignore */
    }
  }

  /** The alt setting whose layout name contains "Flash" (internal flash). */
  get flashAlt(): DfuAlt | undefined {
    return this.alts.find((a) => /internal flash/i.test(a.layout?.name ?? '')) ?? this.alts.find((a) => /flash/i.test(a.name));
  }

  async selectAlt(alt: number): Promise<void> {
    if (alt === this.currentAlt) return;
    await this.device.selectAlternateInterface(this.interfaceNumber, alt);
    this.currentAlt = alt;
  }

  private async readConfigDescriptor(): Promise<Uint8Array> {
    const head = await this.device.controlTransferIn(
      { requestType: 'standard', recipient: 'device', request: 6, value: 0x0200, index: 0 }, 4,
    );
    const total = head.data!.getUint16(2, true);
    const full = await this.device.controlTransferIn(
      { requestType: 'standard', recipient: 'device', request: 6, value: 0x0200, index: 0 }, total,
    );
    return new Uint8Array(full.data!.buffer);
  }

  private async readString(index: number): Promise<string> {
    const r = await this.device.controlTransferIn(
      { requestType: 'standard', recipient: 'device', request: 6, value: 0x0300 | index, index: 0x0409 }, 255,
    );
    return decodeStringDescriptor(new Uint8Array(r.data!.buffer));
  }

  // ---- DFU class requests ----
  private async out(request: number, value: number, data?: Uint8Array): Promise<void> {
    const r = await this.device.controlTransferOut(
      { requestType: 'class', recipient: 'interface', request, value, index: this.interfaceNumber }, data,
    );
    if (r.status !== 'ok') throw new ProtocolError(`DFU request ${request} failed: ${r.status}`);
  }
  private async in(request: number, value: number, length: number): Promise<Uint8Array> {
    const r = await this.device.controlTransferIn(
      { requestType: 'class', recipient: 'interface', request, value, index: this.interfaceNumber }, length,
    );
    if (r.status !== 'ok') throw new ProtocolError(`DFU request ${request} failed: ${r.status}`);
    return new Uint8Array(r.data!.buffer, r.data!.byteOffset, r.data!.byteLength);
  }

  async getStatus(): Promise<DfuStatus> {
    const b = await this.in(REQ.GETSTATUS, 0, 6);
    return { status: b[0], pollTimeout: b[1] | (b[2] << 8) | (b[3] << 16), state: b[4] };
  }
  clearStatus = () => this.out(REQ.CLRSTATUS, 0);
  abort = () => this.out(REQ.ABORT, 0);

  /** Bring the device to dfuIDLE from any state. */
  async ensureIdle(): Promise<void> {
    for (let i = 0; i < 4; i++) {
      const st = await this.getStatus();
      if (st.state === STATE.dfuIDLE) return;
      if (st.state === STATE.dfuERROR) await this.clearStatus();
      else await this.abort();
    }
    throw new ProtocolError('DFU device did not return to idle state');
  }

  /** Poll GETSTATUS until the device leaves the busy states. */
  private async pollUntilIdle(expect: number, timeoutMs = 60_000): Promise<DfuStatus> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const st = await this.getStatus();
      if (st.status !== 0) {
        await this.clearStatus().catch(() => undefined);
        throw new ProtocolError(`DFU error: ${STATUS_TEXT[st.status] ?? st.status} (state ${st.state})`);
      }
      if (st.state === expect || (st.state !== STATE.dfuDNBUSY && st.state !== STATE.dfuMANIFEST)) return st;
      if (Date.now() > deadline) throw new ProtocolError('DFU operation timed out');
      await sleep(Math.max(st.pollTimeout, 5));
    }
  }

  private async dnload(block: number, data: Uint8Array, timeoutMs?: number): Promise<void> {
    await this.out(REQ.DNLOAD, block, data);
    const st = await this.pollUntilIdle(STATE.dfuDNLOAD_IDLE, timeoutMs);
    if (st.state !== STATE.dfuDNLOAD_IDLE) {
      throw new ProtocolError(`Unexpected DFU state ${st.state} after download`);
    }
  }

  // ---- DfuSe special commands (block 0) ----
  async setAddress(a: number): Promise<void> {
    await this.dnload(0, new Uint8Array([0x21, ...u32le(a)]));
  }
  async erasePage(a: number): Promise<void> {
    await this.dnload(0, new Uint8Array([0x41, ...u32le(a)]), 30_000);
  }
  async massErase(): Promise<void> {
    await this.ensureIdle();
    await this.dnload(0, new Uint8Array([0x41]), 180_000);
  }
  /** Remove readout protection: mass-erases and resets the device. */
  async readUnprotect(): Promise<void> {
    await this.ensureIdle();
    await this.out(REQ.DNLOAD, 0, new Uint8Array([0x92]));
    await this.getStatus().catch(() => undefined);
  }

  async write(a: number, data: Uint8Array, onBytes?: (n: number) => void, signal?: AbortSignal): Promise<void> {
    await this.ensureIdle();
    const xfer = this.transferSize;
    for (let o = 0; o < data.length; o += xfer) {
      throwIfAborted(signal);
      // Re-set the pointer for every block: robust against block-number wrap and gaps.
      await this.setAddress(a + o);
      await this.dnload(2, data.subarray(o, o + xfer));
      onBytes?.(Math.min(o + xfer, data.length));
    }
  }

  async read(a: number, len: number, onBytes?: (n: number) => void, signal?: AbortSignal): Promise<Uint8Array> {
    const out = new Uint8Array(len);
    const xfer = this.transferSize;
    await this.ensureIdle();
    await this.setAddress(a);
    await this.abort(); // UPLOAD must start from dfuIDLE
    let block = 2;
    for (let o = 0; o < len; o += xfer) {
      throwIfAborted(signal);
      const n = Math.min(xfer, len - o);
      // Block N reads from pointer + (N-2) * wTransferSize; the last block may be shorter.
      const chunk = await this.in(REQ.UPLOAD, block++, n);
      if (chunk.length < n) throw new ProtocolError(`Short DFU upload at ${fmtAddr(a + o)}`);
      out.set(chunk.subarray(0, n), o);
      onBytes?.(o + n);
    }
    await this.abort();
    return out;
  }

  /** Exit DFU and start the application at `a`. */
  async leave(a: number): Promise<void> {
    await this.ensureIdle();
    await this.setAddress(a);
    await this.out(REQ.DNLOAD, 0, new Uint8Array(0));
    try {
      await this.getStatus(); // triggers manifestation → reset; device usually disappears
    } catch {
      /* expected */
    }
  }
}

/** Show the browser's device picker for ST DFU devices. */
export async function requestDfuDevice(): Promise<USBDevice> {
  if (!isWebUsbSupported()) throw new UnsupportedError('WebUSB is not available in this browser. Use Chrome or Edge.');
  return navigator.usb.requestDevice({ filters: ST_DFU_FILTERS });
}
