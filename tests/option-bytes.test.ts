import { describe, expect, it } from 'vitest';
import {
  decodeObMem, encodeObMem, getField, obSpecFor, ObSpec, ObValues, planObWrite, rdpLevel, setField,
} from '../src/core/targets/option-bytes';
import { createObDriver } from '../src/core/protocols/stlink/option-bytes';
import { DebugAccess } from '../src/core/protocols/stlink/flash-drivers';
import { findDevice } from '../src/core/targets/devices';
import { SimulatedBootloader } from '../src/core/protocols/uart/simulator';
import { UartProgrammer } from '../src/core/flasher/uart-programmer';
import { Logger } from '../src/core/util/log';

const field = (spec: ObSpec, key: string) => [spec.rdp, ...spec.fields].find((f) => f.key === key)!;
const edit = (spec: ObSpec, v: ObValues, key: string, x: number) => setField(v, field(spec, key), x);

describe('option-byte model', () => {
  it('maps families to specs', () => {
    expect(obSpecFor('F1')?.id).toBe('f1');
    expect(obSpecFor('F3')?.id).toBe('f0f3');
    expect(obSpecFor('F4')?.id).toBe('f2f4');
    expect(obSpecFor('G4')?.id).toBe('g4');
    expect(obSpecFor('H7')).toBeNull();
  });

  it('encodes F0/F1/F3 option bytes with complements and decodes them back', () => {
    const v = { RDP: 0xa5, USER: 0xfe, DATA0: 0x12, DATA1: 0xff, WRP0: 0xf0, WRP1: 0xff, WRP2: 0xff, WRP3: 0xff };
    const raw = encodeObMem(v);
    expect(Array.from(raw.subarray(0, 6))).toEqual([0xa5, 0x5a, 0xfe, 0x01, 0x12, 0xed]);
    expect(decodeObMem(raw)).toEqual({ values: v, badComplement: [] });
    raw[3] = 0x00;
    expect(decodeObMem(raw).badComplement).toEqual(['USER']);
  });

  it('decodes the RDP level per family', () => {
    const f1 = obSpecFor('F1')!;
    const f4 = obSpecFor('F4')!;
    expect(rdpLevel(f1, { RDP: 0xa5 })).toBe(0);
    expect(rdpLevel(f1, { RDP: 0xff })).toBe(1);
    expect(rdpLevel(f4, { OPTCR: 0x0fffaaec })).toBe(0);
    expect(rdpLevel(f4, { OPTCR: 0x0fff55ec })).toBe(1);
    expect(rdpLevel(f4, { OPTCR: 0x0fffccec })).toBe(2);
  });

  it('edits single fields and leaves the other bits alone', () => {
    const g0 = obSpecFor('G0')!;
    const v = { OPTR: 0xdfffe1aa };
    const w = edit(g0, v, 'NRST_MODE', 1);
    expect(w.OPTR).toBe(((v.OPTR & ~(3 << 27)) | (1 << 27)) >>> 0);
    expect(getField(w, field(g0, 'NRST_MODE'))).toBe(1);
    expect(() => edit(g0, v, 'NRST_MODE', 4)).toThrow(/does not fit/);
  });

  it('never allows RDP level 2', () => {
    const f4 = obSpecFor('F4')!;
    const v = { OPTCR: 0x0fffaaec };
    const plan = planObWrite(f4, v, edit(f4, v, 'RDP', 0xcc));
    expect(plan.errors.join()).toMatch(/level 2/);
  });

  it('refuses non-standard RDP values and bits outside known fields', () => {
    const f4 = obSpecFor('F4')!;
    const v = { OPTCR: 0x0fffaaec };
    expect(planObWrite(f4, v, edit(f4, v, 'RDP', 0x12)).errors.join()).toMatch(/not an allowed value/);
    expect(planObWrite(f4, v, { OPTCR: v.OPTCR ^ (1 << 31) }).errors.join()).toMatch(/outside the known fields/);
  });

  it('warns about mass erase, readout lock, boot changes and new write protection', () => {
    const f1 = obSpecFor('F1')!;
    const base = { RDP: 0xa5, USER: 0xff, DATA0: 0xff, DATA1: 0xff, WRP0: 0xff, WRP1: 0xff, WRP2: 0xff, WRP3: 0xff };
    expect(planObWrite(f1, base, edit(f1, base, 'RDP', 0x00)).warnings.join()).toMatch(/blocks reading/);
    const locked = { ...base, RDP: 0x00 };
    expect(planObWrite(f1, locked, base).warnings.join()).toMatch(/MASS-ERASES/);
    expect(planObWrite(f1, base, edit(f1, base, 'WRP0', 0xfe)).warnings.join()).toMatch(/Write protection/);
    expect(planObWrite(f1, edit(f1, base, 'WRP0', 0xfe), base).warnings).toEqual([]);
    const g0 = obSpecFor('G0')!;
    const o = { OPTR: 0xdfffe1aa };
    expect(planObWrite(g0, o, edit(g0, o, 'nBOOT_SEL', 0)).warnings.join()).toMatch(/Boot configuration/);
    expect(planObWrite(f1, base, base).errors).toEqual(['Nothing to change']);
  });
});

describe('option bytes over the UART bootloader (simulator)', () => {
  async function connect(opts = {}) {
    const sim = new SimulatedBootloader(opts);
    const p = new UartProgrammer('sim', async () => sim.hostSide);
    await p.connect(new Logger());
    return { sim, p, ob: p.optionBytes! };
  }

  it('reads, edits and writes option bytes, then re-syncs after the reset', async () => {
    const { sim, p, ob } = await connect();
    expect(ob.spec.id).toBe('f1');
    const v = await ob.read();
    expect(v.RDP).toBe(0xa5);
    const next = edit(ob.spec, edit(ob.spec, v, 'WDG_SW', 0), 'DATA0', 0x42);
    expect(planObWrite(ob.spec, v, next).errors).toEqual([]);
    expect(await ob.write(next)).toBe('reconnected');
    expect(sim.resets).toBe(1);
    expect(Array.from(sim.ob.subarray(0, 6))).toEqual([0xa5, 0x5a, 0xfe, 0x01, 0x42, 0xbd]);
    expect(await ob.read()).toEqual(next);
    expect((await p.read(0x08000000, 4)).length).toBe(4); // still talking to the bootloader
  });

  it('setting RDP level 1 locks reads until readout unprotect', async () => {
    const { sim, p, ob } = await connect();
    const v = await ob.read();
    await ob.write(edit(ob.spec, v, 'RDP', 0x00));
    expect(sim.opts.readoutProtected).toBe(true);
    await expect(ob.read()).rejects.toThrow(/readout protection is active/);
    await p.readoutUnprotect();
    expect((await ob.read()).RDP).toBe(0xa5);
  });

  it('is not offered for families it does not cover over UART', async () => {
    const sim = new SimulatedBootloader({ pid: 0x460, flashKB: 128, pageSize: 2048, flashSizeReg: 0x1fff75e0, extendedErase: true });
    const p = new UartProgrammer('sim', async () => sim.hostSide);
    await p.connect(new Logger());
    expect(p.optionBytes).toBeNull();
  });
});

/** Minimal register file for the ST-LINK option-byte drivers; subclasses model each controller. */
abstract class FakeRegs implements DebugAccess {
  readonly r = new Map<number, number>();
  get(a: number) {
    return this.r.get(a) ?? 0;
  }
  async readReg32(a: number) {
    return this.get(a) >>> 0;
  }
  abstract writeReg32(a: number, v: number): Promise<void>;
  async writeMem32(): Promise<void> {
    throw new Error('unexpected writeMem32');
  }
  async writeMem16(_a: number, _d: Uint8Array): Promise<void> {
    throw new Error('unexpected writeMem16');
  }
}

/** STM32F4 FLASH_OPTCR model (RM0090). */
class FakeF4 extends FakeRegs {
  static OPTKEYR = 0x40023c08;
  static OPTCR = 0x40023c14;
  key = 0;
  commits: number[] = [];
  constructor() {
    super();
    this.r.set(FakeF4.OPTCR, 0x0fffaaed); // reset value: locked
  }
  async writeReg32(a: number, v: number) {
    if (a === FakeF4.OPTKEYR) {
      if (this.key === 0 && v === 0x08192a3b) this.key = 1;
      else if (this.key === 1 && v === 0x4c5d6e7f) this.r.set(FakeF4.OPTCR, this.get(FakeF4.OPTCR) & ~1);
      else this.key = 0;
      return;
    }
    if (a !== FakeF4.OPTCR) return;
    if (this.get(a) & 1) return; // locked: writes ignored
    if (v & 2) this.commits.push((v & ~3) >>> 0);
    this.r.set(a, (v & ~2) >>> 0);
  }
}

/** STM32G0/G4/L4 FLASH_CR + FLASH_OPTR model. */
class FakeOptr extends FakeRegs {
  static KEYR = 0x40022008;
  static OPTKEYR = 0x4002200c;
  static CR = 0x40022014;
  static OPTR = 0x40022020;
  k = 0;
  ok = 0;
  stored: number;
  reloaded = false;
  constructor(optr: number) {
    super();
    this.stored = optr;
    this.r.set(FakeOptr.OPTR, optr);
    this.r.set(FakeOptr.CR, 0xc0000000);
  }
  async writeReg32(a: number, v: number) {
    const cr = this.get(FakeOptr.CR);
    if (a === FakeOptr.KEYR) {
      if (this.k === 0 && v === 0x45670123) this.k = 1;
      else if (this.k === 1 && v === 0xcdef89ab) this.r.set(FakeOptr.CR, cr & ~(1 << 31));
      return;
    }
    if (a === FakeOptr.OPTKEYR) {
      if (cr & (1 << 31)) return; // option unlock needs the flash unlocked first
      if (this.ok === 0 && v === 0x08192a3b) this.ok = 1;
      else if (this.ok === 1 && v === 0x4c5d6e7f) this.r.set(FakeOptr.CR, cr & ~(1 << 30));
      return;
    }
    if (a === FakeOptr.OPTR) {
      if (!(cr & (1 << 30))) this.r.set(a, v >>> 0);
      return;
    }
    if (a === FakeOptr.CR) {
      if (v & (1 << 31)) {
        this.r.set(a, (cr | (1 << 31) | (1 << 30)) >>> 0);
        return;
      }
      if (v & (1 << 17) && !(cr & (1 << 30))) this.stored = this.get(FakeOptr.OPTR);
      if (v & (1 << 27)) {
        this.reloaded = true;
        throw new Error('SWD link lost (target reset)');
      }
    }
  }
}

/** STM32F1 FPEC + option area model (PM0075). */
class FakeF1 extends FakeRegs {
  static KEYR = 0x40022004;
  static OPTKEYR = 0x40022008;
  static SR = 0x4002200c;
  static CR = 0x40022010;
  ob = Uint8Array.from([0xa5, 0x5a, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00]);
  k = 0;
  ok = 0;
  erases = 0;
  constructor() {
    super();
    this.r.set(FakeF1.CR, 1 << 7);
  }
  async readReg32(a: number) {
    if (a >= 0x1ffff800 && a < 0x1ffff810) {
      const o = a - 0x1ffff800;
      return (this.ob[o] | (this.ob[o + 1] << 8) | (this.ob[o + 2] << 16) | (this.ob[o + 3] << 24)) >>> 0;
    }
    return super.readReg32(a);
  }
  async writeReg32(a: number, v: number) {
    const cr = this.get(FakeF1.CR);
    if (a === FakeF1.KEYR) {
      if (this.k === 0 && v === 0x45670123) this.k = 1;
      else if (this.k === 1 && v === 0xcdef89ab) this.r.set(FakeF1.CR, cr & ~(1 << 7));
      return;
    }
    if (a === FakeF1.OPTKEYR) {
      if (cr & (1 << 7)) return;
      if (this.ok === 0 && v === 0x45670123) this.ok = 1;
      else if (this.ok === 1 && v === 0xcdef89ab) this.r.set(FakeF1.CR, cr | (1 << 9));
      return;
    }
    if (a === FakeF1.CR) {
      if (v & (1 << 7)) {
        this.r.set(a, 1 << 7);
        return;
      }
      const optwre = cr & v & (1 << 9); // writing 0 clears OPTWRE
      if (optwre && v & (1 << 5) && v & (1 << 6)) {
        this.ob.fill(0xff);
        this.erases++;
      }
      this.r.set(a, (v & ~(1 << 6) & ~(1 << 9)) | optwre);
    }
  }
  async writeMem16(a: number, d: Uint8Array) {
    const cr = this.get(FakeF1.CR);
    if (!(cr & (1 << 4) && cr & (1 << 9))) {
      this.r.set(FakeF1.SR, 1 << 2); // PGERR
      return;
    }
    for (let i = 0; i < d.length; i++) this.ob[a - 0x1ffff800 + i] &= d[i];
  }
}

describe('option bytes over ST-LINK (register models)', () => {
  it('F4: unlocks OPTCR, writes with OPTSTRT and locks again', async () => {
    const fake = new FakeF4();
    const { spec, driver } = createObDriver(fake, findDevice(0x413)!)!;
    const v = await driver.read();
    expect(v.OPTCR).toBe(0x0fffaaec);
    const next = edit(spec, v, 'BOR_LEV', 1);
    expect(await driver.write(next)).toBe('pending');
    expect(fake.commits).toEqual([next.OPTCR]);
    expect(fake.get(FakeF4.OPTCR) & 1).toBe(1);
  });

  it('G0: unlocks flash then options, starts the write and launches the reload', async () => {
    const fake = new FakeOptr(0xdfffe1aa);
    const { spec, driver } = createObDriver(fake, findDevice(0x460)!)!;
    expect(spec.id).toBe('g0');
    const v = await driver.read();
    const next = edit(spec, v, 'NRST_MODE', 1);
    expect(await driver.write(next)).toBe('disconnected');
    expect(fake.stored).toBe(next.OPTR);
    expect(fake.reloaded).toBe(true);
  });

  it('F1: erases the option area and programs every byte with its complement, keeping OPTWRE', async () => {
    const fake = new FakeF1();
    const { spec, driver } = createObDriver(fake, findDevice(0x410)!)!;
    const v = await driver.read();
    expect(v).toMatchObject({ RDP: 0xa5, USER: 0xff });
    const next = edit(spec, edit(spec, v, 'nRST_STOP', 0), 'DATA1', 0x33);
    expect(await driver.write(next)).toBe('pending');
    expect(fake.erases).toBe(1);
    expect(decodeObMem(fake.ob)).toEqual({ values: next, badComplement: [] });
    expect(fake.get(FakeF1.CR) & (1 << 7)).toBeTruthy(); // locked afterwards
  });

  it('has no driver for families not covered yet', () => {
    expect(createObDriver(new FakeF4(), findDevice(0x450)!)).toBeNull(); // H7
  });
});
