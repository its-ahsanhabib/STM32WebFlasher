import { sleep, xorChecksum } from '../../util/bytes';
import { ByteQueue } from '../../transport/buffered';
import { ByteTransport } from '../../transport/types';
import { ACK, CMD, NACK, SYNC } from './bootloader';

export interface SimOptions {
  pid: number;
  flashKB: number;
  pageSize: number;
  flashSizeReg: number;
  bootloaderVersion: number;
  extendedErase: boolean;
  /** Artificial per-command latency in ms, so the UI shows real-looking progress. */
  latencyMs: number;
  readoutProtected: boolean;
}

export const DEFAULT_SIM: SimOptions = {
  pid: 0x410, // STM32F103 medium density ("Blue Pill")
  flashKB: 64,
  pageSize: 1024,
  flashSizeReg: 0x1fff_f7e0,
  bootloaderVersion: 0x22,
  extendedErase: false,
  latencyMs: 0,
  readoutProtected: false,
};

const FLASH = 0x0800_0000;
/** F0/F1/F3 option bytes: [value, ~value] pairs. Modelled for the F1 family (RDP level 0 = 0xA5). */
const OB = 0x1fff_f800;
const OB_RDP0 = 0xa5;
const OB_DEFAULT = [0xa5, 0x5a, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00];

/**
 * A byte-level model of the STM32 UART bootloader. Exposes a ByteTransport
 * (`hostSide`) that the real UartBootloader client talks to, so the full
 * stack can be exercised in tests and in the UI without hardware.
 */
export class SimulatedBootloader {
  readonly opts: SimOptions;
  readonly flash: Uint8Array;
  /** Option bytes as stored in system memory. */
  readonly ob = Uint8Array.from(OB_DEFAULT);
  /** Number of system resets (for tests). */
  resets = 0;
  /** Last GO address (for tests). */
  lastGo: number | null = null;

  private toDevice = new ByteQueue();
  private toHost = new ByteQueue();
  private synced = false;
  private running = true;

  constructor(opts: Partial<SimOptions> = {}) {
    this.opts = { ...DEFAULT_SIM, ...opts };
    this.flash = new Uint8Array(this.opts.flashKB * 1024).fill(0xff);
    if (this.opts.readoutProtected) this.ob.set([0x00, 0xff]);
    void this.loop();
  }

  get hostSide(): ByteTransport {
    return {
      write: async (d) => this.toDevice.push(d.slice()),
      read: (n, t, s) => this.toHost.take(n, t, s),
      flushInput: () => this.toHost.clear(),
      setSignals: async () => undefined,
      close: async () => {
        this.running = false;
        this.toDevice.fail(new Error('closed'));
      },
    };
  }

  private reply(...bytes: number[]) {
    this.toHost.push(Uint8Array.from(bytes));
  }
  private async rx(n: number): Promise<Uint8Array> {
    return this.toDevice.take(n, 3_600_000);
  }
  private async delay() {
    if (this.opts.latencyMs) await sleep(this.opts.latencyMs);
  }

  private readByte(a: number): number {
    if (a >= FLASH && a < FLASH + this.flash.length) return this.flash[a - FLASH];
    if (a >= OB && a < OB + this.ob.length) return this.ob[a - OB];
    const fs = this.opts.flashSizeReg;
    if (a === fs) return this.opts.flashKB & 0xff;
    if (a === fs + 1) return (this.opts.flashKB >> 8) & 0xff;
    return 0;
  }

  private async rxAddress(): Promise<number | null> {
    const b = await this.rx(5);
    if (xorChecksum(b.subarray(0, 4)) !== b[4]) return null;
    return ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  }

  private commands(): number[] {
    const c: number[] = [CMD.GET, CMD.GET_VERSION, CMD.GET_ID, CMD.READ, CMD.GO, CMD.WRITE];
    c.push(this.opts.extendedErase ? CMD.EXT_ERASE : CMD.ERASE);
    c.push(CMD.WRITE_PROTECT, CMD.WRITE_UNPROTECT, CMD.READOUT_PROTECT, CMD.READOUT_UNPROTECT);
    return c;
  }

  private erasePage(p: number) {
    const ps = this.opts.pageSize;
    if (p * ps < this.flash.length) this.flash.fill(0xff, p * ps, (p + 1) * ps);
  }

  /**
   * WRITE MEMORY to the option area: the bootloader erases all option bytes, programs the
   * new ones and resets. A byte whose complement does not match loads as 0xFF, which for
   * RDP means level 1, exactly as on the chip.
   */
  private async writeOptionBytes(offset: number, data: Uint8Array) {
    this.ob.fill(0xff);
    this.ob.set(data, offset);
    const rdpOk = (this.ob[0] ^ this.ob[1]) === 0xff;
    this.opts.readoutProtected = !rdpOk || this.ob[0] !== OB_RDP0;
    await this.delay();
    this.reply(ACK);
    this.resets++;
    this.synced = false;
  }

  private async loop(): Promise<void> {
    try {
      while (this.running) {
        if (!this.synced) {
          const [b] = await this.rx(1);
          if (b === SYNC) {
            this.synced = true;
            this.reply(ACK);
          }
          continue;
        }
        const [cmd] = await this.rx(1);
        if (cmd === SYNC) {
          // 0x7F after sync: the real bootloader NACKs it.
          this.reply(NACK);
          continue;
        }
        const [cmp] = await this.rx(1);
        if ((cmd ^ 0xff) !== cmp || !this.commands().includes(cmd)) {
          this.reply(NACK);
          continue;
        }
        await this.handle(cmd);
      }
    } catch {
      /* closed */
    }
  }

  private async handle(cmd: number): Promise<void> {
    const o = this.opts;
    switch (cmd) {
      case CMD.GET: {
        const c = this.commands();
        this.reply(ACK, c.length, o.bootloaderVersion, ...c, ACK);
        return;
      }
      case CMD.GET_VERSION:
        this.reply(ACK, o.bootloaderVersion, 0, 0, ACK);
        return;
      case CMD.GET_ID:
        this.reply(ACK, 1, (o.pid >> 8) & 0xff, o.pid & 0xff, ACK);
        return;
      case CMD.READ: {
        if (o.readoutProtected) return this.reply(NACK);
        this.reply(ACK);
        const a = await this.rxAddress();
        if (a === null) return this.reply(NACK);
        this.reply(ACK);
        const [n, nc] = await this.rx(2);
        if ((n ^ 0xff) !== nc) return this.reply(NACK);
        await this.delay();
        const out = [ACK];
        for (let i = 0; i <= n; i++) out.push(this.readByte(a + i));
        this.reply(...out);
        return;
      }
      case CMD.WRITE: {
        if (o.readoutProtected) return this.reply(NACK);
        this.reply(ACK);
        const a = await this.rxAddress();
        if (a === null) return this.reply(NACK);
        this.reply(ACK);
        const [n] = await this.rx(1);
        const data = await this.rx(n + 1);
        const [ck] = await this.rx(1);
        if (xorChecksum(data, n) !== ck) return this.reply(NACK);
        if (a >= OB && a + data.length <= OB + this.ob.length) return this.writeOptionBytes(a - OB, data);
        if (a < FLASH || a + data.length > FLASH + this.flash.length) return this.reply(NACK);
        await this.delay();
        // NOR flash: programming can only clear bits.
        for (let i = 0; i < data.length; i++) this.flash[a - FLASH + i] &= data[i];
        this.reply(ACK);
        return;
      }
      case CMD.ERASE: {
        this.reply(ACK);
        const [n] = await this.rx(1);
        if (n === 0xff) {
          await this.rx(1);
          this.flash.fill(0xff);
          await this.delay();
          return this.reply(ACK);
        }
        const pages = await this.rx(n + 1);
        const [ck] = await this.rx(1);
        if (xorChecksum(pages, n) !== ck) return this.reply(NACK);
        pages.forEach((p) => this.erasePage(p));
        await this.delay();
        this.reply(ACK);
        return;
      }
      case CMD.EXT_ERASE: {
        this.reply(ACK);
        const nb = await this.rx(2);
        const n = (nb[0] << 8) | nb[1];
        if (n >= 0xfff0) {
          await this.rx(1);
          this.flash.fill(0xff);
          await this.delay();
          return this.reply(ACK);
        }
        const pb = await this.rx((n + 1) * 2);
        const [ck] = await this.rx(1);
        if (xorChecksum(pb, xorChecksum(nb)) !== ck) return this.reply(NACK);
        for (let i = 0; i < pb.length; i += 2) this.erasePage((pb[i] << 8) | pb[i + 1]);
        await this.delay();
        this.reply(ACK);
        return;
      }
      case CMD.GO: {
        this.reply(ACK);
        const a = await this.rxAddress();
        if (a === null) return this.reply(NACK);
        this.lastGo = a;
        this.reply(ACK);
        this.synced = false; // application now running
        return;
      }
      case CMD.READOUT_UNPROTECT:
        this.reply(ACK);
        this.flash.fill(0xff);
        this.opts.readoutProtected = false;
        this.ob.set([0xa5, 0x5a]);
        this.resets++;
        await this.delay();
        this.reply(ACK);
        this.synced = false; // system reset
        return;
      case CMD.READOUT_PROTECT:
        this.reply(ACK);
        this.opts.readoutProtected = true;
        this.ob.set([0x00, 0xff]);
        this.resets++;
        this.reply(ACK);
        this.synced = false;
        return;
      case CMD.WRITE_PROTECT:
      case CMD.WRITE_UNPROTECT:
        this.reply(ACK, ACK);
        this.synced = false;
        return;
    }
  }
}

