import { FlashGeometry, Sector } from '../targets/geometry';
import { Logger } from '../util/log';
import { OptionBytesAccess } from '../targets/option-bytes';
import { SwoSource } from '../swo/source';

export type InterfaceKind = 'uart' | 'dfu' | 'stlink' | 'sim';

export interface TargetInfo {
  name: string;
  family?: string;
  pid?: number;
  flash: FlashGeometry;
  /** Extra key/value lines for the info panel ("Bootloader", "Probe", "Voltage"...). */
  details: [string, string][];
}

/** Callback with the number of bytes / items done in the current call. */
export type DoneFn = (done: number) => void;

/** Everything the UI and Operations need from a connection method. */
export interface Programmer {
  readonly kind: InterfaceKind;
  /** Write alignment unit; images are padded with 0xFF to it. */
  readonly writeUnit: number;
  connect(log: Logger): Promise<TargetInfo>;
  disconnect(): Promise<void>;
  read(address: number, length: number, onDone?: DoneFn, signal?: AbortSignal): Promise<Uint8Array>;
  write(address: number, data: Uint8Array, onDone?: DoneFn, signal?: AbortSignal): Promise<void>;
  massErase(): Promise<void>;
  eraseSectors(sectors: Sector[], onDone?: DoneFn, signal?: AbortSignal): Promise<void>;
  /** Start the application (address = flash base / vector table). */
  run(address: number): Promise<void>;
  readoutUnprotect?(): Promise<void>;
  /** Option-byte access for the connected chip; null when this interface or family has none yet. */
  readonly optionBytes?: OptionBytesAccess | null;
  /** SWO trace capture; null or absent when this interface cannot capture SWO. */
  readonly swo?: SwoSource | null;
  /** Resets the target and lets the application run while staying connected; absent when this interface cannot. */
  resetTarget?(): Promise<void>;
}
