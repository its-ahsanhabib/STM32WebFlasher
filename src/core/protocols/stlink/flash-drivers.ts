import { addr as fmtAddr, sleep } from '../../util/bytes';
import { FlasherError, throwIfAborted, UnsupportedError } from '../../util/errors';
import { DeviceInfo } from '../../targets/devices';
import { FlashGeometry, Sector } from '../../targets/geometry';
import { MAX_RW, StLink } from './stlink';

const KEY1 = 0x45670123;
const KEY2 = 0xcdef89ab;

/** Programs on-chip flash through the flash controller registers over SWD. */
export interface FlashDriver {
  /** Alignment and padding unit for writes (bytes). */
  readonly unit: number;
  unlock(): Promise<void>;
  lock(): Promise<void>;
  massErase(): Promise<void>;
  eraseSector(s: Sector): Promise<void>;
  program(a: number, data: Uint8Array, onBytes?: (n: number) => void, signal?: AbortSignal): Promise<void>;
}

abstract class BaseDriver implements FlashDriver {
  abstract readonly unit: number;
  constructor(protected st: StLink) {}
  abstract unlock(): Promise<void>;
  abstract lock(): Promise<void>;
  abstract massErase(): Promise<void>;
  abstract eraseSector(s: Sector): Promise<void>;
  abstract program(a: number, data: Uint8Array, onBytes?: (n: number) => void, signal?: AbortSignal): Promise<void>;

  /** Poll SR until (SR & busyMask) == 0; then check errors. */
  protected async waitReady(sr: number, busyMask: number, errMask: number, timeoutMs: number, what: string): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = await this.st.readReg32(sr);
      if (!(v & busyMask)) {
        if (v & errMask) throw new FlasherError(`Flash ${what} failed (SR=0x${(v >>> 0).toString(16)})`);
        return;
      }
      if (Date.now() > deadline) throw new FlasherError(`Flash ${what} timed out`);
      await sleep(timeoutMs > 5000 ? 20 : 1);
    }
  }

  protected async unlockWith(keyr: number, cr: number, lockBit: number): Promise<void> {
    if (!((await this.st.readReg32(cr)) & lockBit)) return;
    await this.st.writeReg32(keyr, KEY1);
    await this.st.writeReg32(keyr, KEY2);
    if ((await this.st.readReg32(cr)) & lockBit) throw new FlasherError('Could not unlock flash (is it write-protected?)');
  }
}

/** STM32F0 / F1 / F3: FPEC, 16-bit half-word programming. */
class F0F1F3Driver extends BaseDriver {
  readonly unit = 2;
  private static readonly BASE = 0x40022000;
  private static readonly BSY = 1 << 0;
  private static readonly ERR = (1 << 2) | (1 << 4);

  constructor(st: StLink, private dualBank: boolean) {
    super(st);
  }
  private regs(a: number) {
    const b = F0F1F3Driver.BASE + (this.dualBank && a >= 0x08080000 ? 0x40 : 0);
    return { KEYR: b + 0x04, SR: b + 0x0c, CR: b + 0x10, AR: b + 0x14 };
  }
  private banks(): number[] {
    return this.dualBank ? [0x08000000, 0x08080000] : [0x08000000];
  }
  async unlock() {
    for (const a of this.banks()) {
      const r = this.regs(a);
      await this.unlockWith(r.KEYR, r.CR, 1 << 7);
    }
  }
  async lock() {
    for (const a of this.banks()) await this.st.writeReg32(this.regs(a).CR, 1 << 7);
  }
  private async clear(r: ReturnType<F0F1F3Driver['regs']>) {
    await this.st.writeReg32(r.SR, 0x34);
  }
  async massErase() {
    for (const a of this.banks()) {
      const r = this.regs(a);
      await this.clear(r);
      await this.st.writeReg32(r.CR, 1 << 2); // MER
      await this.st.writeReg32(r.CR, (1 << 2) | (1 << 6)); // MER | STRT
      await this.waitReady(r.SR, F0F1F3Driver.BSY, F0F1F3Driver.ERR, 60_000, 'mass erase');
      await this.st.writeReg32(r.CR, 0);
    }
  }
  async eraseSector(s: Sector) {
    const r = this.regs(s.address);
    await this.clear(r);
    await this.st.writeReg32(r.CR, 1 << 1); // PER
    await this.st.writeReg32(r.AR, s.address);
    await this.st.writeReg32(r.CR, (1 << 1) | (1 << 6));
    await this.waitReady(r.SR, F0F1F3Driver.BSY, F0F1F3Driver.ERR, 5_000, `erase at ${fmtAddr(s.address)}`);
    await this.st.writeReg32(r.CR, 0);
  }
  async program(a: number, data: Uint8Array, onBytes?: (n: number) => void, signal?: AbortSignal) {
    for (let o = 0; o < data.length; ) {
      throwIfAborted(signal);
      const cur = a + o;
      const r = this.regs(cur);
      // never let one chunk straddle the bank boundary
      const bankEnd = this.dualBank && cur < 0x08080000 ? 0x08080000 : 0xffffffff;
      const n = Math.min(MAX_RW, data.length - o, bankEnd - cur);
      await this.clear(r);
      await this.st.writeReg32(r.CR, 1 << 0); // PG
      await this.st.writeMem16(cur, data.subarray(o, o + n));
      await this.waitReady(r.SR, F0F1F3Driver.BSY, F0F1F3Driver.ERR, 5_000, `program at ${fmtAddr(cur)}`);
      await this.st.writeReg32(r.CR, 0);
      o += n;
      onBytes?.(o);
    }
  }
}

/** STM32F2 / F4 / F7: sector erase, 32-bit parallelism (requires VDD 2.7–3.6 V). */
class F2F4F7Driver extends BaseDriver {
  readonly unit = 4;
  private static readonly B = 0x40023c00;
  private static readonly KEYR = F2F4F7Driver.B + 0x04;
  private static readonly SR = F2F4F7Driver.B + 0x0c;
  private static readonly CR = F2F4F7Driver.B + 0x10;
  private static readonly BSY = 1 << 16;
  private static readonly ERR = 0xf2;
  private static readonly PSIZE32 = 2 << 8;

  constructor(st: StLink, private dualBank: boolean) {
    super(st);
  }
  async unlock() {
    await this.unlockWith(F2F4F7Driver.KEYR, F2F4F7Driver.CR, 1 << 31);
  }
  async lock() {
    await this.st.writeReg32(F2F4F7Driver.CR, 1 << 31);
  }
  private clear() {
    return this.st.writeReg32(F2F4F7Driver.SR, 0xf3);
  }
  async massErase() {
    await this.clear();
    const mer = (1 << 2) | (this.dualBank ? 1 << 15 : 0);
    await this.st.writeReg32(F2F4F7Driver.CR, mer | F2F4F7Driver.PSIZE32);
    await this.st.writeReg32(F2F4F7Driver.CR, mer | F2F4F7Driver.PSIZE32 | (1 << 16));
    await this.waitReady(F2F4F7Driver.SR, F2F4F7Driver.BSY, F2F4F7Driver.ERR, 120_000, 'mass erase');
    await this.st.writeReg32(F2F4F7Driver.CR, 0);
  }
  async eraseSector(s: Sector) {
    await this.clear();
    const snb = s.index < 12 ? s.index : s.index + 4; // bank-2 sectors are encoded 0x10+
    const cr = (1 << 1) | (snb << 3) | F2F4F7Driver.PSIZE32;
    await this.st.writeReg32(F2F4F7Driver.CR, cr);
    await this.st.writeReg32(F2F4F7Driver.CR, cr | (1 << 16));
    await this.waitReady(F2F4F7Driver.SR, F2F4F7Driver.BSY, F2F4F7Driver.ERR, 30_000, `erase sector ${s.index}`);
    await this.st.writeReg32(F2F4F7Driver.CR, 0);
  }
  async program(a: number, data: Uint8Array, onBytes?: (n: number) => void, signal?: AbortSignal) {
    await this.clear();
    await this.st.writeReg32(F2F4F7Driver.CR, 1 | F2F4F7Driver.PSIZE32); // PG
    for (let o = 0; o < data.length; ) {
      throwIfAborted(signal);
      const n = Math.min(MAX_RW, data.length - o);
      await this.st.writeMem32(a + o, data.subarray(o, o + n));
      await this.waitReady(F2F4F7Driver.SR, F2F4F7Driver.BSY, F2F4F7Driver.ERR, 5_000, `program at ${fmtAddr(a + o)}`);
      o += n;
      onBytes?.(o);
    }
    await this.st.writeReg32(F2F4F7Driver.CR, 0);
  }
}

interface G4Cfg {
  base: number;
  /** Bank size in bytes when the part is dual-bank (page numbers restart in bank 2). */
  bankSize?: number;
  bkerBit: number;
  pageSize: number;
}

/** STM32G0 / G4 / L4 / WB / WL: page erase, 64-bit double-word programming. */
class G0G4L4Driver extends BaseDriver {
  readonly unit = 8;
  private KEYR: number;
  private SR: number;
  private CR: number;
  private static readonly BSY = (1 << 16) | (1 << 18); // BSY | CFGBSY (where present)
  private static readonly ERR = 0x3fa;

  constructor(st: StLink, private cfg: G4Cfg) {
    super(st);
    this.KEYR = cfg.base + 0x08;
    this.SR = cfg.base + 0x10;
    this.CR = cfg.base + 0x14;
  }
  async unlock() {
    await this.unlockWith(this.KEYR, this.CR, 1 << 31);
  }
  async lock() {
    await this.st.writeReg32(this.CR, 1 << 31);
  }
  private clear() {
    return this.st.writeReg32(this.SR, 0x3fb | (1 << 15));
  }
  async massErase() {
    await this.clear();
    const mer = (1 << 2) | (this.cfg.bankSize ? 1 << 15 : 0); // MER1 | MER2
    await this.st.writeReg32(this.CR, mer);
    await this.st.writeReg32(this.CR, mer | (1 << 16));
    await this.waitReady(this.SR, G0G4L4Driver.BSY, G0G4L4Driver.ERR, 60_000, 'mass erase');
    await this.st.writeReg32(this.CR, 0);
  }
  async eraseSector(s: Sector) {
    await this.clear();
    const off = s.address - 0x08000000;
    let page = Math.floor(off / this.cfg.pageSize);
    let bker = 0;
    if (this.cfg.bankSize && off >= this.cfg.bankSize) {
      page = Math.floor((off - this.cfg.bankSize) / this.cfg.pageSize);
      bker = 1 << this.cfg.bkerBit;
    }
    const cr = (1 << 1) | (page << 3) | bker;
    await this.st.writeReg32(this.CR, cr);
    await this.st.writeReg32(this.CR, cr | (1 << 16));
    await this.waitReady(this.SR, G0G4L4Driver.BSY, G0G4L4Driver.ERR, 5_000, `erase at ${fmtAddr(s.address)}`);
    await this.st.writeReg32(this.CR, 0);
  }
  async program(a: number, data: Uint8Array, onBytes?: (n: number) => void, signal?: AbortSignal) {
    await this.clear();
    await this.st.writeReg32(this.CR, 1); // PG
    for (let o = 0; o < data.length; ) {
      throwIfAborted(signal);
      const n = Math.min(MAX_RW, data.length - o);
      await this.st.writeMem32(a + o, data.subarray(o, o + n));
      await this.waitReady(this.SR, G0G4L4Driver.BSY, G0G4L4Driver.ERR, 5_000, `program at ${fmtAddr(a + o)}`);
      o += n;
      onBytes?.(o);
    }
    await this.st.writeReg32(this.CR, 0);
  }
}

/** Pick the flash driver for a detected device. */
export function createFlashDriver(st: StLink, dev: DeviceInfo, geo: FlashGeometry): FlashDriver {
  const K = 1024;
  switch (dev.family) {
    case 'F0':
    case 'F1':
    case 'F3':
      return new F0F1F3Driver(st, dev.pid === 0x430 && geo.size > 512 * K);
    case 'F2':
    case 'F4':
    case 'F7':
      return new F2F4F7Driver(st, dev.family === 'F4' && geo.size > 1024 * K);
    case 'G0':
    case 'C0':
      return new G0G4L4Driver(st, {
        base: 0x40022000,
        pageSize: 2 * K,
        bkerBit: 13,
        bankSize: dev.pid === 0x467 && geo.size > 256 * K ? geo.size / 2 : undefined,
      });
    case 'G4':
      return new G0G4L4Driver(st, {
        base: 0x40022000,
        pageSize: 2 * K,
        bkerBit: 11,
        bankSize: (dev.pid === 0x469 || dev.pid === 0x479) && geo.size >= 256 * K ? geo.size / 2 : undefined,
      });
    case 'L4':
      return new G0G4L4Driver(st, {
        base: 0x40022000,
        pageSize: geo.sectors[0]?.size ?? 2 * K,
        bkerBit: 11,
        bankSize: [0x415, 0x461, 0x470, 0x471].includes(dev.pid) ? geo.size / 2 : undefined,
      });
    case 'WB':
    case 'WL':
      return new G0G4L4Driver(st, { base: 0x58004000, pageSize: geo.sectors[0]?.size ?? 4 * K, bkerBit: 11 });
    default:
      throw new UnsupportedError(
        `ST-LINK flash programming for ${dev.family} is not implemented yet. Use the UART or USB DFU bootloader for this chip.`,
      );
  }
}
