// Copied from DD-SWOV (https://github.com/its-ahsanhabib/DD-SWOV, src/core/commandGen.ts @ 84abcf1, MIT).
// See src/core/swo/README.md before changing it.
/**
 * Debug-server command generator: given an STM32 family, HCLK and target SWO baud, compute the
 * TPIU prescaler and produce ready-to-copy OpenOCD / ST-LINK_gdbserver commands plus the one-time
 * register setup (debugger `mww` writes or a C init snippet) for ITM, DWT exception trace and PC
 * sampling. None of this adds runtime overhead on the target: the hardware streams on its own.
 */

export interface StmFamily {
  id: string;
  label: string;
  core: string;
  openocdCfg: string;
  /** OpenOCD TPIU/SWO object name (0.12+). */
  tpiuName: string;
  /** DBGMCU_CR address and TRACE_IOEN mask, if the family needs the trace pins enabled there. */
  dbgmcuCr?: number;
  traceIoen?: number;
  note?: string;
}

export const FAMILIES: StmFamily[] = [
  { id: 'f1', label: 'STM32F1', core: 'Cortex-M3', openocdCfg: 'target/stm32f1x.cfg', tpiuName: 'stm32f1x.tpiu', dbgmcuCr: 0xe0042004, traceIoen: 0x20 },
  { id: 'f2', label: 'STM32F2', core: 'Cortex-M3', openocdCfg: 'target/stm32f2x.cfg', tpiuName: 'stm32f2x.tpiu', dbgmcuCr: 0xe0042004, traceIoen: 0x20 },
  { id: 'f3', label: 'STM32F3', core: 'Cortex-M4', openocdCfg: 'target/stm32f3x.cfg', tpiuName: 'stm32f3x.tpiu', dbgmcuCr: 0xe0042004, traceIoen: 0x20 },
  { id: 'f4', label: 'STM32F4', core: 'Cortex-M4', openocdCfg: 'target/stm32f4x.cfg', tpiuName: 'stm32f4x.tpiu', dbgmcuCr: 0xe0042004, traceIoen: 0x20 },
  { id: 'f7', label: 'STM32F7', core: 'Cortex-M7', openocdCfg: 'target/stm32f7x.cfg', tpiuName: 'stm32f7x.tpiu', dbgmcuCr: 0xe0042004, traceIoen: 0x20 },
  { id: 'g4', label: 'STM32G4', core: 'Cortex-M4', openocdCfg: 'target/stm32g4x.cfg', tpiuName: 'stm32g4x.tpiu', dbgmcuCr: 0xe0042004, traceIoen: 0x20 },
  { id: 'l4', label: 'STM32L4 / L4+', core: 'Cortex-M4', openocdCfg: 'target/stm32l4x.cfg', tpiuName: 'stm32l4x.tpiu', dbgmcuCr: 0xe0042004, traceIoen: 0x20 },
  { id: 'wb', label: 'STM32WB', core: 'Cortex-M4', openocdCfg: 'target/stm32wbx.cfg', tpiuName: 'stm32wbx.tpiu', dbgmcuCr: 0xe0042004, traceIoen: 0x20 },
  { id: 'l5', label: 'STM32L5', core: 'Cortex-M33', openocdCfg: 'target/stm32l5x.cfg', tpiuName: 'stm32l5x.tpiu', dbgmcuCr: 0xe0044004, traceIoen: 0x20, note: 'Armv8-M: verify DBGMCU_CR trace bits in the reference manual.' },
  { id: 'u5', label: 'STM32U5', core: 'Cortex-M33', openocdCfg: 'target/stm32u5x.cfg', tpiuName: 'stm32u5x.tpiu', dbgmcuCr: 0xe0044004, traceIoen: 0x20, note: 'Armv8-M: verify DBGMCU_CR trace bits in the reference manual.' },
  {
    id: 'h7',
    label: 'STM32H7',
    core: 'Cortex-M7',
    openocdCfg: 'target/stm32h7x.cfg',
    tpiuName: 'stm32h7x.swo',
    dbgmcuCr: 0x5c001004,
    traceIoen: 0x00700000,
    note: 'H7 routes SWO through a separate SWO unit (SWO_CODR at 0x5C003010) clocked from the trace clock domain, which is not always HCLK. Set "trace clock" to the actual TRACECLK (often HCLK / 2 or PLL1 R).',
  },
];

export interface GenInput {
  familyId: string;
  /** Core clock (HCLK) in MHz. */
  hclkMHz: number;
  /** Trace clock in MHz; defaults to HCLK (true for most families with async SWO). */
  traceClkMHz?: number;
  baud: number;
  tcpPort: number;
  formatter: boolean;
  timestamps: boolean;
  /** ITM_TCR.TSPrescale: 0 -> /1, 1 -> /4, 2 -> /16, 3 -> /64 */
  tsPrescale: 0 | 1 | 2 | 3;
  excTrace: boolean;
  pcSampling: boolean;
  pcRateHz: number;
  syncPackets: boolean;
  /** ITM stimulus port enable mask (ITM_TER). */
  portMask: number;
}

export interface GenOutput {
  family: StmFamily;
  traceClkHz: number;
  divider: number;
  prescaler: number;
  actualBaud: number;
  errorPct: number;
  pc: { cyctap: number; postpreset: number; actualHz: number } | null;
  tcr: number;
  dwtCtrl: number;
  ffcr: number;
  openocd: string;
  openocdLegacy: string;
  stlink: string;
  mww: string;
  cSnippet: string;
  /** The register writes behind `mww`, for tools that apply them directly (address, value, comment). */
  regs: [number, number, string][];
  warnings: string[];
}

const hex = (v: number) => '0x' + (v >>> 0).toString(16).toUpperCase().padStart(8, '0');

/** Choose DWT_CTRL CYCTAP/POSTPRESET to get closest to the requested PC sample rate. */
export function pcSampleSettings(cpuHz: number, targetHz: number): { cyctap: number; postpreset: number; actualHz: number } {
  let best = { cyctap: 1, postpreset: 15, actualHz: cpuHz / (1024 * 16) };
  let bestErr = Infinity;
  for (const cyctap of [0, 1]) {
    for (let pp = 0; pp < 16; pp++) {
      const rate = cpuHz / ((cyctap ? 1024 : 64) * (pp + 1));
      const err = Math.abs(Math.log(rate / targetHz));
      if (err < bestErr) {
        bestErr = err;
        best = { cyctap, postpreset: pp, actualHz: rate };
      }
    }
  }
  return best;
}

export function generateCommands(input: GenInput): GenOutput {
  const family = FAMILIES.find((f) => f.id === input.familyId) ?? FAMILIES[3];
  const hclk = Math.round(input.hclkMHz * 1e6);
  const traceClkHz = Math.round((input.traceClkMHz ?? input.hclkMHz) * 1e6);
  const divider = Math.max(1, Math.round(traceClkHz / input.baud));
  const prescaler = divider - 1;
  const actualBaud = traceClkHz / divider;
  const errorPct = (100 * (actualBaud - input.baud)) / input.baud;
  const warnings: string[] = [];
  if (Math.abs(errorPct) > 3) {
    warnings.push(
      `Baud error ${errorPct.toFixed(2)}% exceeds ±3% (closest achievable: ${Math.round(actualBaud)} baud). Pick a baud equal to traceclk / N, e.g. ${Math.round(traceClkHz / (divider + 1))} or ${Math.round(traceClkHz / divider)}.`,
    );
  }
  if (input.baud > 4_000_000) warnings.push('Most ST-LINK probes cap SWO at 2 MHz (V2) or ~24 MHz (V3); higher rates may not be captured.');

  const pc = input.pcSampling ? pcSampleSettings(hclk, input.pcRateHz) : null;
  const bytesPerSec = actualBaud / 10;
  if (pc && pc.actualHz * 5 > bytesPerSec * 0.5) {
    warnings.push(
      `PC sampling at ${Math.round(pc.actualHz)} Hz needs ~${((pc.actualHz * 5) / 1024).toFixed(0)} KB/s — over half the SWO bandwidth (${(bytesPerSec / 1024).toFixed(0)} KB/s). Expect ITM overflows; lower the rate or raise the baud.`,
    );
  }

  const tcr =
    0x1 | // ITMENA
    (input.timestamps ? 0x2 : 0) | // TSENA
    (input.syncPackets ? 0x4 : 0) | // SYNCENA
    (input.excTrace || input.pcSampling ? 0x8 : 0) | // DWTENA (TXENA): forward DWT packets
    ((input.tsPrescale & 3) << 8) |
    (1 << 16); // TraceBusID = 1
  const dwtCtrl =
    0x1 | // CYCCNTENA
    ((pc?.postpreset ?? 0) << 1) |
    ((pc?.cyctap ?? 0) << 9) |
    ((input.syncPackets ? 1 : 0) << 10) | // SYNCTAP = 1 (CYCCNT bit 24)
    (input.pcSampling ? 1 << 12 : 0) |
    (input.excTrace ? 1 << 16 : 0);
  const ffcr = input.formatter ? 0x102 : 0x100;

  const regLines: [number, number, string][] = [
    [0xe000edfc, 0x01000000, 'DEMCR.TRCENA: enable DWT/ITM'],
  ];
  if (family.dbgmcuCr && family.traceIoen) regLines.push([family.dbgmcuCr, family.traceIoen, 'DBGMCU_CR: enable trace pins (async SWO) — read-modify-write in firmware']);
  regLines.push(
    [0xe00400f0, 0x2, 'TPI_SPPR: async NRZ (UART) protocol'],
    [0xe0040010, prescaler, `TPI_ACPR: SWO = ${traceClkHz} / (${prescaler} + 1) = ${Math.round(actualBaud)} baud`],
    [0xe0040304, ffcr, input.formatter ? 'TPI_FFCR: formatter ON (enable TPIU deformatter in the viewer)' : 'TPI_FFCR: formatter bypass'],
    [0xe0000fb0, 0xc5acce55, 'ITM_LAR: unlock'],
    [0xe0000e80, tcr, 'ITM_TCR'],
    [0xe0000e40, 0x0, 'ITM_TPR: allow unprivileged access to all ports'],
    [0xe0000e00, input.portMask >>> 0, 'ITM_TER: stimulus port enable mask'],
    [0xe0001000, dwtCtrl, 'DWT_CTRL' + (input.excTrace ? ' +EXCTRCENA' : '') + (pc ? ` +PCSAMPLENA (~${Math.round(pc.actualHz)} Hz)` : '')],
  );
  const mww = regLines.map(([a, v, c]) => `mww ${hex(a)} ${hex(v)}  ;# ${c}`).join('\n');

  const dwtWrites = regLines.filter(([a]) => a === 0xe000edfc || a === 0xe0000fb0 || a === 0xe0000e80 || a === 0xe0000e00 || a === 0xe0001000);
  const openocd = [
    `openocd -f interface/stlink.cfg -f ${family.openocdCfg} \\`,
    `  -c "init" \\`,
    `  -c "${family.tpiuName} configure -protocol uart -output :${input.tcpPort} -traceclk ${traceClkHz} -pin-freq ${input.baud} -formatter ${input.formatter ? 1 : 0}" \\`,
    `  -c "${family.tpiuName} enable" \\`,
    `  -c "itm ports on" \\`,
    ...dwtWrites.map(([a, v]) => `  -c "mww ${hex(a)} ${hex(v)}" \\`),
    `  -c "resume"`,
  ].join('\n');

  const openocdLegacy = [
    `openocd -f interface/stlink.cfg -f ${family.openocdCfg} \\`,
    `  -c "init" \\`,
    `  -c "tpiu config internal :${input.tcpPort} uart ${input.formatter ? 'on' : 'off'} ${traceClkHz} ${input.baud}" \\`,
    `  -c "itm ports on" \\`,
    ...dwtWrites.map(([a, v]) => `  -c "mww ${hex(a)} ${hex(v)}" \\`),
    `  -c "resume"`,
  ].join('\n');

  const stlink = [
    `ST-LINK_gdbserver -p 61234 -d -s -m 0 -k \\`,
    `  -cp "<STM32CubeProgrammer>/bin" \\`,
    `  -a ${hclk} \\`,
    `  -b ${divider} \\`,
    `  -z ${input.tcpPort}`,
    ``,
    `# -a: CPU clock (Hz)   -b: SWO clock divider (SWO = ${hclk} / ${divider} = ${Math.round(hclk / divider)} Hz)   -z: SWO TCP port`,
    `# The gdbserver programs TPIU/ITM; enable DWT exception trace / PC sampling with the`,
    `# register writes below (GDB "monitor"/"set *(uint32_t*)ADDR = VAL", or the C snippet).`,
  ].join('\n');

  const pad = (s: string) => s.padEnd(34);
  const c: string[] = [
    '/* One-time SWO / ITM / DWT setup: runs once at boot, zero runtime overhead. */',
    '#include "stm32xxxx.h"  /* your device header (CMSIS core_cmX.h) */',
    '',
    'void swo_trace_init(void)',
    '{',
    `  ${pad('CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk;')}/* enable DWT + ITM */`,
  ];
  if (family.dbgmcuCr && family.traceIoen) c.push(`  ${pad(`*(volatile uint32_t *)${hex(family.dbgmcuCr)} |= ${hex(family.traceIoen)}u;`)}/* DBGMCU_CR trace pins */`);
  c.push(
    `  ${pad('TPI->CSPSR = 1u;')}/* port width 1 */`,
    `  ${pad('TPI->SPPR = 2u;')}/* NRZ / UART */`,
    `  ${pad(`TPI->ACPR = ${prescaler}u;`)}/* ${Math.round(actualBaud)} baud */`,
    `  ${pad(`TPI->FFCR = ${hex(ffcr)}u;`)}/* formatter ${input.formatter ? 'on' : 'bypass'} */`,
    `  ${pad('ITM->LAR = 0xC5ACCE55u;')}/* unlock */`,
    `  ${pad(`ITM->TCR = ${hex(tcr)}u;`)}`,
    `  ${pad('ITM->TPR = 0u;')}`,
    `  ${pad(`ITM->TER = ${hex(input.portMask)}u;`)}`,
    `  ${pad(`DWT->CTRL = ${hex(dwtCtrl)}u;`)}/* exception trace / PC sampling */`,
    '}',
    '',
    '/* printf -> ITM port 0 (newlib) */',
    'int _write(int fd, char *p, int n) { (void)fd; for (int i = 0; i < n; i++) ITM_SendChar(p[i]); return n; }',
    '',
    '/* Plot a float on ITM port N (configure the port as float32 in the viewer) */',
    'static inline void itm_f32(uint32_t port, float v)',
    '{',
    '  union { float f; uint32_t u; } c = { v };',
    '  if ((ITM->TCR & ITM_TCR_ITMENA_Msk) && (ITM->TER & (1u << port))) {',
    '    while (ITM->PORT[port].u32 == 0u) { }',
    '    ITM->PORT[port].u32 = c.u;',
    '  }',
    '}',
  );
  if (family.note) warnings.push(family.note);

  return {
    family,
    traceClkHz,
    divider,
    prescaler,
    actualBaud,
    errorPct,
    pc,
    tcr,
    dwtCtrl,
    ffcr,
    openocd,
    openocdLegacy,
    stlink,
    mww,
    cSnippet: c.join('\n'),
    regs: regLines,
    warnings,
  };
}
