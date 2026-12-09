import { describe, expect, it } from 'vitest';
import { createFlashDriver, DebugAccess } from '../src/core/protocols/stlink/flash-drivers';
import { findDevice } from '../src/core/targets/devices';
import { FlashGeometry, Sector } from '../src/core/targets/geometry';

/**
 * Register-level models of the STM32 flash interfaces behind a probe (F0/F1/F3 FPEC, F2/F4/F7,
 * G0/G4/L4). Operations complete instantly; misuse sets the error flags the hardware would set,
 * so a driver that skips a step fails its own status check.
 */
const K = 1024;
const FLASH = 0x08000000;
const KEY1 = 0x45670123;
const KEY2 = 0xcdef89ab;
const pattern = (n: number, seed = 0) => new Uint8Array(n).map((_, i) => (i * 29 + seed) & 0xff);

abstract class FakeFlash implements DebugAccess {
  readonly mem: Uint8Array;
  /** Every register write, for checking sequences. */
  readonly writes: [number, number][] = [];
  constructor(size: number) {
    this.mem = new Uint8Array(size).fill(0x00); // pretend fully programmed, so erases show
  }
  protected off(a: number): number {
    const o = a - FLASH;
    if (o < 0 || o >= this.mem.length) throw new Error(`bus fault at 0x${a.toString(16)}`);
    return o;
  }
  protected erased(o: number, n: number): boolean {
    for (let i = 0; i < n; i++) if (this.mem[o + i] !== 0xff) return false;
    return true;
  }
  abstract readReg32(a: number): Promise<number>;
  abstract writeReg32(a: number, v: number): Promise<void>;
  async writeMem32(_a: number, _d: Uint8Array): Promise<void> {
    throw new Error('32-bit writes are not used on this family');
  }
  async writeMem16(_a: number, _d: Uint8Array): Promise<void> {
    throw new Error('16-bit writes are not used on this family');
  }
}

/** F0 / F1 / F3 FPEC (RM0008 / RM0360 / RM0316); XL-density F1 has a second register bank at +0x40. */
class FakeFpec extends FakeFlash {
  static readonly BASE = 0x40022000;
  readonly banks: { locked: boolean; stage: number; cr: number; sr: number; ar: number }[];
  constructor(size: number, private page: number, dual: boolean) {
    super(size);
    this.banks = Array.from({ length: dual ? 2 : 1 }, () => ({ locked: true, stage: 0, cr: 0, sr: 0, ar: 0 }));
  }
  private reg(a: number) {
    const rel = a - FakeFpec.BASE;
    const bi = rel >= 0x40 ? 1 : 0;
    const b = this.banks[bi];
    if (!b) throw new Error(`no bank-2 registers at 0x${a.toString(16)}`);
    return { b, bi, off: rel & 0x3f };
  }
  /** Flash range the bank's registers control. */
  private span(bi: number): [number, number] {
    if (this.banks.length === 1) return [0, this.mem.length];
    return bi === 0 ? [0, 512 * K] : [512 * K, this.mem.length];
  }
  async readReg32(a: number) {
    const { b, off } = this.reg(a);
    if (off === 0x0c) return b.sr;
    if (off === 0x10) return b.cr | (b.locked ? 1 << 7 : 0);
    throw new Error(`unmodelled read 0x${a.toString(16)}`);
  }
  async writeReg32(a: number, v: number) {
    this.writes.push([a, v >>> 0]);
    const { b, bi, off } = this.reg(a);
    if (off === 0x04) {
      if (b.stage === 0 && v === KEY1) b.stage = 1;
      else if (b.stage === 1 && v === KEY2) [b.locked, b.stage] = [false, 0];
      else b.stage = 0;
      return;
    }
    if (off === 0x0c) return void (b.sr &= ~(v & 0x34)); // PGERR, WRPRTERR, EOP: write 1 to clear
    if (off === 0x14) return void (b.ar = v >>> 0);
    if (off !== 0x10) throw new Error(`unmodelled write 0x${a.toString(16)}`);
    if (v & (1 << 7)) return void (b.locked = true);
    if (b.locked) return;
    b.cr = v & 0x7f;
    if (!(v & (1 << 6))) return; // STRT
    const [lo, hi] = this.span(bi);
    if (v & (1 << 2)) this.mem.fill(0xff, lo, hi);
    else if (v & (1 << 1)) {
      const o = this.off(b.ar) - ((b.ar - FLASH) % this.page);
      if (o < lo || o >= hi) b.sr |= 1 << 4; // page in the other bank: WRPRTERR stand-in
      else this.mem.fill(0xff, o, o + this.page);
    } else b.sr |= 1 << 2;
    b.sr |= 1 << 5; // EOP
    b.cr &= ~(1 << 6);
  }
  async writeMem16(a: number, d: Uint8Array) {
    if (a % 2 || d.length % 2) throw new Error('unaligned half-word write');
    for (let i = 0; i < d.length; i += 2) {
      const o = this.off(a + i);
      const bi = this.banks.length === 2 && o >= 512 * K ? 1 : 0;
      const b = this.banks[bi];
      // Programming needs PG in the bank that owns the address, and an erased half-word.
      if (!(b.cr & 1) || b.locked || !this.erased(o, 2)) {
        b.sr |= 1 << 2; // PGERR
        continue;
      }
      this.mem[o] = d[i];
      this.mem[o + 1] = d[i + 1];
    }
  }
}

/** F2 / F4 / F7 (RM0033 / RM0090 / RM0431): sector erase, PSIZE parallelism, dual-bank SNB 0x10+. */
class FakeF4 extends FakeFlash {
  static readonly B = 0x40023c00;
  locked = true;
  stage = 0;
  cr = 0;
  sr = 0;
  constructor(private readonly geo: FlashGeometry) {
    super(geo.size);
  }
  async readReg32(a: number) {
    if (a === FakeF4.B + 0x0c) return this.sr;
    if (a === FakeF4.B + 0x10) return this.cr | (this.locked ? 1 << 31 : 0);
    throw new Error(`unmodelled read 0x${a.toString(16)}`);
  }
  private sectorFor(snb: number): Sector | undefined {
    const dual = this.geo.sectors.length > 12;
    if (snb & 0x10 && !dual) return undefined;
    const idx = snb & 0x10 ? (snb & 0xf) + 12 : snb;
    return snb < 12 || snb & 0x10 ? this.geo.sectors.find((s) => s.index === idx) : undefined;
  }
  async writeReg32(a: number, v: number) {
    this.writes.push([a, v >>> 0]);
    if (a === FakeF4.B + 0x04) {
      if (this.stage === 0 && v === KEY1) this.stage = 1;
      else if (this.stage === 1 && v === KEY2) [this.locked, this.stage] = [false, 0];
      else this.stage = 0;
      return;
    }
    if (a === FakeF4.B + 0x0c) return void (this.sr &= ~(v & 0xf3));
    if (a !== FakeF4.B + 0x10) throw new Error(`unmodelled write 0x${a.toString(16)}`);
    if (v & (1 << 31)) return void (this.locked = true);
    if (this.locked) return;
    this.cr = v & 0xffff;
    if (!(v & (1 << 16))) return; // STRT
    const half = this.geo.sectors.length > 12 ? this.mem.length / 2 : this.mem.length;
    if (v & (1 << 2) || v & (1 << 15)) {
      if (v & (1 << 2)) this.mem.fill(0xff, 0, half); // MER: bank 1
      if (v & (1 << 15)) this.mem.fill(0xff, half); // MER1: bank 2
    } else if (v & (1 << 1)) {
      const s = this.sectorFor((v >> 3) & 0x1f);
      if (!s) this.sr |= 1 << 7; // PGSERR: no such sector
      else this.mem.fill(0xff, s.address - FLASH, s.address - FLASH + s.size);
    } else this.sr |= 1 << 7;
    this.sr |= 1; // EOP
  }
  async writeMem32(a: number, d: Uint8Array) {
    for (let i = 0; i < d.length; i += 4) {
      const o = this.off(a + i);
      if (!(this.cr & 1)) this.sr |= 1 << 7; // PGSERR: no PG
      else if (((this.cr >> 8) & 3) !== 2) this.sr |= 1 << 6; // PGPERR: PSIZE is not x32
      else if ((a + i) % 4) this.sr |= 1 << 5; // PGAERR
      else for (let k = 0; k < 4; k++) this.mem[o + k] &= d[i + k];
    }
  }
}

/** G0 / G4 / L4 (RM0444 / RM0440 / RM0351): page erase, 64-bit double words written as two words. */
class FakeG4 extends FakeFlash {
  static readonly B = 0x40022000;
  locked = true;
  stage = 0;
  cr = 0;
  sr = 0;
  private first: { o: number; bytes: Uint8Array } | null = null;
  constructor(size: number, private readonly page: number, private readonly bkerBit: number, private readonly bankSize?: number) {
    super(size);
  }
  async readReg32(a: number) {
    if (a === FakeG4.B + 0x10) return this.sr;
    if (a === FakeG4.B + 0x14) return this.cr | (this.locked ? 1 << 31 : 0);
    throw new Error(`unmodelled read 0x${a.toString(16)}`);
  }
  async writeReg32(a: number, v: number) {
    this.writes.push([a, v >>> 0]);
    if (a === FakeG4.B + 0x08) {
      if (this.stage === 0 && v === KEY1) this.stage = 1;
      else if (this.stage === 1 && v === KEY2) [this.locked, this.stage] = [false, 0];
      else this.stage = 0;
      return;
    }
    if (a === FakeG4.B + 0x10) return void (this.sr &= ~(v & 0xc3fb));
    if (a !== FakeG4.B + 0x14) throw new Error(`unmodelled write 0x${a.toString(16)}`);
    if (v & (1 << 31)) return void (this.locked = true);
    if (this.locked) return;
    this.cr = v & 0xffff;
    if (!(v & (1 << 16))) return; // STRT
    const half = this.bankSize ?? this.mem.length;
    if (v & (1 << 2) || v & (1 << 15)) {
      if (v & (1 << 2)) this.mem.fill(0xff, 0, half); // MER1
      if (v & (1 << 15)) this.mem.fill(0xff, half); // MER2
    } else if (v & (1 << 1)) {
      const pnb = (v >> 3) & ((1 << (this.bkerBit - 3)) - 1);
      const bank2 = !!(v & (1 << this.bkerBit));
      if (bank2 && !this.bankSize) this.sr |= 1 << 7; // PGSERR
      else {
        const o = (bank2 ? half : 0) + pnb * this.page;
        if (o + this.page > (bank2 ? this.mem.length : half)) this.sr |= 1 << 7;
        else this.mem.fill(0xff, o, o + this.page);
      }
    } else this.sr |= 1 << 7;
    this.sr |= 1; // EOP
  }
  async writeMem32(a: number, d: Uint8Array) {
    for (let i = 0; i < d.length; i += 4) {
      const o = this.off(a + i);
      const w = d.subarray(i, i + 4);
      if (!(this.cr & 1)) {
        this.sr |= 1 << 7; // PGSERR
        continue;
      }
      if (!this.first) {
        if (o % 8) this.sr |= 1 << 5; // PGAERR: double word must start 8-aligned
        else this.first = { o, bytes: Uint8Array.from(w) };
        continue;
      }
      if (o !== this.first.o + 4) {
        this.sr |= 1 << 8; // MISERR: second word is not the other half
        this.first = null;
        continue;
      }
      const start = this.first.o;
      if (!this.erased(start, 8)) this.sr |= 1 << 3; // PROGERR: double word not erased
      else {
        this.mem.set(this.first.bytes, start);
        this.mem.set(w, start + 4);
      }
      this.first = null;
    }
  }
  get pending() {
    return this.first !== null;
  }
}

function driverFor<F extends FakeFlash>(pid: number, kb: number, make: (geo: FlashGeometry) => F) {
  const dev = findDevice(pid)!;
  const geo = dev.layout(kb * K);
  const fake = make(geo);
  return { fake, geo, drv: createFlashDriver(fake, dev, geo) };
}
const sector = (geo: FlashGeometry, i: number) => geo.sectors.find((s) => s.index === i)!;
/** Values written to a control register. */
const crWrites = (f: FakeFlash, cr: number) => f.writes.filter(([a]) => a === cr).map(([, v]) => v);
const slice = (m: Uint8Array, a: number, n: number) => Array.from(m.subarray(a - FLASH, a - FLASH + n));

describe('F0/F1/F3 flash driver (against a register model)', () => {
  const f1 = () => driverFor(0x410, 128, (g) => new FakeFpec(g.size, 1 * K, false));

  it('refuses to program while locked', async () => {
    const { drv } = f1();
    await expect(drv.program(FLASH, pattern(16))).rejects.toThrow(/Flash program at 0x08000000 failed/);
  });

  it('unlocks with the key sequence and locks again', async () => {
    const { fake, drv } = f1();
    await drv.unlock();
    expect(fake.banks[0].locked).toBe(false);
    expect(fake.writes.slice(0, 2)).toEqual([[0x40022004, KEY1], [0x40022004, KEY2]]);
    await drv.lock();
    expect(fake.banks[0].locked).toBe(true);
  });

  it('erases one page and programs it in half-words', async () => {
    const { fake, drv, geo } = f1();
    await drv.unlock();
    const s = sector(geo, 5);
    await drv.eraseSector(s);
    expect(fake.mem[s.address - FLASH - 1]).toBe(0x00);
    expect(slice(fake.mem, s.address, s.size).every((x) => x === 0xff)).toBe(true);
    expect(fake.mem[s.address - FLASH + s.size]).toBe(0x00);
    await drv.program(s.address, pattern(1024, 3));
    expect(slice(fake.mem, s.address, 1024)).toEqual(Array.from(pattern(1024, 3)));
    expect(fake.banks[0].sr & 0x14).toBe(0);
    expect(fake.banks[0].cr).toBe(0); // PG cleared after programming
    expect(drv.unit).toBe(2);
  });

  it('reports programming over data that was not erased', async () => {
    const { drv } = f1();
    await drv.unlock();
    await expect(drv.program(FLASH + 0x400, pattern(8))).rejects.toThrow(/SR=0x/);
  });

  it('mass erase clears the whole array', async () => {
    const { fake, drv } = f1();
    await drv.unlock();
    await drv.massErase();
    expect(fake.mem.every((x) => x === 0xff)).toBe(true);
  });

  it('XL-density: bank-2 pages use the bank-2 registers, and a write across 512 KB is split', async () => {
    const { fake, drv, geo } = driverFor(0x430, 1024, (g) => new FakeFpec(g.size, 2 * K, true));
    await drv.unlock();
    expect(fake.banks.every((b) => !b.locked)).toBe(true);
    const last1 = geo.sectors.find((s) => s.address === 0x0807f800)!;
    const first2 = geo.sectors.find((s) => s.address === 0x08080000)!;
    await drv.eraseSector(last1);
    await drv.eraseSector(first2);
    expect(fake.writes.some(([a]) => a === 0x40022054)).toBe(true); // AR2
    const data = pattern(256, 7);
    await drv.program(0x08080000 - 128, data);
    expect(slice(fake.mem, 0x08080000 - 128, 256)).toEqual(Array.from(data));
    expect(fake.banks.every((b) => (b.sr & 0x14) === 0)).toBe(true);
    await drv.massErase();
    expect(fake.mem.every((x) => x === 0xff)).toBe(true);
  });

  it('F3 uses the same driver with 2 KB pages', async () => {
    const { fake, drv, geo } = driverFor(0x422, 256, (g) => new FakeFpec(g.size, 2 * K, false));
    await drv.unlock();
    await drv.eraseSector(sector(geo, 127));
    expect(slice(fake.mem, 0x0803f800, 2 * K).every((x) => x === 0xff)).toBe(true);
    expect(fake.mem[0x3f7ff]).toBe(0);
  });
});

describe('F2/F4/F7 flash driver (against a register model)', () => {
  it('F72x: erases sector 6 (128 KB) only and programs with x32 parallelism', async () => {
    const { fake, drv, geo } = driverFor(0x452, 512, (g) => new FakeF4(g));
    await drv.unlock();
    const s = sector(geo, 6);
    await drv.eraseSector(s);
    expect(fake.mem[s.address - FLASH - 1]).toBe(0);
    expect(slice(fake.mem, s.address, s.size).every((x) => x === 0xff)).toBe(true);
    expect(fake.mem[s.address - FLASH + s.size]).toBe(0);
    const data = pattern(3000 * 4, 1);
    await drv.program(s.address, data);
    expect(slice(fake.mem, s.address, data.length)).toEqual(Array.from(data));
    expect(fake.sr & 0xf2).toBe(0);
    expect(fake.cr).toBe(0);
    expect(drv.unit).toBe(4);
  });

  it('refuses to program while locked', async () => {
    const { drv } = driverFor(0x449, 1024, (g) => new FakeF4(g));
    await expect(drv.program(FLASH, pattern(16))).rejects.toThrow(/failed/);
  });

  it('F42x dual bank: sector 12 is encoded as SNB 0x10 and mass erase covers both banks', async () => {
    const { fake, drv, geo } = driverFor(0x419, 2048, (g) => new FakeF4(g));
    await drv.unlock();
    const s12 = sector(geo, 12);
    expect(s12.address).toBe(0x08100000);
    await drv.eraseSector(s12);
    expect(crWrites(fake, 0x40023c10).some((v) => ((v >> 3) & 0x1f) === 0x10 && v & 2)).toBe(true);
    expect(slice(fake.mem, 0x08100000, s12.size).every((x) => x === 0xff)).toBe(true);
    expect(fake.mem[0]).toBe(0); // sector 0 untouched
    expect(fake.mem[0x100000 + s12.size]).toBe(0);
    await drv.massErase();
    expect(fake.mem.every((x) => x === 0xff)).toBe(true);
    expect(fake.sr & 0xf2).toBe(0);
  });

  it('F405 single bank: mass erase does not set MER1', async () => {
    const { fake, drv } = driverFor(0x413, 1024, (g) => new FakeF4(g));
    await drv.unlock();
    await drv.massErase();
    expect(crWrites(fake, 0x40023c10).some((v) => v & (1 << 15))).toBe(false);
    expect(fake.mem.every((x) => x === 0xff)).toBe(true);
  });
});

describe('G0/G4/L4 flash driver (against a register model)', () => {
  it('G431: erases a 2 KB page and programs whole double words', async () => {
    const { fake, drv, geo } = driverFor(0x468, 128, (g) => new FakeG4(g.size, 2 * K, 11));
    await drv.unlock();
    const s = sector(geo, 10);
    await drv.eraseSector(s);
    expect(slice(fake.mem, s.address, s.size).every((x) => x === 0xff)).toBe(true);
    expect(fake.mem[s.address - FLASH - 1]).toBe(0);
    const data = pattern(2 * K, 4);
    await drv.program(s.address, data);
    expect(slice(fake.mem, s.address, data.length)).toEqual(Array.from(data));
    expect(fake.sr & 0x3fa).toBe(0);
    expect(fake.pending).toBe(false);
    expect(drv.unit).toBe(8);
  });

  it('reports PROGERR when a double word was not erased', async () => {
    const { drv } = driverFor(0x468, 128, (g) => new FakeG4(g.size, 2 * K, 11));
    await drv.unlock();
    await expect(drv.program(FLASH, pattern(8))).rejects.toThrow(/SR=0x/);
  });

  it('G47x dual bank: pages above 256 KB set BKER (bit 11) and restart at page 0', async () => {
    const { fake, drv, geo } = driverFor(0x469, 512, (g) => new FakeG4(g.size, 2 * K, 11, 256 * K));
    await drv.unlock();
    const s = geo.sectors.find((x) => x.address === 0x08040000 + 3 * 2 * K)!;
    await drv.eraseSector(s);
    const cr = crWrites(fake, 0x40022014).find((v) => v & 2)!;
    expect(cr & (1 << 11)).toBeTruthy();
    expect((cr >> 3) & 0xff).toBe(3);
    expect(slice(fake.mem, s.address, 2 * K).every((x) => x === 0xff)).toBe(true);
    expect(fake.mem[3 * 2 * K]).toBe(0); // the same page number in bank 1 is untouched
    await drv.massErase();
    expect(fake.mem.every((x) => x === 0xff)).toBe(true);
  });

  it('G0B1 dual bank uses BKER at bit 13', async () => {
    const { fake, drv, geo } = driverFor(0x467, 512, (g) => new FakeG4(g.size, 2 * K, 13, 256 * K));
    await drv.unlock();
    const s = geo.sectors.find((x) => x.address === 0x08040000)!;
    await drv.eraseSector(s);
    expect(crWrites(fake, 0x40022014).find((v) => v & 2)! & (1 << 13)).toBeTruthy();
    expect(slice(fake.mem, 0x08040000, 2 * K).every((x) => x === 0xff)).toBe(true);
    expect(fake.sr & 0x3fa).toBe(0);
  });

  it('L47x dual bank: last page of bank 2 and a write across the bank boundary', async () => {
    const { fake, drv, geo } = driverFor(0x415, 1024, (g) => new FakeG4(g.size, 2 * K, 11, 512 * K));
    await drv.unlock();
    await drv.eraseSector(sector(geo, 511));
    expect(slice(fake.mem, 0x080ff800, 2 * K).every((x) => x === 0xff)).toBe(true);
    await drv.eraseSector(sector(geo, 255));
    await drv.eraseSector(sector(geo, 256));
    const data = pattern(512, 9);
    await drv.program(0x08080000 - 256, data);
    expect(slice(fake.mem, 0x08080000 - 256, 512)).toEqual(Array.from(data));
    expect(fake.sr & 0x3fa).toBe(0);
  });

  it('L43x single bank: mass erase does not set MER2', async () => {
    const { fake, drv } = driverFor(0x435, 256, (g) => new FakeG4(g.size, 2 * K, 11));
    await drv.unlock();
    await drv.massErase();
    expect(crWrites(fake, 0x40022014).some((v) => v & (1 << 15))).toBe(false);
    expect(fake.mem.every((x) => x === 0xff)).toBe(true);
  });
});
