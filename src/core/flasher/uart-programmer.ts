import { hex16, readU16le, sleep } from '../util/bytes';
import { FlasherError, NackError, throwIfAborted } from '../util/errors';
import { Logger, nullLogger } from '../util/log';
import { ByteTransport } from '../transport/types';
import { findDevice, plausibleFlashKB } from '../targets/devices';
import { Sector, uniform } from '../targets/geometry';
import { UartBootloader } from '../protocols/uart/bootloader';
import { decodeObMem, encodeObMem, OB_MEM_F0F1F3, obSpecFor, OptionBytesAccess } from '../targets/option-bytes';
import { SimSwoSource } from '../swo/sim-source';
import { SwoSource } from '../swo/source';
import { DoneFn, InterfaceKind, Programmer, TargetInfo } from './types';

export interface BootPins {
  /** Toggle DTR/RTS to enter the bootloader (RTS→BOOT0, DTR→NRST). */
  enabled: boolean;
  invertBoot0: boolean;
  invertReset: boolean;
}

/** Programmer over the AN3155 UART bootloader; also used with the simulator. */
export class UartProgrammer implements Programmer {
  readonly writeUnit = 8;
  private bl!: UartBootloader;
  private log: Logger = nullLogger;
  optionBytes: OptionBytesAccess | null = null;
  /** UART has no SWO; the simulator offers a pretend stream. */
  swo: SwoSource | null = null;

  constructor(
    readonly kind: InterfaceKind,
    private openTransport: () => Promise<ByteTransport>,
    private pins: BootPins = { enabled: false, invertBoot0: false, invertReset: false },
  ) {}

  private t: ByteTransport | null = null;

  /** RTS/DTR asserted = pin LOW on typical USB-UART adapters. */
  private async setPins(boot0High: boolean, resetActive: boolean) {
    if (!this.t?.setSignals) return;
    const rts = this.pins.invertBoot0 ? boot0High : !boot0High;
    const dtr = this.pins.invertReset ? !resetActive : resetActive;
    await this.t.setSignals({ requestToSend: rts, dataTerminalReady: dtr });
  }

  private async resetInto(bootloader: boolean) {
    await this.setPins(bootloader, true);
    await sleep(50);
    await this.setPins(bootloader, false);
    await sleep(100);
  }

  async connect(log: Logger): Promise<TargetInfo> {
    this.log = log;
    this.t = await this.openTransport();
    this.bl = new UartBootloader(this.t, log);
    if (this.pins.enabled) {
      log.info('Resetting target into bootloader via DTR/RTS');
      await this.resetInto(true);
    }
    await this.bl.sync();
    const info = await this.bl.get();
    const pid = await this.bl.getId();
    const dev = findDevice(pid);
    const blv = `${info.version >> 4}.${info.version & 0xf}`;
    log.info(`Bootloader v${blv}, PID 0x${hex16(pid)} (${dev?.name ?? 'unknown device'})`);

    let flashKB = dev?.defaultFlashKB ?? 64;
    let protectedRdp = false;
    if (dev) {
      try {
        const b = await this.bl.readMemory(dev.flashSizeReg, 2);
        const kb = readU16le(b);
        if (plausibleFlashKB(kb)) flashKB = kb;
        else log.warn(`Flash size register reads ${kb}; assuming ${flashKB} KB`);
      } catch (e) {
        if (!(e instanceof NackError)) throw e;
        protectedRdp = true;
        log.warn('Memory read refused: the chip is probably readout-protected (RDP level 1).');
      }
    }
    const flash = dev ? dev.layout(flashKB * 1024) : uniform(flashKB * 1024, 1024);
    this.optionBytes = this.makeObAccess(dev?.family);
    if (this.kind === 'sim') this.swo = new SimSwoSource();
    return {
      name: dev?.name ?? `Unknown (PID 0x${hex16(pid)})`,
      family: dev?.family,
      pid,
      flash,
      details: [
        ['Interface', this.kind === 'sim' ? 'Simulator (UART protocol)' : 'UART bootloader'],
        ['Bootloader', `v${blv}`],
        ['Erase command', this.bl.supports(0x44) ? 'Extended (0x44)' : 'Legacy (0x43)'],
        ...(protectedRdp ? ([['Readout protection', 'Active']] as [string, string][]) : []),
      ],
    };
  }

  /** F0/F1/F3 option bytes through READ / WRITE MEMORY at 0x1FFFF800. */
  private makeObAccess(family: Parameters<typeof obSpecFor>[0]): OptionBytesAccess | null {
    const spec = obSpecFor(family);
    if (!spec || (spec.id !== 'f1' && spec.id !== 'f0f3')) return null;
    return {
      spec,
      read: async () => {
        try {
          const { values, badComplement } = decodeObMem(await this.bl.readMemory(OB_MEM_F0F1F3, 16));
          if (badComplement.length) this.log.warn(`Option bytes with a bad complement (read as 0xFF by the chip): ${badComplement.join(', ')}`);
          return values;
        } catch (e) {
          if (e instanceof NackError) {
            throw new FlasherError('The bootloader refused to read the option bytes: readout protection is active. Remove it on the Erase tab first.');
          }
          throw e;
        }
      },
      write: async (v) => {
        // The bootloader erases the option area, writes it and resets the chip.
        await this.bl.writeMemory(OB_MEM_F0F1F3, encodeObMem(v));
        this.log.info('Option bytes written; the target resets — re-syncing…');
        await sleep(500);
        await this.bl.sync(10);
        return 'reconnected';
      },
    };
  }

  async disconnect(): Promise<void> {
    await this.swo?.stop();
    await this.t?.close();
    this.t = null;
  }

  async read(a: number, len: number, onDone?: DoneFn, signal?: AbortSignal): Promise<Uint8Array> {
    const out = new Uint8Array(len);
    for (let o = 0; o < len; o += 256) {
      throwIfAborted(signal);
      const n = Math.min(256, len - o);
      out.set(await this.bl.readMemory(a + o, n), o);
      onDone?.(o + n);
    }
    return out;
  }

  async write(a: number, data: Uint8Array, onDone?: DoneFn, signal?: AbortSignal): Promise<void> {
    if (data.length % 4) throw new FlasherError('UART write length must be a multiple of 4');
    for (let o = 0; o < data.length; o += 256) {
      throwIfAborted(signal);
      const chunk = data.subarray(o, o + 256);
      await this.bl.writeMemory(a + o, chunk);
      onDone?.(o + chunk.length);
    }
  }

  massErase(): Promise<void> {
    return this.bl.massErase();
  }

  eraseSectors(sectors: Sector[], onDone?: DoneFn, signal?: AbortSignal): Promise<void> {
    return this.bl.erasePages(sectors.map((s) => s.index), onDone, signal);
  }

  async run(address: number): Promise<void> {
    if (this.pins.enabled) {
      this.log.info('Resetting target into application via DTR/RTS');
      await this.resetInto(false);
      return;
    }
    await this.bl.go(address);
    this.log.info('Target left the bootloader and is running the application. Reconnect to continue.');
  }

  async readoutUnprotect(): Promise<void> {
    await this.bl.readoutUnprotect();
    this.log.info('Readout protection removed; flash erased. Device reset — re-syncing…');
    await sleep(500);
    await this.bl.sync(10);
  }
}
