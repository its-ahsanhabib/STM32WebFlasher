import { FlasherError } from '../util/errors';
import { Family } from './devices';

/**
 * Option-byte model. Each supported family is described as a set of named registers
 * (the values the hardware stores) and the fields inside them. Reading and writing the
 * registers is the job of the interface (ST-LINK, UART); this module only decodes,
 * edits and checks values.
 *
 * Fields that are not listed here are never changed: a write always starts from the
 * value that was read and only touches the bits of edited fields.
 */

export type ObSpecId = 'f0f3' | 'f1' | 'f2f4' | 'f7' | 'g0' | 'g4' | 'l4';
export type ObGroup = 'Protection' | 'Reset and watchdog' | 'Boot' | 'Power' | 'Memory' | 'User data';
/** Register name → value. */
export type ObValues = Record<string, number>;

export interface ObField {
  key: string;
  label: string;
  reg: string;
  shift: number;
  width: number;
  group: ObGroup;
  kind: 'bool' | 'enum' | 'hex';
  /** Meaning of the bit when set / clear (bool fields). */
  set?: string;
  clear?: string;
  options?: { value: number; label: string }[];
  help?: string;
}

export interface ObSpec {
  id: ObSpecId;
  title: string;
  regs: string[];
  /** The readout protection field. */
  rdp: ObField;
  /** RDP values written for each level. Level 2 is listed so it can be shown, never written. */
  rdpValues: { 0: number; 1: number; 2?: number };
  fields: ObField[];
}

/** Option bytes in system memory, F0/F1/F3: eight half-words, each [value, ~value]. */
export const OB_MEM_F0F1F3 = 0x1fff_f800;
const MEM_REGS = ['RDP', 'USER', 'DATA0', 'DATA1', 'WRP0', 'WRP1', 'WRP2', 'WRP3'];

const bool = (
  key: string, reg: string, shift: number, group: ObGroup, set: string, clear: string, help?: string,
): ObField => ({ key, label: key, reg, shift, width: 1, group, kind: 'bool', set, clear, help });
const hex = (key: string, reg: string, shift: number, width: number, group: ObGroup, help: string): ObField => ({
  key, label: key, reg, shift, width, group, kind: 'hex', help,
});
const rdpField = (reg: string, shift: number, options: { value: number; label: string }[]): ObField => ({
  key: 'RDP', label: 'Readout protection', reg, shift, width: 8, group: 'Protection', kind: 'enum', options,
});

const RDP_AA = [
  { value: 0xaa, label: 'Level 0 — no protection' },
  { value: 0xbb, label: 'Level 1 — debug and bootloader cannot read flash' },
  { value: 0xcc, label: 'Level 2 — permanent, chip can never be debugged again' },
];

const WDG_SW = (reg: string, shift: number) =>
  bool('WDG_SW', reg, shift, 'Reset and watchdog', 'Watchdog started by software', 'Watchdog always on (hardware)');
const IWDG_SW = (reg: string, shift: number) =>
  bool('IWDG_SW', reg, shift, 'Reset and watchdog', 'Independent watchdog started by software', 'Independent watchdog always on (hardware)');
const WWDG_SW = (reg: string, shift: number) =>
  bool('WWDG_SW', reg, shift, 'Reset and watchdog', 'Window watchdog started by software', 'Window watchdog always on (hardware)');
const IWDG_STOP = (reg: string, shift: number) =>
  bool('IWDG_STOP', reg, shift, 'Reset and watchdog', 'Independent watchdog runs in Stop mode', 'Independent watchdog frozen in Stop mode');
const IWDG_STDBY = (reg: string, shift: number) =>
  bool('IWDG_STDBY', reg, shift, 'Reset and watchdog', 'Independent watchdog runs in Standby', 'Independent watchdog frozen in Standby');
const RST = (name: 'STOP' | 'STDBY' | 'SHDW', reg: string, shift: number) => {
  const mode = { STOP: 'Stop', STDBY: 'Standby', SHDW: 'Shutdown' }[name];
  return bool(`nRST_${name}`, reg, shift, 'Reset and watchdog', `No reset when entering ${mode} mode`, `Reset when entering ${mode} mode`);
};
const BOOT = (key: string, reg: string, shift: number, set: string, clear: string) =>
  bool(key, reg, shift, 'Boot', set, clear, 'Changes which memory the chip starts from. A wrong value can stop the bootloader from starting with the BOOT0 pin.');
const DATA = (reg: string) => hex(reg, reg, 0, 8, 'User data', 'Free byte for the application');

const BOR_F2F4F7: ObField = {
  key: 'BOR_LEV', label: 'BOR_LEV', reg: 'OPTCR', shift: 2, width: 2, group: 'Power', kind: 'enum',
  options: [
    { value: 3, label: 'Off (power-on reset only)' },
    { value: 2, label: 'Level 1 (about 2.1 V)' },
    { value: 1, label: 'Level 2 (about 2.4 V)' },
    { value: 0, label: 'Level 3 (about 2.7 V)' },
  ],
  help: 'Brown-out reset threshold',
};
const BOR_G4L4: ObField = {
  key: 'BOR_LEV', label: 'BOR_LEV', reg: 'OPTR', shift: 8, width: 3, group: 'Power', kind: 'enum',
  options: [
    { value: 0, label: 'Level 0 (about 1.7 V)' },
    { value: 1, label: 'Level 1 (about 2.0 V)' },
    { value: 2, label: 'Level 2 (about 2.2 V)' },
    { value: 3, label: 'Level 3 (about 2.5 V)' },
    { value: 4, label: 'Level 4 (about 2.8 V)' },
  ],
  help: 'Brown-out reset threshold',
};
const NRST_MODE = (shift: number): ObField => ({
  key: 'NRST_MODE', label: 'NRST_MODE', reg: 'OPTR', shift, width: 2, group: 'Reset and watchdog', kind: 'enum',
  options: [
    { value: 3, label: 'Bidirectional reset (default)' },
    { value: 1, label: 'Reset input only' },
    { value: 2, label: 'GPIO — NRST pin no longer resets the chip' },
  ],
  help: 'Function of the NRST pin. As GPIO, connecting under reset is no longer possible.',
});

const SPECS: Record<ObSpecId, ObSpec> = {
  f1: {
    id: 'f1',
    title: 'STM32F1',
    regs: MEM_REGS,
    rdp: rdpField('RDP', 0, [
      { value: 0xa5, label: 'Level 0 — no protection' },
      { value: 0x00, label: 'Level 1 — debug and bootloader cannot read flash' },
    ]),
    rdpValues: { 0: 0xa5, 1: 0x00 },
    fields: [
      WDG_SW('USER', 0),
      RST('STOP', 'USER', 1),
      RST('STDBY', 'USER', 2),
      DATA('DATA0'),
      DATA('DATA1'),
      ...[0, 1, 2, 3].map((i) =>
        hex(`WRP${i}`, `WRP${i}`, 0, 8, 'Protection', 'Write protection: a 0 bit protects its group of pages'),
      ),
    ],
  },
  f0f3: {
    id: 'f0f3',
    title: 'STM32F0 / F3',
    regs: MEM_REGS,
    rdp: rdpField('RDP', 0, RDP_AA),
    rdpValues: { 0: 0xaa, 1: 0xbb, 2: 0xcc },
    fields: [
      WDG_SW('USER', 0),
      RST('STOP', 'USER', 1),
      RST('STDBY', 'USER', 2),
      BOOT('nBOOT1', 'USER', 4, 'BOOT0 high starts system memory (bootloader)', 'BOOT0 high starts SRAM'),
      bool('VDDA_MONITOR', 'USER', 5, 'Power', 'VDDA supervisor on', 'VDDA supervisor off'),
      bool('RAM_PARITY', 'USER', 6, 'Memory', 'SRAM parity check off', 'SRAM parity check on'),
      DATA('DATA0'),
      DATA('DATA1'),
      ...[0, 1, 2, 3].map((i) =>
        hex(`WRP${i}`, `WRP${i}`, 0, 8, 'Protection', 'Write protection: a 0 bit protects its group of pages'),
      ),
    ],
  },
  f2f4: {
    id: 'f2f4',
    title: 'STM32F2 / F4',
    regs: ['OPTCR'],
    rdp: rdpField('OPTCR', 8, RDP_AA),
    rdpValues: { 0: 0xaa, 1: 0xbb, 2: 0xcc },
    fields: [
      BOR_F2F4F7,
      WDG_SW('OPTCR', 5),
      RST('STOP', 'OPTCR', 6),
      RST('STDBY', 'OPTCR', 7),
      hex('nWRP', 'OPTCR', 16, 12, 'Protection', 'Write protection: bit n = sector n, 0 = protected'),
    ],
  },
  f7: {
    id: 'f7',
    title: 'STM32F7',
    regs: ['OPTCR'],
    rdp: rdpField('OPTCR', 8, RDP_AA),
    rdpValues: { 0: 0xaa, 1: 0xbb, 2: 0xcc },
    fields: [
      { ...BOR_F2F4F7 },
      WWDG_SW('OPTCR', 4),
      IWDG_SW('OPTCR', 5),
      RST('STOP', 'OPTCR', 6),
      RST('STDBY', 'OPTCR', 7),
      IWDG_STDBY('OPTCR', 30),
      IWDG_STOP('OPTCR', 31),
      hex('nWRP', 'OPTCR', 16, 8, 'Protection', 'Write protection: bit n = sector n, 0 = protected'),
    ],
  },
  g0: {
    id: 'g0',
    title: 'STM32G0',
    regs: ['OPTR'],
    rdp: rdpField('OPTR', 0, RDP_AA),
    rdpValues: { 0: 0xaa, 1: 0xbb, 2: 0xcc },
    fields: [
      bool('BOR_EN', 'OPTR', 8, 'Power', 'Brown-out reset on', 'Brown-out reset off'),
      RST('STOP', 'OPTR', 13),
      RST('STDBY', 'OPTR', 14),
      RST('SHDW', 'OPTR', 15),
      IWDG_SW('OPTR', 16),
      IWDG_STOP('OPTR', 17),
      IWDG_STDBY('OPTR', 18),
      WWDG_SW('OPTR', 19),
      bool('RAM_PARITY_CHECK', 'OPTR', 22, 'Memory', 'SRAM parity check off', 'SRAM parity check on'),
      BOOT('nBOOT_SEL', 'OPTR', 24, 'Boot mode set by the nBOOT0 option bit (BOOT0 pin ignored)', 'Boot mode set by the BOOT0 pin'),
      BOOT('nBOOT1', 'OPTR', 25, 'Boot from system memory when BOOT0 is high', 'Boot from SRAM when BOOT0 is high'),
      BOOT('nBOOT0', 'OPTR', 26, 'BOOT0 = 0 when nBOOT_SEL is set (start from flash)', 'BOOT0 = 1 when nBOOT_SEL is set'),
      NRST_MODE(27),
    ],
  },
  g4: {
    id: 'g4',
    title: 'STM32G4',
    regs: ['OPTR'],
    rdp: rdpField('OPTR', 0, RDP_AA),
    rdpValues: { 0: 0xaa, 1: 0xbb, 2: 0xcc },
    fields: [
      BOR_G4L4,
      RST('STOP', 'OPTR', 12),
      RST('STDBY', 'OPTR', 13),
      RST('SHDW', 'OPTR', 14),
      IWDG_SW('OPTR', 16),
      IWDG_STOP('OPTR', 17),
      IWDG_STDBY('OPTR', 18),
      WWDG_SW('OPTR', 19),
      BOOT('nBOOT1', 'OPTR', 23, 'Boot from system memory when BOOT0 is high', 'Boot from SRAM when BOOT0 is high'),
      bool('SRAM_PE', 'OPTR', 24, 'Memory', 'SRAM parity check off', 'SRAM parity check on'),
      BOOT('nSWBOOT0', 'OPTR', 26, 'BOOT0 taken from the PB8 pin', 'BOOT0 taken from the nBOOT0 option bit'),
      BOOT('nBOOT0', 'OPTR', 27, 'BOOT0 = 0 when nSWBOOT0 is clear (start from flash)', 'BOOT0 = 1 when nSWBOOT0 is clear'),
      NRST_MODE(28),
    ],
  },
  l4: {
    id: 'l4',
    title: 'STM32L4',
    regs: ['OPTR'],
    rdp: rdpField('OPTR', 0, RDP_AA),
    rdpValues: { 0: 0xaa, 1: 0xbb, 2: 0xcc },
    fields: [
      BOR_G4L4,
      RST('STOP', 'OPTR', 12),
      RST('STDBY', 'OPTR', 13),
      RST('SHDW', 'OPTR', 14),
      IWDG_SW('OPTR', 16),
      IWDG_STOP('OPTR', 17),
      IWDG_STDBY('OPTR', 18),
      WWDG_SW('OPTR', 19),
      BOOT('nBOOT1', 'OPTR', 23, 'Boot from system memory when BOOT0 is high', 'Boot from SRAM when BOOT0 is high'),
      bool('SRAM2_PE', 'OPTR', 24, 'Memory', 'SRAM2 parity check off', 'SRAM2 parity check on'),
      bool('SRAM2_RST', 'OPTR', 25, 'Memory', 'SRAM2 kept on system reset', 'SRAM2 erased on system reset'),
      BOOT('nSWBOOT0', 'OPTR', 26, 'BOOT0 taken from the BOOT0 pin', 'BOOT0 taken from the nBOOT0 option bit'),
      BOOT('nBOOT0', 'OPTR', 27, 'BOOT0 = 0 when nSWBOOT0 is clear (start from flash)', 'BOOT0 = 1 when nSWBOOT0 is clear'),
    ],
  },
};

/** The option-byte description for a family, or null when not supported yet. */
export function obSpecFor(family: Family | undefined): ObSpec | null {
  switch (family) {
    case 'F0':
    case 'F3':
      return SPECS.f0f3;
    case 'F1':
      return SPECS.f1;
    case 'F2':
    case 'F4':
      return SPECS.f2f4;
    case 'F7':
      return SPECS.f7;
    case 'G0':
      return SPECS.g0;
    case 'G4':
      return SPECS.g4;
    case 'L4':
      return SPECS.l4;
    default:
      return null;
  }
}

const mask = (f: ObField) => (f.width >= 32 ? 0xffffffff : (1 << f.width) - 1);

export function getField(v: ObValues, f: ObField): number {
  return ((v[f.reg] ?? 0) >>> f.shift) & mask(f);
}

/** Returns a copy of `v` with field `f` set to `x`. */
export function setField(v: ObValues, f: ObField, x: number): ObValues {
  const m = mask(f);
  if (x < 0 || x > m || !Number.isInteger(x)) throw new FlasherError(`${f.key}: value ${x} does not fit in ${f.width} bit(s)`);
  const cur = v[f.reg] ?? 0;
  return { ...v, [f.reg]: ((cur & ~(m << f.shift)) | (x << f.shift)) >>> 0 };
}

export function rdpLevel(spec: ObSpec, v: ObValues): 0 | 1 | 2 {
  const r = getField(v, spec.rdp);
  if (r === spec.rdpValues[0]) return 0;
  if (spec.rdpValues[2] !== undefined && r === spec.rdpValues[2]) return 2;
  return 1;
}

/**
 * Decodes the 16 option bytes of F0/F1/F3 ([value, ~value] pairs). A pair whose
 * complement does not match is reported; the hardware then treats that byte as 0xFF.
 */
export function decodeObMem(bytes: Uint8Array): { values: ObValues; badComplement: string[] } {
  if (bytes.length < 16) throw new FlasherError('Option bytes: expected 16 bytes');
  const values: ObValues = {};
  const badComplement: string[] = [];
  MEM_REGS.forEach((name, i) => {
    const lo = bytes[2 * i];
    const hi = bytes[2 * i + 1];
    values[name] = lo;
    if ((lo ^ hi) !== 0xff) badComplement.push(name);
  });
  return { values, badComplement };
}

/** Encodes F0/F1/F3 option bytes as stored: each byte followed by its complement. */
export function encodeObMem(v: ObValues): Uint8Array {
  const out = new Uint8Array(16);
  MEM_REGS.forEach((name, i) => {
    const b = v[name];
    if (b === undefined || b < 0 || b > 0xff) throw new FlasherError(`Option byte ${name} missing or out of range`);
    out[2 * i] = b;
    out[2 * i + 1] = ~b & 0xff;
  });
  return out;
}

export interface ObChange {
  field: ObField;
  from: number;
  to: number;
}

export interface ObPlan {
  changes: ObChange[];
  warnings: string[];
  errors: string[];
}

/** Lists what a write would change and refuses anything unsafe. */
export function planObWrite(spec: ObSpec, before: ObValues, after: ObValues): ObPlan {
  const changes: ObChange[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  for (const f of [spec.rdp, ...spec.fields]) {
    const from = getField(before, f);
    const to = getField(after, f);
    if (from !== to) changes.push({ field: f, from, to });
    if (f.kind === 'enum' && from !== to && !f.options!.some((o) => o.value === to)) {
      errors.push(`${f.key}: 0x${to.toString(16)} is not an allowed value`);
    }
  }
  for (const r of spec.regs) {
    const known = [spec.rdp, ...spec.fields].filter((f) => f.reg === r).reduce((m, f) => m | (mask(f) << f.shift), 0);
    if (((before[r] ^ after[r]) & ~known) >>> 0) errors.push(`${r}: bits outside the known fields would change`);
  }

  const lvBefore = rdpLevel(spec, before);
  const rdpTo = getField(after, spec.rdp);
  const lvAfter = rdpLevel(spec, after);
  if (lvAfter === 2) {
    errors.push('RDP level 2 is permanent and disables debug for good. This tool never sets it.');
  } else if (getField(before, spec.rdp) !== rdpTo && rdpTo !== spec.rdpValues[0] && rdpTo !== spec.rdpValues[1]) {
    errors.push(`RDP 0x${rdpTo.toString(16)} is not a standard value`);
  }
  if (lvBefore === 1 && lvAfter === 0) {
    warnings.push('Lowering readout protection to level 0 MASS-ERASES the whole flash.');
  }
  if (lvBefore === 0 && lvAfter === 1) {
    warnings.push('Level 1 blocks reading the flash by debugger or bootloader. Going back to level 0 erases the flash.');
  }
  if (changes.some((c) => c.field.group === 'Boot')) {
    warnings.push('Boot configuration changes. Check that you can still enter the bootloader or reach the chip over SWD.');
  }
  // WRP bits are active low: a bit going 1 → 0 protects more flash.
  if (changes.some((c) => /WRP/.test(c.field.key) && (c.from & ~c.to) !== 0)) {
    warnings.push('Write protection is being enabled on some flash; those pages cannot be erased or programmed until it is removed.');
  }
  if (changes.some((c) => c.field.key === 'NRST_MODE' && c.to === 2)) {
    warnings.push('NRST as GPIO: the reset pin no longer resets the chip.');
  }
  if (!changes.length) errors.push('Nothing to change');
  return { changes, warnings, errors };
}

/** How the target behaves after an option-byte write. */
export type ObWriteResult =
  /** The target reset and the interface reconnected by itself. */
  | 'reconnected'
  /** The target reset and the connection is gone; reconnect to continue. */
  | 'disconnected'
  /** Written; the new values apply after the next reset or power cycle. */
  | 'pending';

/** Option-byte access offered by a connected programmer. */
export interface OptionBytesAccess {
  spec: ObSpec;
  read(): Promise<ObValues>;
  write(values: ObValues): Promise<ObWriteResult>;
}
