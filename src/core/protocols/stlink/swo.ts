import { sleep } from '../../util/bytes';
import { FlasherError } from '../../util/errors';
import { Logger } from '../../util/log';
import { generateCommands } from '../../swo/commandGen';
import { SwoSource, SwoStartOptions } from '../../swo/source';
import { ClockGuess, detectHclk } from '../../swo/clock';
import { Family } from '../../targets/devices';
import { StLink, supportsTrace, traceMaxHz } from './stlink';

/** TPI_CSPSR: current parallel port size; 1 = one pin (SWO). Not in DD-SWOV's register list. */
const TPI_CSPSR = 0xe0040004;
/** Poll interval while the probe buffer is empty. */
const IDLE_MS = 5;
/**
 * Bytes the probe holds before it drops new SWO data. Measured on an ST-LINK/V2-1 (V2J48): the
 * count never goes past 2048 and throughput falls once polls are more than ~25 ms apart at 77 KB/s.
 * V3 is assumed to keep the 4096 bytes asked for in START_TRACE_RX (not measured).
 */
const PROBE_FULL_V2 = 2048;
const PROBE_FULL_V3 = 4096;

/** The register accesses SWO setup needs (StLink implements it; tests fake it). */
export type SwoDebugAccess = Pick<
  StLink,
  'readReg32' | 'writeReg32' | 'startTrace' | 'stopTrace' | 'traceAvailable' | 'readTrace' | 'run' | 'resetRun'
>;

/**
 * Programs TPIU / ITM / DWT for asynchronous SWO using DD-SWOV's command generator, then
 * lets the ST-LINK sample the SWO pin and polls its trace endpoint.
 */
export class StlinkSwo implements SwoSource {
  readonly maxBaud: number;
  readonly unavailable: string | null;
  private running = false;
  private loop: Promise<void> | null = null;
  /** STM32 family, for clock detection. */
  family?: Family;

  constructor(
    private st: SwoDebugAccess,
    private familyId: string | null,
    reason: string | undefined,
    probe: { maxBaud: number; supported: boolean },
    private log: Logger,
  ) {
    this.maxBaud = probe.maxBaud;
    this.unavailable = !probe.supported
      ? 'This ST-LINK firmware is too old for SWO capture. Update it with STLinkUpgrade.'
      : familyId
        ? null
        : (reason ?? 'SWO is not supported for this device.');
  }

  static forProbe(st: StLink, family: Family, familyId: string | null, reason: string | undefined, log: Logger): StlinkSwo {
    const swo = new StlinkSwo(st, familyId, reason, { maxBaud: traceMaxHz(st), supported: supportsTrace(st) }, log);
    swo.family = family;
    return swo;
  }

  detectClock(): Promise<ClockGuess | null> {
    return detectHclk(this.family, (a) => this.st.readReg32(a));
  }

  /** Returns warnings to show (baud error, family notes). */
  async start(o: SwoStartOptions, onData: (chunk: Uint8Array) => void, onError: (e: unknown) => void, onGap?: () => void): Promise<string[]> {
    if (this.unavailable) throw new FlasherError(this.unavailable);
    if (this.running) throw new FlasherError('SWO capture is already running');
    if (o.baud > this.maxBaud) throw new FlasherError(`This probe captures SWO up to ${this.maxBaud / 1e6} MHz`);
    const warnings: string[] = [];
    if (o.configureTarget) {
      const gen = generateCommands({
        familyId: this.familyId!,
        hclkMHz: o.cpuHz / 1e6,
        baud: o.baud,
        tcpPort: 0,
        formatter: false,
        timestamps: o.timestamps,
        tsPrescale: 0,
        excTrace: false,
        pcSampling: !!o.pcSampling,
        pcRateHz: 1000,
        syncPackets: true,
        portMask: o.portMask,
      });
      if (Math.abs(gen.errorPct) > 3) {
        throw new FlasherError(gen.warnings[0] ?? `SWO baud error ${gen.errorPct.toFixed(1)}% is too large`);
      }
      warnings.push(...gen.warnings);
      for (const [addr, value, what] of gen.regs) {
        if (what.startsWith('DBGMCU_CR')) {
          // Keep the other DBGMCU bits (debug in low-power modes, freeze bits).
          await this.st.writeReg32(addr, ((await this.st.readReg32(addr)) | value) >>> 0);
        } else {
          await this.st.writeReg32(addr, value);
        }
        if (what.startsWith('DEMCR')) await this.st.writeReg32(TPI_CSPSR, 1);
      }
      this.log.debug(`SWO: TPIU prescaler ${gen.prescaler}, actual ${Math.round(gen.actualBaud)} baud`);
    }
    await this.st.startTrace(o.baud);
    this.running = true;
    if (o.resetTarget) await this.st.resetRun();
    else await this.st.run();
    this.loop = this.poll(onData, onError, onGap);
    return warnings;
  }

  private async poll(onData: (chunk: Uint8Array) => void, onError: (e: unknown) => void, onGap?: () => void): Promise<void> {
    const full = this.maxBaud > 2_000_000 ? PROBE_FULL_V3 : PROBE_FULL_V2;
    try {
      while (this.running) {
        const n = await this.st.traceAvailable();
        if (!this.running) break;
        if (n > 0) {
          onData(await this.st.readTrace(n));
          if (n >= full) onGap?.(); // the probe was full: whatever came next was dropped
        } else await sleep(IDLE_MS);
      }
    } catch (e) {
      if (this.running) {
        this.running = false;
        onError(e);
      }
    }
  }

  async stop(): Promise<void> {
    if (!this.running && !this.loop) return;
    this.running = false;
    await this.loop;
    this.loop = null;
    await this.st.stopTrace().catch(() => undefined);
  }
}
