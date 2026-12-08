import { describe, expect, it } from 'vitest';
import { SimulatedBootloader } from '../src/core/protocols/uart/simulator';
import { UartProgrammer } from '../src/core/flasher/uart-programmer';
import { Logger } from '../src/core/util/log';
import * as ops from '../src/core/flasher/operations';
import { MemoryImage } from '../src/core/formats';
import { CancelledError } from '../src/core/util/errors';

function setup(opts = {}) {
  const sim = new SimulatedBootloader(opts);
  const p = new UartProgrammer('sim', async () => sim.hostSide);
  const log = new Logger();
  const lines: string[] = [];
  log.subscribe((e) => lines.push(`${e.level}: ${e.message}`));
  return { sim, p, log, lines };
}

const firmware = (n: number, seed = 1) => new Uint8Array(n).map((_, i) => (i * 7 + seed) & 0xff);

describe('UART bootloader against simulator', () => {
  it('identifies the target', async () => {
    const { p, log } = setup();
    const info = await p.connect(log);
    expect(info.pid).toBe(0x410);
    expect(info.name).toMatch(/F10x Medium/);
    expect(info.flash.size).toBe(64 * 1024);
    expect(info.flash.sectors[1].address).toBe(0x08000400);
  });

  it('programs, verifies and runs (legacy erase)', async () => {
    const { sim, p, log } = setup();
    const target = await p.connect(log);
    const data = firmware(5000);
    const progress: string[] = [];
    await ops.program(
      { p, target, log, progress: (x) => progress.push(x.phase) },
      new MemoryImage([{ address: 0x08000000, data }]),
      { erase: 'sectors', verify: true, run: true },
    );
    expect(Array.from(sim.flash.subarray(0, 5000))).toEqual(Array.from(data));
    expect(sim.flash[5000]).toBe(0xff); // padding area to 8-byte unit left erased
    expect(sim.lastGo).toBe(0x08000000);
    expect(new Set(progress)).toEqual(new Set(['Erasing', 'Programming', 'Verifying']));
  });

  it('extended erase + sparse image only erases touched pages', async () => {
    const { sim, p, log } = setup({ extendedErase: true });
    sim.flash.fill(0x00); // pretend everything is programmed
    const target = await p.connect(log);
    await ops.program(
      { p, target, log },
      new MemoryImage([
        { address: 0x08000000, data: firmware(16) },
        { address: 0x08002000, data: firmware(16, 3) },
      ]),
      { erase: 'sectors', verify: true, run: false },
    );
    expect(sim.flash[0x400]).toBe(0x00); // page 1 untouched
    expect(sim.flash[0x2010]).toBe(0xff); // rest of page 8 erased
  });

  it('detects verify failures when erase is skipped', async () => {
    const { sim, p, log } = setup();
    sim.flash.fill(0x00);
    const target = await p.connect(log);
    await expect(
      ops.program({ p, target, log }, new MemoryImage([{ address: 0x08000000, data: firmware(64) }]), {
        erase: 'none', verify: true, run: false,
      }),
    ).rejects.toThrow(/Verify FAILED at 0x08000000/);
  });

  it('mass erase and read back', async () => {
    const { sim, p, log } = setup();
    sim.flash.fill(0x12);
    const target = await p.connect(log);
    await ops.massErase({ p, target, log });
    const back = await ops.readMemory({ p, target, log }, 0x08000000, 1000);
    expect(back.every((b) => b === 0xff)).toBe(true);
  });

  it('reports readout protection and can remove it', async () => {
    const { sim, p, log, lines } = setup({ readoutProtected: true });
    sim.flash.fill(0x55);
    const target = await p.connect(log);
    expect(target.details.some(([k]) => k === 'Readout protection')).toBe(true);
    expect(lines.some((l) => l.startsWith('warn') && /readout-protected/.test(l))).toBe(true);
    await p.readoutUnprotect!();
    expect(sim.flash[0]).toBe(0xff);
    const back = await p.read(0x08000000, 4);
    expect(Array.from(back)).toEqual([0xff, 0xff, 0xff, 0xff]);
  });

  it('rejects images outside flash before touching the chip', async () => {
    const { sim, p, log } = setup();
    sim.flash.fill(0x00);
    const target = await p.connect(log);
    await expect(
      ops.program({ p, target, log }, new MemoryImage([{ address: 0x08010000 - 4, data: firmware(8) }]), {
        erase: 'sectors', verify: false, run: false,
      }),
    ).rejects.toThrow(/outside flash/);
    expect(sim.flash[0]).toBe(0x00);
  });

  it('can be cancelled', async () => {
    const { p, log } = setup();
    const target = await p.connect(log);
    const ac = new AbortController();
    const run = ops.program(
      { p, target, log, signal: ac.signal, progress: (x) => x.phase === 'Programming' && x.done > 1000 && ac.abort() },
      new MemoryImage([{ address: 0x08000000, data: firmware(8192) }]),
      { erase: 'none', verify: false, run: false },
    );
    await expect(run).rejects.toBeInstanceOf(CancelledError);
  });
});
