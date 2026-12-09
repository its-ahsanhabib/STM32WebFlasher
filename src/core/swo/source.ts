import { Family } from '../targets/devices';
import { ClockGuess } from './clock';

/** What the user chooses before starting SWO capture. */
export interface SwoStartOptions {
  /** Core clock (HCLK) in Hz: sets the TPIU prescaler and converts timestamps. */
  cpuHz: number;
  /** SWO pin rate; the probe samples at the same rate. */
  baud: number;
  /**
   * Program TPIU / ITM / DWT over SWD before starting. Off when the firmware sets up SWO
   * itself (for example with DD-SWOV's swo_trace_init()).
   */
  configureTarget: boolean;
  /** ITM local timestamps (ITM_TCR.TSENA). */
  timestamps: boolean;
  /** DWT PC sampling (about 1 kHz) for the profiler; needs configureTarget. */
  pcSampling?: boolean;
  /** ITM_TER: stimulus ports enabled on the target. */
  portMask: number;
  /** Reset the target after setup, so the capture starts at boot. Otherwise the core just resumes. */
  resetTarget: boolean;
}

/** A running SWO byte stream offered by a connected programmer. */
export interface SwoSource {
  /** Highest baud the probe can capture. */
  readonly maxBaud: number;
  /** Why SWO is unavailable for this target, or null when it is available. */
  readonly unavailable: string | null;
  /** Reads the target's clock tree; null when it cannot be worked out for this family. */
  detectClock?(): Promise<ClockGuess | null>;
  /** `onGap` is called after a chunk when the probe dropped bytes that followed it (its buffer was full). */
  start(opts: SwoStartOptions, onData: (chunk: Uint8Array) => void, onError: (e: unknown) => void, onGap?: () => void): Promise<string[]>;
  stop(): Promise<void>;
}

/** DD-SWOV command-generator family for an STM32 family; null when the core has no SWO path yet. */
export function swoFamilyId(family: Family | undefined): { id: string | null; reason?: string } {
  switch (family) {
    case 'F1': return { id: 'f1' };
    case 'F2': return { id: 'f2' };
    case 'F3': return { id: 'f3' };
    case 'F4': return { id: 'f4' };
    case 'F7': return { id: 'f7' };
    case 'G4': return { id: 'g4' };
    case 'L4': return { id: 'l4' };
    case 'WB': return { id: 'wb' };
    case 'L5': return { id: 'l5' };
    case 'U5': return { id: 'u5' };
    case 'F0':
    case 'G0':
    case 'C0':
    case 'L0':
      return { id: null, reason: 'Cortex-M0/M0+ cores have no SWO (ITM/TPIU) output.' };
    case 'H7':
      return { id: null, reason: 'STM32H7 routes SWO through a separate SWO unit; not supported yet.' };
    default:
      return { id: null, reason: `SWO setup for ${family ?? 'this device'} is not supported yet.` };
  }
}
