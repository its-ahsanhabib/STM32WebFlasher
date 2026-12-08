import { sleep } from '../../util/bytes';
import { FlasherError } from '../../util/errors';
import { DeviceInfo } from '../../targets/devices';
import { decodeObMem, encodeObMem, OB_MEM_F0F1F3, ObSpec, obSpecFor, ObValues, ObWriteResult } from '../../targets/option-bytes';
import { DebugAccess } from './flash-drivers';

/** Reads and writes option bytes through the flash controller over SWD. */
export interface ObDriver {
  read(): Promise<ObValues>;
  write(v: ObValues): Promise<ObWriteResult>;
}

const KEY1 = 0x45670123;
const KEY2 = 0xcdef89ab;
const OPTKEY1 = 0x08192a3b;
const OPTKEY2 = 0x4c5d6e7f;
/** Lowering RDP to level 0 mass-erases the flash before the write completes. */
const T_OB = 120_000;

async function waitBusy(st: DebugAccess, sr: number, busy: number, err: number, what: string): Promise<void> {
  const deadline = Date.now() + T_OB;
  for (;;) {
    const v = await st.readReg32(sr);
    if (!(v & busy)) {
      if (v & err) throw new FlasherError(`Option byte ${what} failed (SR=0x${(v >>> 0).toString(16)})`);
      return;
    }
    if (Date.now() > deadline) throw new FlasherError(`Option byte ${what} timed out`);
    await sleep(5);
  }
}

/**
 * F0 / F1 / F3: option bytes live in system memory at 0x1FFFF800. Writing means erasing
 * the whole option area (OPTER) and programming every half-word again (OPTPG).
 */
class MemObDriver implements ObDriver {
  private static readonly B = 0x40022000;
  private static readonly KEYR = MemObDriver.B + 0x04;
  private static readonly OPTKEYR = MemObDriver.B + 0x08;
  private static readonly SR = MemObDriver.B + 0x0c;
  private static readonly CR = MemObDriver.B + 0x10;
  private static readonly OPTPG = 1 << 4;
  private static readonly OPTER = 1 << 5;
  private static readonly STRT = 1 << 6;
  private static readonly LOCK = 1 << 7;
  /** Option-byte write enable; cleared by writing 0, so every CR write keeps it set. */
  private static readonly OPTWRE = 1 << 9;
  private static readonly OBL_LAUNCH = 1 << 13;

  constructor(private st: DebugAccess, private canReload: boolean) {}

  async read(): Promise<ObValues> {
    const bytes = new Uint8Array(16);
    for (let i = 0; i < 4; i++) {
      const w = await this.st.readReg32(OB_MEM_F0F1F3 + 4 * i);
      bytes.set([w & 0xff, (w >>> 8) & 0xff, (w >>> 16) & 0xff, w >>> 24], 4 * i);
    }
    return decodeObMem(bytes).values;
  }

  async write(v: ObValues): Promise<ObWriteResult> {
    const data = encodeObMem(v);
    const { st } = this;
    const C = MemObDriver;
    if ((await st.readReg32(C.CR)) & C.LOCK) {
      await st.writeReg32(C.KEYR, KEY1);
      await st.writeReg32(C.KEYR, KEY2);
    }
    await st.writeReg32(C.OPTKEYR, KEY1);
    await st.writeReg32(C.OPTKEYR, KEY2);
    if (!((await st.readReg32(C.CR)) & C.OPTWRE)) throw new FlasherError('Could not unlock the option bytes');
    const err = (1 << 2) | (1 << 4); // PGERR | WRPRTERR
    try {
      await st.writeReg32(C.SR, 0x34);
      await st.writeReg32(C.CR, C.OPTER | C.OPTWRE);
      await st.writeReg32(C.CR, C.OPTER | C.STRT | C.OPTWRE);
      await waitBusy(st, C.SR, 1, err, 'erase');
      await st.writeReg32(C.CR, C.OPTPG | C.OPTWRE);
      await st.writeMem16(OB_MEM_F0F1F3, data);
      await waitBusy(st, C.SR, 1, err, 'program');
      await st.writeReg32(C.CR, C.OPTWRE);
    } catch (e) {
      await st.writeReg32(C.CR, C.LOCK).catch(() => undefined);
      throw e;
    }
    if (this.canReload) {
      // F0/F3 reload the option bytes on request; the chip resets and the link drops.
      await st.writeReg32(C.CR, C.OBL_LAUNCH | C.OPTWRE).catch(() => undefined);
      return 'disconnected';
    }
    await st.writeReg32(C.CR, C.LOCK);
    return 'pending';
  }
}

/** F2 / F4 / F7: the option bytes are mirrored in FLASH_OPTCR and written with OPTSTRT. */
class OptcrObDriver implements ObDriver {
  private static readonly B = 0x40023c00;
  private static readonly OPTKEYR = OptcrObDriver.B + 0x08;
  private static readonly SR = OptcrObDriver.B + 0x0c;
  private static readonly OPTCR = OptcrObDriver.B + 0x14;
  private static readonly OPTLOCK = 1 << 0;
  private static readonly OPTSTRT = 1 << 1;
  private static readonly BSY = 1 << 16;
  private static readonly ERR = 0xf2;

  constructor(private st: DebugAccess) {}

  async read(): Promise<ObValues> {
    return { OPTCR: ((await this.st.readReg32(OptcrObDriver.OPTCR)) & ~3) >>> 0 };
  }

  async write(v: ObValues): Promise<ObWriteResult> {
    const { st } = this;
    const C = OptcrObDriver;
    if ((await st.readReg32(C.OPTCR)) & C.OPTLOCK) {
      await st.writeReg32(C.OPTKEYR, OPTKEY1);
      await st.writeReg32(C.OPTKEYR, OPTKEY2);
      if ((await st.readReg32(C.OPTCR)) & C.OPTLOCK) throw new FlasherError('Could not unlock the option bytes');
    }
    const value = (v.OPTCR & ~3) >>> 0;
    try {
      await waitBusy(st, C.SR, C.BSY, 0, 'write');
      await st.writeReg32(C.SR, 0xf3);
      await st.writeReg32(C.OPTCR, value);
      await st.writeReg32(C.OPTCR, value | C.OPTSTRT);
      await waitBusy(st, C.SR, C.BSY, C.ERR, 'write');
    } finally {
      await st.writeReg32(C.OPTCR, value | C.OPTLOCK).catch(() => undefined);
    }
    return 'pending';
  }
}

/**
 * G0 / G4 / L4: FLASH_OPTR holds the user option bytes; OPTSTRT writes them and
 * OBL_LAUNCH reloads them, which resets the chip.
 */
class OptrObDriver implements ObDriver {
  private static readonly B = 0x40022000;
  private static readonly KEYR = OptrObDriver.B + 0x08;
  private static readonly OPTKEYR = OptrObDriver.B + 0x0c;
  private static readonly SR = OptrObDriver.B + 0x10;
  private static readonly CR = OptrObDriver.B + 0x14;
  private static readonly OPTR = OptrObDriver.B + 0x20;
  private static readonly OPTSTRT = 1 << 17;
  private static readonly OBL_LAUNCH = 1 << 27;
  private static readonly OPTLOCK = 1 << 30;
  private static readonly LOCK = 1 << 31;
  private static readonly BSY = (1 << 16) | (1 << 18);
  private static readonly ERR = 0x3fa | (1 << 15);

  constructor(private st: DebugAccess) {}

  async read(): Promise<ObValues> {
    return { OPTR: (await this.st.readReg32(OptrObDriver.OPTR)) >>> 0 };
  }

  async write(v: ObValues): Promise<ObWriteResult> {
    const { st } = this;
    const C = OptrObDriver;
    if ((await st.readReg32(C.CR)) & C.LOCK) {
      await st.writeReg32(C.KEYR, KEY1);
      await st.writeReg32(C.KEYR, KEY2);
    }
    if ((await st.readReg32(C.CR)) & C.OPTLOCK) {
      await st.writeReg32(C.OPTKEYR, OPTKEY1);
      await st.writeReg32(C.OPTKEYR, OPTKEY2);
    }
    if ((await st.readReg32(C.CR)) & (C.LOCK | C.OPTLOCK)) throw new FlasherError('Could not unlock the option bytes');
    try {
      await waitBusy(st, C.SR, C.BSY, 0, 'write');
      await st.writeReg32(C.SR, C.ERR | 1);
      await st.writeReg32(C.OPTR, v.OPTR >>> 0);
      await st.writeReg32(C.CR, C.OPTSTRT);
      await waitBusy(st, C.SR, C.BSY, C.ERR, 'write');
    } catch (e) {
      await st.writeReg32(C.CR, C.LOCK).catch(() => undefined);
      throw e;
    }
    // The chip resets on OBL_LAUNCH, so the probe may report an error for this write.
    await st.writeReg32(C.CR, C.OBL_LAUNCH).catch(() => undefined);
    return 'disconnected';
  }
}

/** The option-byte driver for a device, or null when not supported over ST-LINK yet. */
export function createObDriver(st: DebugAccess, dev: DeviceInfo): { spec: ObSpec; driver: ObDriver } | null {
  const spec = obSpecFor(dev.family);
  if (!spec) return null;
  switch (spec.id) {
    case 'f1':
      return { spec, driver: new MemObDriver(st, false) };
    case 'f0f3':
      return { spec, driver: new MemObDriver(st, true) };
    case 'f2f4':
    case 'f7':
      return { spec, driver: new OptcrObDriver(st) };
    case 'g0':
    case 'g4':
    case 'l4':
      return { spec, driver: new OptrObDriver(st) };
  }
}
