import { describe, expect, it } from 'vitest';
import { parseElf } from '../../src/core/swo/elfParser';
import { exceptionName } from '../../src/core/swo/exceptions';
import { buildElf } from './fixtures/elfBuilder';
import { buildMockElf, EXC_TIM2, EXC_SYSTICK } from './fixtures/mockFirmware';

describe('ELF32 symbol parser', () => {
  const elf = parseElf(
    buildElf({
      symbols: [
        { name: 'main', addr: 0x08000100, size: 0x40, kind: 'func' },
        { name: 'helper', addr: 0x08000140, size: 0, kind: 'func' },
        { name: 'next_fn', addr: 0x08000180, size: 0x20, kind: 'func' },
        { name: 'alias_weak', addr: 0x08000100, size: 0x40, kind: 'func', bind: 2 },
        { name: 'g_counter', addr: 0x20000000, size: 4, kind: 'object' },
        { name: 'g_buf', addr: 0x20000010, size: 64, kind: 'object' },
      ],
    }),
  );

  it('reads the header', () => {
    expect(elf.machine).toBe(40);
    expect(elf.littleEndian).toBe(true);
    expect(elf.sections.map((s) => s.name)).toContain('.symtab');
  });

  it('resolves function addresses (Thumb bit cleared)', () => {
    expect(elf.symbols.lookupFunction(0x08000100)?.name).toBe('main');
    expect(elf.symbols.lookupFunction(0x08000101)?.name).toBe('main');
    expect(elf.symbols.lookupFunction(0x0800013e)?.name).toBe('main');
    expect(elf.symbols.lookupFunction(0x08000200)).toBeUndefined();
  });

  it('prefers global over weak aliases', () => {
    expect(elf.symbols.functions.filter((f) => f.addr === 0x08000100)).toHaveLength(1);
    expect(elf.symbols.lookupFunction(0x08000100)?.name).toBe('main');
  });

  it('extends size-0 symbols to the next symbol', () => {
    expect(elf.symbols.lookupFunction(0x0800017c)?.name).toBe('helper');
    expect(elf.symbols.lookupFunction(0x08000180)?.name).toBe('next_fn');
  });

  it('resolves data objects', () => {
    expect(elf.symbols.lookupObject(0x20000002)?.name).toBe('g_counter');
    expect(elf.symbols.describe(0x20000014)).toBe('g_buf+0x4');
    expect(elf.symbols.lookupObject(0x20000050)).toBeUndefined();
  });

  it('rejects non-ELF input', () => {
    expect(() => parseElf(new Uint8Array(64))).toThrow(/magic/);
  });

  it('maps the vector table to handler names', () => {
    const mock = parseElf(buildMockElf());
    expect(mock.vectors.get(EXC_SYSTICK)).toBe('SysTick_Handler');
    expect(mock.vectors.get(EXC_TIM2)).toBe('TIM2_IRQHandler');
    expect(exceptionName(EXC_TIM2, mock.vectors)).toBe('IRQ28 TIM2');
    expect(exceptionName(16 + 5, mock.vectors)).toBe('IRQ5');
    expect(exceptionName(15)).toBe('SysTick');
  });
});
