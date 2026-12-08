import { f4Layout, f7LargeLayout, f7SmallLayout, FlashGeometry, h7Layout, uniform } from './geometry';

export type Family =
  | 'C0' | 'F0' | 'F1' | 'F2' | 'F3' | 'F4' | 'F7' | 'G0' | 'G4' | 'H7'
  | 'L0' | 'L1' | 'L4' | 'L5' | 'U5' | 'WB' | 'WL';

export interface DeviceInfo {
  /** Product ID from the bootloader Get ID command / low 12 bits of DBGMCU_IDCODE. */
  pid: number;
  name: string;
  family: Family;
  /** Address of the factory-programmed flash size register (KB, 16-bit). */
  flashSizeReg: number;
  /** Flash size assumed when the register can't be read. */
  defaultFlashKB: number;
  /** Builds the sector map for a given flash size in bytes. */
  layout: (bytes: number) => FlashGeometry;
}

const K = 1024;
/** Uniform pages of `kb` kilobytes. */
const pages = (kb: number) => (bytes: number) => uniform(bytes, kb * K);

// Flash size registers per family (RM "Device electronic signature" chapter)
const FSZ = {
  F0: 0x1fff_f7cc, F1: 0x1fff_f7e0, F3: 0x1fff_f7cc, F4: 0x1fff_7a22,
  F7L: 0x1ff0_f442, F7S: 0x1ff0_7a22, G: 0x1fff_75e0, H7: 0x1ff1_e880,
  L0: 0x1ff8_007c, L1A: 0x1ff8_004c, L1B: 0x1ff8_00cc, L5: 0x0bfa_05e0, U5: 0x0bfa_07a0, C0: 0x1fff_75a0,
};

const d = (
  pid: number, name: string, family: Family, flashSizeReg: number, defaultFlashKB: number,
  layout: DeviceInfo['layout'],
): DeviceInfo => ({ pid, name, family, flashSizeReg, defaultFlashKB, layout });

/** PIDs per AN2606 (STM32 microcontroller system memory boot mode). */
export const DEVICES: DeviceInfo[] = [
  // F0
  d(0x444, 'STM32F03x', 'F0', FSZ.F0, 32, pages(1)),
  d(0x445, 'STM32F04x', 'F0', FSZ.F0, 32, pages(1)),
  d(0x440, 'STM32F05x / F030x8', 'F0', FSZ.F0, 64, pages(1)),
  d(0x448, 'STM32F07x', 'F0', FSZ.F0, 128, pages(2)),
  d(0x442, 'STM32F09x / F030xC', 'F0', FSZ.F0, 256, pages(2)),
  // F1
  d(0x412, 'STM32F10x Low-density', 'F1', FSZ.F1, 32, pages(1)),
  d(0x410, 'STM32F10x Medium-density', 'F1', FSZ.F1, 128, pages(1)),
  d(0x414, 'STM32F10x High-density', 'F1', FSZ.F1, 512, pages(2)),
  d(0x420, 'STM32F10x Medium-density VL', 'F1', FSZ.F1, 128, pages(1)),
  d(0x428, 'STM32F10x High-density VL', 'F1', FSZ.F1, 512, pages(2)),
  d(0x418, 'STM32F105/107 Connectivity', 'F1', FSZ.F1, 256, pages(2)),
  d(0x430, 'STM32F10x XL-density', 'F1', FSZ.F1, 1024, pages(2)),
  // F2 / F4
  d(0x411, 'STM32F2xx', 'F2', FSZ.F4, 1024, f4Layout),
  d(0x413, 'STM32F405/407/415/417', 'F4', FSZ.F4, 1024, f4Layout),
  d(0x419, 'STM32F42x/43x', 'F4', FSZ.F4, 2048, f4Layout),
  d(0x423, 'STM32F401xB/C', 'F4', FSZ.F4, 256, f4Layout),
  d(0x433, 'STM32F401xD/E', 'F4', FSZ.F4, 512, f4Layout),
  d(0x431, 'STM32F411xC/E', 'F4', FSZ.F4, 512, f4Layout),
  d(0x441, 'STM32F412', 'F4', FSZ.F4, 1024, f4Layout),
  d(0x458, 'STM32F410', 'F4', FSZ.F4, 128, f4Layout),
  d(0x421, 'STM32F446', 'F4', FSZ.F4, 512, f4Layout),
  d(0x434, 'STM32F469/479', 'F4', FSZ.F4, 2048, f4Layout),
  d(0x463, 'STM32F413/423', 'F4', FSZ.F4, 1536, f4Layout),
  // F3
  d(0x422, 'STM32F302xB/C / F303xB/C / F358', 'F3', FSZ.F3, 256, pages(2)),
  d(0x432, 'STM32F373/378', 'F3', FSZ.F3, 256, pages(2)),
  d(0x438, 'STM32F303x4/6/8 / F334 / F328', 'F3', FSZ.F3, 64, pages(2)),
  d(0x439, 'STM32F301x4/6/8 / F302x4/6/8 / F318', 'F3', FSZ.F3, 64, pages(2)),
  d(0x446, 'STM32F302xD/E / F303xD/E / F398', 'F3', FSZ.F3, 512, pages(2)),
  // F7
  d(0x449, 'STM32F74x/75x', 'F7', FSZ.F7L, 1024, f7LargeLayout),
  d(0x451, 'STM32F76x/77x', 'F7', FSZ.F7L, 2048, f7LargeLayout),
  d(0x452, 'STM32F72x/73x', 'F7', FSZ.F7S, 512, f7SmallLayout),
  // G0 / C0
  d(0x466, 'STM32G03x/04x', 'G0', FSZ.G, 64, pages(2)),
  d(0x460, 'STM32G07x/08x', 'G0', FSZ.G, 128, pages(2)),
  d(0x456, 'STM32G05x/06x', 'G0', FSZ.G, 64, pages(2)),
  d(0x467, 'STM32G0B1/0C1', 'G0', FSZ.G, 512, pages(2)),
  d(0x443, 'STM32C011', 'C0', FSZ.C0, 32, pages(2)),
  d(0x453, 'STM32C031', 'C0', FSZ.C0, 32, pages(2)),
  // G4
  d(0x468, 'STM32G431/441', 'G4', FSZ.G, 128, pages(2)),
  d(0x469, 'STM32G47x/48x', 'G4', FSZ.G, 512, pages(2)),
  d(0x479, 'STM32G491/4A1', 'G4', FSZ.G, 512, pages(2)),
  // H7
  d(0x450, 'STM32H74x/75x', 'H7', FSZ.H7, 2048, (b) => h7Layout(b, 128 * K, true)),
  d(0x480, 'STM32H7A3/7B3/7B0', 'H7', FSZ.H7, 2048, (b) => h7Layout(b, 8 * K, b > 128 * K)),
  d(0x483, 'STM32H72x/73x', 'H7', FSZ.H7, 1024, (b) => h7Layout(b, 128 * K, false)),
  // L0
  d(0x457, 'STM32L01x/02x', 'L0', FSZ.L0, 16, (b) => uniform(b, 128)),
  d(0x425, 'STM32L03x/04x', 'L0', FSZ.L0, 32, (b) => uniform(b, 128)),
  d(0x417, 'STM32L05x/06x', 'L0', FSZ.L0, 64, (b) => uniform(b, 128)),
  d(0x447, 'STM32L07x/08x', 'L0', FSZ.L0, 192, (b) => uniform(b, 128)),
  // L1
  d(0x416, 'STM32L1xx Cat.1', 'L1', FSZ.L1A, 128, (b) => uniform(b, 256)),
  d(0x429, 'STM32L1xx Cat.2', 'L1', FSZ.L1A, 128, (b) => uniform(b, 256)),
  d(0x427, 'STM32L1xx Cat.3', 'L1', FSZ.L1B, 256, (b) => uniform(b, 256)),
  d(0x436, 'STM32L1xx Cat.4 / Cat.3', 'L1', FSZ.L1B, 384, (b) => uniform(b, 256)),
  d(0x437, 'STM32L1xx Cat.5/6', 'L1', FSZ.L1B, 512, (b) => uniform(b, 256)),
  // L4
  d(0x464, 'STM32L41x/42x', 'L4', FSZ.G, 128, pages(2)),
  d(0x435, 'STM32L43x/44x', 'L4', FSZ.G, 256, pages(2)),
  d(0x462, 'STM32L45x/46x', 'L4', FSZ.G, 512, pages(2)),
  d(0x415, 'STM32L47x/48x', 'L4', FSZ.G, 1024, pages(2)),
  d(0x461, 'STM32L496/4A6', 'L4', FSZ.G, 1024, pages(2)),
  d(0x470, 'STM32L4R/L4S', 'L4', FSZ.G, 2048, pages(4)),
  d(0x471, 'STM32L4P5/Q5', 'L4', FSZ.G, 1024, pages(4)),
  // L5 / U5
  d(0x472, 'STM32L552/562', 'L5', FSZ.L5, 512, pages(4)),
  d(0x482, 'STM32U575/585', 'U5', FSZ.U5, 2048, pages(8)),
  // WB / WL
  d(0x495, 'STM32WB55/35', 'WB', FSZ.G, 1024, pages(4)),
  d(0x496, 'STM32WB50/30/10/15', 'WB', FSZ.G, 512, pages(2)),
  d(0x497, 'STM32WLE5/WL55', 'WL', FSZ.G, 256, pages(2)),
];

export function findDevice(pid: number): DeviceInfo | undefined {
  return DEVICES.find((x) => x.pid === (pid & 0xfff));
}

/**
 * Sanity-check a value read from the flash-size register; it reads 0xFFFF or
 * garbage on some parts / when protected.
 */
export function plausibleFlashKB(kb: number): boolean {
  return kb >= 8 && kb <= 4096 && kb !== 0xffff;
}
