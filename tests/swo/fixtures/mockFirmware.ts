/**
 * Address layout of the imaginary firmware simulated by the mock SWO server. `npm run mock:elf`
 * writes a matching ELF so the PC-sampling hotspot view and vector-table names can be exercised.
 */
import { buildElf, type BuildSymbol } from './elfBuilder';

export interface MockFunction {
  name: string;
  addr: number;
  size: number;
  /** relative share of PC samples while in thread mode */
  weight: number;
}

export const MOCK_FUNCTIONS: MockFunction[] = [
  { name: 'Reset_Handler', addr: 0x08000200, size: 0x40, weight: 0 },
  { name: 'main', addr: 0x08000300, size: 0x200, weight: 6 },
  { name: 'control_loop', addr: 0x08000600, size: 0x300, weight: 18 },
  { name: 'fir_filter_f32', addr: 0x08000900, size: 0x400, weight: 34 },
  { name: 'uart_printf', addr: 0x08000d00, size: 0x180, weight: 9 },
  { name: 'memcpy', addr: 0x08000e80, size: 0x80, weight: 7 },
  { name: 'arm_sin_f32', addr: 0x08000f00, size: 0x100, weight: 12 },
  { name: 'SysTick_Handler', addr: 0x08001000, size: 0x40, weight: 0 },
  { name: 'TIM2_IRQHandler', addr: 0x08001040, size: 0x100, weight: 0 },
  { name: 'USART1_IRQHandler', addr: 0x08001140, size: 0x80, weight: 0 },
  { name: 'Default_Handler', addr: 0x080011c0, size: 0x4, weight: 0 },
];

export const MOCK_OBJECTS: BuildSymbol[] = [
  { name: 'g_adcValue', addr: 0x20000010, size: 4, kind: 'object' },
  { name: 'g_ticks', addr: 0x20000014, size: 4, kind: 'object' },
  { name: 'g_rxBuffer', addr: 0x20000100, size: 256, kind: 'object' },
];

export const EXC_SYSTICK = 15;
export const EXC_TIM2 = 16 + 28;
export const EXC_USART1 = 16 + 37;

export function fnAddr(name: string): number {
  const f = MOCK_FUNCTIONS.find((x) => x.name === name);
  if (!f) throw new Error(name);
  return f.addr;
}

export function buildMockElf(): Uint8Array {
  const vectors = new Array<number>(16 + 82).fill(fnAddr('Default_Handler') | 1);
  vectors[0] = 0x20020000;
  vectors[1] = fnAddr('Reset_Handler') | 1;
  vectors[7] = vectors[8] = vectors[9] = vectors[10] = vectors[13] = 0;
  vectors[EXC_SYSTICK] = fnAddr('SysTick_Handler') | 1;
  vectors[EXC_TIM2] = fnAddr('TIM2_IRQHandler') | 1;
  vectors[EXC_USART1] = fnAddr('USART1_IRQHandler') | 1;
  return buildElf({
    symbols: [
      ...MOCK_FUNCTIONS.map((f) => ({ name: f.name, addr: f.addr, size: f.size, kind: 'func' as const, bind: (f.name === 'Default_Handler' ? 2 : 1) as 1 | 2 })),
      ...MOCK_OBJECTS,
    ],
    vectors,
  });
}
