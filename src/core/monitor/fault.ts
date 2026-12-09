/**
 * Cortex-M fault decoder for printed fault dumps: finds the registers a fault handler printed
 * (PC, LR, CFSR, HFSR, BFAR …), explains the fault status bits and points at likely causes.
 * Addresses are turned into `function+offset` with the firmware's ELF symbols.
 */
import { stripAnsi } from '../swo/ansi';
import type { SymbolTable } from '../swo/elfParser';

/** A line that starts a fault dump. */
export const FAULT_TRIGGER = /\b(hard ?fault|bus ?fault|usage ?fault|mem ?manage(?: ?fault)?|fault[ _]handler|CFSR)\b/i;

const REG_NAMES = 'R1[0-2]|R[0-9]|SP|MSP|PSP|LR|PC|X?PSR|CFSR|HFSR|MMFAR|MMAR|BFAR|AFSR|DFSR|SHCSR|EXC_RETURN';
// Hex needs a 0x prefix or exactly 8 digits, so decimal numbers are never mistaken for registers.
const REG_RE = new RegExp(String.raw`\b(${REG_NAMES})\b\s*[=:]?\s*(0[xX][0-9a-fA-F]{1,8}|[0-9a-fA-F]{8})\b`, 'gi');
const ADDR_RE = /\b0[xX]([0-9a-fA-F]{8})\b/g;
const HEXISH = /0[xX][0-9a-fA-F]+|\b[0-9a-fA-F]{8}\b/;

export type Regs = Record<string, number>;

/** Registers named in some text. XPSR is filed as PSR and MMAR as MMFAR; the first value of a name wins. */
export function parseRegisters(text: string, into: Regs = {}): Regs {
  for (const m of stripAnsi(text).matchAll(REG_RE)) {
    let name = m[1].toUpperCase();
    if (name === 'XPSR') name = 'PSR';
    if (name === 'MMAR') name = 'MMFAR';
    if (!(name in into)) into[name] = parseInt(m[2].replace(/^0x/i, ''), 16) >>> 0;
  }
  return into;
}

const CFSR_BITS: [number, string, string][] = [
  [0, 'IACCVIOL', 'Instruction access violation: code ran from a region the MPU forbids, or an execute-never area'],
  [1, 'DACCVIOL', 'Data access violation: a load or store hit a region the MPU forbids'],
  [3, 'MUNSTKERR', 'MemManage fault while unstacking on exception return'],
  [4, 'MSTKERR', 'MemManage fault while stacking on exception entry (stack outside allowed memory)'],
  [5, 'MLSPERR', 'MemManage fault during lazy FPU state saving'],
  [7, 'MMARVALID', 'MMFAR holds the faulting data address'],
  [8, 'IBUSERR', 'Instruction bus error: fetching an instruction failed (bad jump, or code in a disabled memory)'],
  [9, 'PRECISERR', 'Precise data bus error: the instruction at PC accessed an invalid address (see BFAR)'],
  [10, 'IMPRECISERR', 'Imprecise data bus error: a buffered write failed; the culprit ran a few instructions before PC'],
  [11, 'UNSTKERR', 'Bus fault while unstacking on exception return'],
  [12, 'STKERR', 'Bus fault while stacking on exception entry (stack pointer outside RAM, often a stack overflow)'],
  [13, 'LSPERR', 'Bus fault during lazy FPU state saving'],
  [15, 'BFARVALID', 'BFAR holds the faulting data address'],
  [16, 'UNDEFINSTR', 'Undefined instruction: the CPU executed data or corrupted code'],
  [17, 'INVSTATE', 'Invalid state: a branch to an address without the Thumb bit (often a NULL or corrupted function pointer)'],
  [18, 'INVPC', 'Invalid PC load on exception return (corrupted EXC_RETURN or stack)'],
  [19, 'NOCP', 'No coprocessor: FPU instruction while the FPU is off (enable it in SCB->CPACR)'],
  [20, 'STKOF', 'Stack overflow detected by the stack limit register'],
  [24, 'UNALIGNED', 'Unaligned access with UNALIGN_TRP set, or an unaligned LDM/STM/LDRD'],
  [25, 'DIVBYZERO', 'Integer division by zero with DIV_0_TRP set'],
];

const HFSR_BITS: [number, string, string][] = [
  [1, 'VECTTBL', 'Vector table read failed on exception entry (bad VTOR or vector table)'],
  [30, 'FORCED', 'A configurable fault escalated to HardFault (its handler is disabled or it faulted itself): see CFSR'],
  [31, 'DEBUGEVT', 'Debug event while no debugger was attached (e.g. a BKPT instruction)'],
];

export interface FaultBit {
  name: string;
  meaning: string;
}

const bits = (table: [number, string, string][], v: number): FaultBit[] =>
  table.filter(([b]) => (v >>> b) & 1).map(([, name, meaning]) => ({ name, meaning }));

export const decodeCfsr = (v: number) => bits(CFSR_BITS, v);
export const decodeHfsr = (v: number) => bits(HFSR_BITS, v);

/** What an EXC_RETURN value in LR says about the interrupted code. */
export function excReturn(lr: number): string | null {
  if ((lr >>> 0) < 0xffffff00) return null;
  const thread = lr & 0x8 ? 'Thread mode' : 'Handler mode (inside another interrupt)';
  const stack = lr & 0x4 ? 'PSP (task stack)' : 'MSP (main stack)';
  const fpu = lr & 0x10 ? '' : ', with FPU context';
  return `EXC_RETURN: fault happened in ${thread}, registers on ${stack}${fpu}`;
}

export interface FaultReport {
  /** Host time of the first line. */
  at: number;
  /** "HardFault", "BusFault" … from the trigger line, or "Fault". */
  kind: string;
  lines: string[];
  regs: Regs;
  cfsr: FaultBit[];
  hfsr: FaultBit[];
  /** Other 32-bit addresses in the dump (stack words, backtrace), in order, without duplicates. */
  addresses: number[];
  hints: string[];
}

const KIND_NAMES: [RegExp, string][] = [
  [/hard ?fault/i, 'HardFault'],
  [/bus ?fault/i, 'BusFault'],
  [/usage ?fault/i, 'UsageFault'],
  [/mem ?manage/i, 'MemManage fault'],
];

const RAM = (a: number) => a >= 0x20000000 && a < 0x40000000;
const hex = (a: number) => '0x' + (a >>> 0).toString(16).padStart(8, '0');

/** Builds the report from the dump lines. `symbols` adds names to the hints. */
export function analyseFault(lines: string[], at: number, symbols?: SymbolTable | null): FaultReport {
  const regs: Regs = {};
  const addresses: number[] = [];
  let kind = 'Fault';
  for (const raw of lines) {
    const line = stripAnsi(raw);
    if (kind === 'Fault') for (const [re, k] of KIND_NAMES) if (re.test(line)) kind = k;
    parseRegisters(line, regs);
    for (const m of line.matchAll(ADDR_RE)) {
      const a = parseInt(m[1], 16) >>> 0;
      if (!addresses.includes(a)) addresses.push(a);
    }
  }
  const regValues = new Set(Object.values(regs));
  const others = addresses.filter((a) => !regValues.has(a));
  const cfsr = regs.CFSR !== undefined ? decodeCfsr(regs.CFSR) : [];
  const hfsr = regs.HFSR !== undefined ? decodeHfsr(regs.HFSR) : [];
  const has = (n: string) => cfsr.some((b) => b.name === n) || hfsr.some((b) => b.name === n);
  const name = (a: number) => (symbols?.describe(a) ? ` (${symbols.describe(a)})` : '');
  const hints: string[] = [];
  const { PC: pc, LR: lr, SP: sp, BFAR: bfar, MMFAR: mmfar } = regs;

  if (pc !== undefined) {
    if (pc === 0) hints.push('PC is 0: something called a NULL function pointer.');
    else if (pc >= 0xfffffff0) hints.push('PC holds an EXC_RETURN value: the stack frame was read from the wrong place or is corrupted.');
    else if (RAM(pc)) hints.push(`PC ${hex(pc)} is in RAM: code jumped to data, usually a corrupted function pointer or return address.`);
    else hints.push(`The fault happened at PC ${hex(pc)}${name(pc)}${has('IMPRECISERR') ? ' (imprecise: look a few instructions earlier)' : ''}.`);
  }
  if (lr !== undefined) {
    const er = excReturn(lr);
    if (er) hints.push(er + '.');
    else hints.push(`Called from LR ${hex(lr)}${name(lr)}.`);
  }
  if (has('BFARVALID') && bfar !== undefined) hints.push(`Bad data address (BFAR) ${hex(bfar)}${name(bfar)}${bfar < 0x100 ? ': looks like a NULL pointer plus a field offset' : ''}.`);
  if (has('MMARVALID') && mmfar !== undefined) hints.push(`Bad data address (MMFAR) ${hex(mmfar)}${name(mmfar)}${mmfar < 0x100 ? ': looks like a NULL pointer plus a field offset' : ''}.`);
  if (has('STKERR') || has('MSTKERR') || has('STKOF')) hints.push(`Stacking failed: probably a stack overflow${sp !== undefined ? ` (SP ${hex(sp)})` : ''}. Make the task or main stack bigger.`);
  if (has('INVSTATE')) hints.push('Check function pointers and callbacks that may not have been set, and that called addresses are odd (Thumb).');
  if (has('NOCP')) hints.push('Enable the FPU early in SystemInit (SCB->CPACR |= 0xF << 20) or build without hardware float.');
  if (has('FORCED') && !cfsr.length) hints.push('HFSR.FORCED is set but no CFSR was printed: print SCB->CFSR in the fault handler to see the real cause.');
  if (has('VECTTBL')) hints.push('Check SCB->VTOR and that the vector table has a handler for every enabled interrupt.');
  if (!Object.keys(regs).length) hints.push('No registers were printed. Make the fault handler print the stacked PC and LR, CFSR, HFSR, BFAR and MMFAR.');
  return { at, kind, lines, regs, cfsr, hfsr, addresses: others, hints };
}

/**
 * Watches log lines for a fault dump: a trigger line starts a dump, and the lines that follow
 * within `gapMs` of each other (up to `maxLines`) belong to it. `onReport` gets the dump each time it grows.
 */
export class FaultCollector {
  private cur: { at: number; lastAt: number; lines: string[]; quiet: number } | null = null;

  constructor(
    private readonly onReport: (lines: string[], at: number) => void,
    private readonly gapMs = 1000,
    private readonly maxLines = 60,
  ) {}

  line(text: string, at: number): void {
    const c = this.cur;
    // Two lines in a row without a hex number: the handler is done, normal logging goes on.
    const quiet = c && !HEXISH.test(text) && !FAULT_TRIGGER.test(stripAnsi(text)) ? c.quiet + 1 : 0;
    if (c && at - c.lastAt <= this.gapMs && c.lines.length < this.maxLines && quiet < 2) {
      c.quiet = quiet;
      c.lines.push(text);
      c.lastAt = at;
      this.onReport([...c.lines], c.at);
      return;
    }
    this.cur = null;
    if (FAULT_TRIGGER.test(stripAnsi(text))) {
      this.cur = { at, lastAt: at, lines: [text], quiet: 0 };
      this.onReport([text], at);
    }
  }

  reset(): void {
    this.cur = null;
  }
}
