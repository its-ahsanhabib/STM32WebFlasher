import { addr } from '../util/bytes';
import { FlasherError, throwIfAborted } from '../util/errors';
import { Logger } from '../util/log';
import { FlashGeometry, Sector } from '../targets/geometry';
import { DfuDevice } from '../protocols/dfu/dfu';
import { DfuMemoryLayout } from '../protocols/dfu/layout';
import { DoneFn, Programmer, TargetInfo } from './types';

export function geometryFromDfu(layout: DfuMemoryLayout): FlashGeometry {
  const sectors = layout.sectors.map((s, i) => ({ index: i, address: s.address, size: s.size }));
  const base = sectors[0]?.address ?? 0x08000000;
  const last = sectors[sectors.length - 1];
  return { base, size: last ? last.address + last.size - base : 0, sectors };
}

/** Programmer over the ST system-bootloader USB DFU (DfuSe). */
export class DfuProgrammer implements Programmer {
  readonly kind = 'dfu' as const;
  readonly writeUnit = 8;
  private dfu: DfuDevice | null = null;

  constructor(private device: USBDevice) {}

  async connect(log: Logger): Promise<TargetInfo> {
    this.dfu = new DfuDevice(this.device, log);
    await this.dfu.open();
    const alt = this.dfu.flashAlt;
    if (!alt?.layout) throw new FlasherError('DFU device does not describe an internal flash region');
    await this.dfu.selectAlt(alt.alternate);
    await this.dfu.ensureIdle();
    const flash = geometryFromDfu(alt.layout);
    log.info(`DFU: ${this.device.productName ?? ''} — ${alt.layout.name} ${addr(flash.base)}, ${flash.sectors.length} sectors`);
    return {
      name: this.device.productName || 'STM32 (DFU)',
      flash,
      details: [
        ['Interface', 'USB DFU (DfuSe)'],
        ['USB', `${this.device.vendorId.toString(16).padStart(4, '0')}:${this.device.productId.toString(16).padStart(4, '0')}`],
        ['Serial', this.device.serialNumber ?? '—'],
        ['Transfer size', `${this.dfu.transferSize} B`],
        ['Memories', this.dfu.alts.map((a) => a.layout?.name ?? a.name).join(', ')],
      ],
    };
  }

  private get d(): DfuDevice {
    if (!this.dfu) throw new FlasherError('Not connected');
    return this.dfu;
  }

  async disconnect(): Promise<void> {
    await this.dfu?.close();
    this.dfu = null;
  }

  read(a: number, len: number, onDone?: DoneFn, signal?: AbortSignal) {
    return this.d.read(a, len, onDone, signal);
  }
  write(a: number, data: Uint8Array, onDone?: DoneFn, signal?: AbortSignal) {
    return this.d.write(a, data, onDone, signal);
  }
  massErase() {
    return this.d.massErase();
  }
  async eraseSectors(sectors: Sector[], onDone?: DoneFn, signal?: AbortSignal) {
    await this.d.ensureIdle();
    for (let i = 0; i < sectors.length; i++) {
      throwIfAborted(signal);
      await this.d.erasePage(sectors[i].address);
      onDone?.(i + 1);
    }
  }
  async run(address: number) {
    await this.d.leave(address);
  }
  readoutUnprotect() {
    return this.d.readUnprotect();
  }
}
