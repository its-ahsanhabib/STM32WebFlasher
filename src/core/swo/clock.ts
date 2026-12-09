import { Family } from '../targets/devices';

/**
 * Works out the core clock (HCLK) from the RCC registers of a running target, so the SWO
 * prescaler can be set without the user knowing the clock tree.
 *
 * Internal oscillators have known frequencies, so the result is exact for them. When the
 * clock comes from HSE (a crystal or the ST-LINK's MCO), only HCLK / HSE is known: the
 * caller multiplies by the HSE frequency the user gives.
 */
export interface ClockGuess {
  /** HCLK in Hz when it does not depend on HSE. */
  hz?: number;
  /** HCLK = hseRatio × HSE when the clock comes from HSE. */
  hseRatio?: number;
  /** How the clock was derived, for the log. */
  describe: string;
}

type Read = (addr: number) => Promise<number>;

const MHZ = 1e6;
const fmt = (hz: number) => `${+(hz / MHZ).toFixed(3)} MHz`;

/** AHB prescaler from the 4-bit HPRE field (same encoding on every family here). */
function hpre(bits: number): number {
  return bits < 8 ? 1 : [2, 4, 8, 16, 64, 128, 256, 512][bits - 8];
}

/** A source frequency: a fixed internal oscillator (hz), or HSE × ratio. */
type Src = { hz: number; hse: false; name: string } | { ratio: number; hse: true; name: string };
const internal = (hz: number, name: string): Src => ({ hz, hse: false, name });
const hse = (ratio: number, name = 'HSE'): Src => ({ ratio, hse: true, name });
const scale = (s: Src, k: number): Src => (s.hse ? { ...s, ratio: s.ratio * k } : { ...s, hz: s.hz * k });

function result(s: Src, path: string): ClockGuess {
  if (s.hse) {
    return { hseRatio: s.ratio, describe: `${path}: HCLK = HSE × ${+s.ratio.toFixed(4)}` };
  }
  return { hz: s.hz, describe: `${path}: HCLK = ${fmt(s.hz)}` };
}

/** STM32F2 / F4 / F7: RCC at 0x40023800, HSI 16 MHz. */
async function f2f4f7(read: Read): Promise<ClockGuess> {
  const B = 0x40023800;
  const cfgr = await read(B + 0x08);
  const sws = (cfgr >> 2) & 3;
  const div = hpre((cfgr >> 4) & 0xf);
  let s: Src;
  let path: string;
  if (sws === 0) {
    s = internal(16 * MHZ, 'HSI');
    path = 'HSI 16 MHz';
  } else if (sws === 1) {
    s = hse(1);
    path = 'HSE';
  } else {
    const p = await read(B + 0x04);
    const m = p & 0x3f;
    const n = (p >> 6) & 0x1ff;
    const pdiv = (((p >> 16) & 3) + 1) * 2;
    const from = (p >> 22) & 1 ? hse(1) : internal(16 * MHZ, 'HSI');
    if (!m) return { describe: 'PLL is selected but PLLM is 0' };
    s = scale(from, n / m / pdiv);
    path = `PLL from ${from.name} (M=${m}, N=${n}, P=${pdiv})`;
  }
  return result(scale(s, 1 / div), div > 1 ? `${path}, AHB /${div}` : path);
}

/** STM32F1 / F3: RCC at 0x40021000, HSI 8 MHz, PLL from HSI/2 or HSE (/prediv). */
async function f1f3(read: Read, family: 'F1' | 'F3'): Promise<ClockGuess> {
  const B = 0x40021000;
  const cfgr = await read(B + 0x04);
  const sws = (cfgr >> 2) & 3;
  const div = hpre((cfgr >> 4) & 0xf);
  let s: Src;
  let path: string;
  if (sws === 0) {
    s = internal(8 * MHZ, 'HSI');
    path = 'HSI 8 MHz';
  } else if (sws === 1) {
    s = hse(1);
    path = 'HSE';
  } else {
    const mulBits = (cfgr >> 18) & 0xf;
    const mul = Math.min(mulBits + 2, 16);
    let from: Src;
    if ((cfgr >> 16) & 1) {
      const prediv = family === 'F3' ? ((await read(B + 0x2c)) & 0xf) + 1 : (cfgr >> 17) & 1 ? 2 : 1;
      from = hse(1 / prediv, prediv > 1 ? `HSE/${prediv}` : 'HSE');
    } else {
      from = internal(4 * MHZ, 'HSI/2');
    }
    s = scale(from, mul);
    path = `PLL from ${from.name} ×${mul}`;
  }
  return result(scale(s, 1 / div), div > 1 ? `${path}, AHB /${div}` : path);
}

const MSI = [0.1, 0.2, 0.4, 0.8, 1, 2, 4, 8, 16, 24, 32, 48].map((x) => x * MHZ);

/** STM32L4 / G4: RCC at 0x40021000, HSI16, MSI (L4), main PLL with R output. */
async function l4g4(read: Read, family: 'L4' | 'G4'): Promise<ClockGuess> {
  const B = 0x40021000;
  const cfgr = await read(B + 0x08);
  const sws = (cfgr >> 2) & 3;
  const div = hpre((cfgr >> 4) & 0xf);
  const msi = async (): Promise<Src> => {
    const cr = await read(B);
    const range = cr & (1 << 3) ? (cr >> 4) & 0xf : ((await read(B + 0x94)) >> 8) & 0xf;
    return internal(MSI[range] ?? 4 * MHZ, `MSI ${fmt(MSI[range] ?? 4 * MHZ)}`);
  };
  let s: Src;
  let path: string;
  if (sws === 0 && family === 'L4') {
    s = await msi();
    path = s.name;
  } else if (sws === 1) {
    s = internal(16 * MHZ, 'HSI16');
    path = 'HSI16';
  } else if (sws === 2) {
    s = hse(1);
    path = 'HSE';
  } else if (sws === 3) {
    const p = await read(B + 0x0c);
    const srcBits = p & 3;
    const m = family === 'G4' ? ((p >> 4) & 0xf) + 1 : ((p >> 4) & 0x7) + 1;
    const n = (p >> 8) & 0x7f;
    const r = (((p >> 25) & 3) + 1) * 2;
    let from: Src;
    if (srcBits === 3) from = hse(1);
    else if (srcBits === 2) from = internal(16 * MHZ, 'HSI16');
    else if (srcBits === 1 && family === 'L4') from = await msi();
    else return { describe: 'PLL is selected but has no input clock' };
    s = scale(from, n / m / r);
    path = `PLL from ${from.name} (M=${m}, N=${n}, R=${r})`;
  } else {
    return { describe: `Unknown system clock source ${sws}` };
  }
  return result(scale(s, 1 / div), div > 1 ? `${path}, AHB /${div}` : path);
}

/** Reads the RCC of a running target; null when the family's clock tree is not modelled. */
export async function detectHclk(family: Family | undefined, read: Read): Promise<ClockGuess | null> {
  switch (family) {
    case 'F2':
    case 'F4':
    case 'F7':
      return f2f4f7(read);
    case 'F1':
    case 'F3':
      return f1f3(read, family);
    case 'L4':
    case 'G4':
      return l4g4(read, family);
    default:
      return null;
  }
}
