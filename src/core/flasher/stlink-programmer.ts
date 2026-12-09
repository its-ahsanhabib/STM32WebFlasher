import { hex16 } from '../util/bytes';
import { FlasherError, throwIfAborted } from '../util/errors';
import { Logger } from '../util/log';
import { findDevice, DeviceInfo, plausibleFlashKB } from '../targets/devices';
import { Sector } from '../targets/geometry';
import { StLink } from '../protocols/stlink/stlink';
import { createFlashDriver, FlashDriver } from '../protocols/stlink/flash-drivers';
import { createObDriver } from '../protocols/stlink/option-bytes';
import { OptionBytesAccess } from '../targets/option-bytes';
import { StlinkSwo } from '../protocols/stlink/swo';
import { swoFamilyId } from '../swo/source';
import { DoneFn, Programmer, TargetInfo } from './types';

/** DBGMCU_IDCODE locations, tried in order (Cortex-M3/4/7, M0/M0+, H7, L5/U5). */
const IDCODE_ADDRS = [0xe0042000, 0x40015800, 0x5c001000, 0xe0044000];

/** Programmer over an ST-LINK probe using SWD. */
export class StlinkProgrammer implements Programmer {
  readonly kind = 'stlink' as const;
  private st: StLink | null = null;
  private driver: FlashDriver | null = null;
  private dev: DeviceInfo | null = null;
  private unlocked = false;
  optionBytes: OptionBytesAccess | null = null;
  swo: StlinkSwo | null = null;

  constructor(private device: USBDevice) {}

  get writeUnit(): number {
    return this.driver?.unit ?? 8;
  }

  async connect(log: Logger): Promise<TargetInfo> {
    const st = new StLink(this.device, log);
    this.st = st;
    await st.open();
    const volts = await st.targetVoltage().catch(() => 0);
    if (volts && volts < 1.5) log.warn(`Target voltage ${volts.toFixed(2)} V — is the board powered?`);
    await st.enterSwd();
    await st.halt();

    let idcode = 0;
    for (const a of IDCODE_ADDRS) {
      try {
        const v = await st.readReg32(a);
        if (v && v !== 0xffffffff && findDevice(v & 0xfff)) {
          idcode = v;
          break;
        }
      } catch {
        /* address not mapped on this core */
      }
    }
    if (!idcode) throw new FlasherError('Could not read the STM32 device ID over SWD. Check wiring, or try connect-under-reset.');
    const pid = idcode & 0xfff;
    const dev = findDevice(pid)!;
    this.dev = dev;

    let flashKB = dev.defaultFlashKB;
    try {
      const raw = (await st.read(dev.flashSizeReg, 2)) as Uint8Array;
      const kb = raw[0] | (raw[1] << 8);
      if (plausibleFlashKB(kb)) flashKB = kb;
    } catch {
      log.warn('Could not read flash size register; using family default');
    }
    const flash = dev.layout(flashKB * 1024);
    try {
      this.driver = createFlashDriver(st, dev, flash);
    } catch (e) {
      log.warn((e as Error).message);
      this.driver = null;
    }
    const ob = createObDriver(st, dev);
    this.optionBytes = ob && {
      spec: ob.spec,
      read: () => ob.driver.read(),
      write: async (v) => {
        await this.s.halt();
        const r = await ob.driver.write(v);
        // The flash controller is locked again (or the chip reset); unlock afresh next time.
        this.unlocked = false;
        return r;
      },
    };
    const fam = swoFamilyId(dev.family);
    this.swo = StlinkSwo.forProbe(st, dev.family, fam.id, fam.reason, log);
    log.info(`${st.model.name} ${await st.firmwareString()} → ${dev.name}, ${flashKB} KB flash`);
    return {
      name: dev.name,
      family: dev.family,
      pid,
      flash,
      details: [
        ['Interface', 'ST-LINK (SWD)'],
        ['Probe', `${st.model.name} ${await st.firmwareString()}`],
        ['Target voltage', volts ? `${volts.toFixed(2)} V` : '—'],
        ['Device ID', `0x${hex16(pid)} (rev 0x${hex16(idcode >>> 16)})`],
        ['Flash driver', this.driver ? 'available' : 'not available (read-only)'],
        ['Option bytes', ob ? ob.spec.title : 'not supported yet'],
        ['SWO', this.swo.unavailable ? 'not available' : `up to ${this.swo.maxBaud / 1e6} MHz`],
      ],
    };
  }

  private get s(): StLink {
    if (!this.st) throw new FlasherError('Not connected');
    return this.st;
  }
  private get drv(): FlashDriver {
    if (!this.driver) {
      throw new FlasherError(`Flash programming for ${this.dev?.family ?? 'this device'} over ST-LINK is not supported yet`);
    }
    return this.driver;
  }
  private async ensureUnlocked() {
    if (!this.unlocked) {
      // H7: reset-halt so caches/MPU are off and no application holds the flash.
      if (this.dev?.family === 'H7') await this.s.resetHalt();
      else await this.s.halt();
      await this.drv.unlock();
      this.unlocked = true;
    }
  }

  async disconnect(): Promise<void> {
    await this.swo?.stop().catch(() => undefined);
    try {
      if (this.unlocked) await this.driver?.lock();
    } catch {
      /* ignore */
    }
    await this.st?.close();
    this.st = null;
    this.unlocked = false;
  }

  async read(a: number, len: number, onDone?: DoneFn, signal?: AbortSignal): Promise<Uint8Array> {
    const out = new Uint8Array(len);
    const step = 1024;
    for (let o = 0; o < len; o += step) {
      throwIfAborted(signal);
      const n = Math.min(step, len - o);
      out.set(await this.s.read(a + o, n), o);
      onDone?.(o + n);
    }
    return out;
  }

  async write(a: number, data: Uint8Array, onDone?: DoneFn, signal?: AbortSignal) {
    await this.ensureUnlocked();
    await this.drv.program(a, data, onDone, signal);
  }
  async massErase() {
    await this.ensureUnlocked();
    await this.drv.massErase();
  }
  async eraseSectors(sectors: Sector[], onDone?: DoneFn, signal?: AbortSignal) {
    await this.ensureUnlocked();
    for (let i = 0; i < sectors.length; i++) {
      throwIfAborted(signal);
      await this.drv.eraseSector(sectors[i]);
      onDone?.(i + 1);
    }
  }
  /** Hardware-independent reset (SYSRESETREQ over SWD); flash is locked first and SWO trace stays enabled. */
  resetTarget() {
    return this.run();
  }
  async run() {
    if (this.unlocked) {
      await this.drv.lock();
      this.unlocked = false;
    }
    await this.s.resetRun();
  }
}
