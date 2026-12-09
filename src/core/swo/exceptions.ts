// Copied from DD-SWOV (https://github.com/its-ahsanhabib/DD-SWOV, src/core/exceptions.ts @ 84abcf1, MIT).
// See src/core/swo/README.md before changing it.
/** Cortex-M exception numbers -> names. IRQn = exception number - 16. */
const SYSTEM: Record<number, string> = {
  0: 'Thread',
  1: 'Reset',
  2: 'NMI',
  3: 'HardFault',
  4: 'MemManage',
  5: 'BusFault',
  6: 'UsageFault',
  7: 'SecureFault',
  11: 'SVCall',
  12: 'DebugMon',
  14: 'PendSV',
  15: 'SysTick',
};

/**
 * Name for an exception number. When an ELF vector table is available the handler symbol is used
 * for IRQs (e.g. "TIM2_IRQHandler"), unless it is a shared default handler.
 */
export function exceptionName(exc: number, vectors?: Record<number, string> | Map<number, string>): string {
  const v = vectors instanceof Map ? vectors.get(exc) : vectors?.[exc];
  if (exc < 16) return SYSTEM[exc] ?? `Exc${exc}`;
  const irq = `IRQ${exc - 16}`;
  if (v && !/^Default_Handler$|^Dummy_Handler$/.test(v)) return `${irq} ${v.replace(/_IRQHandler$|_Handler$/, '')}`;
  return irq;
}
