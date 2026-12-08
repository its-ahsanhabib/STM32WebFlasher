import { describe, expect, it } from 'vitest';
import { createFlashDriver, DebugAccess } from '../src/core/protocols/stlink/flash-drivers';
import { findDevice } from '../src/core/targets/devices';
import { assertImageInFlash, describeFlash, H7_BANK2, planErase } from '../src/core/targets/geometry';
import { MemoryImage } from '../src/core/formats';

const K = 1024;
const BASE = 0x52002000;
const KEY1 = 0x45670123;
const KEY2 = 0xcdef89ab;
const SR = { WBNE: 1 << 1, PGSERR: 1 << 18, INCERR: 1 << 21 };

interface BankState {
  locked: boolean;
  keyStage: number;
  cr: number;
  sr: number;
  /** Partially filled flash word: address and bytes written so far. */
  buf: { addr: number; bytes: number[] } | null;
}

/**
 * Register-level model of the STM32H7 flash interface (RM0433 / RM0455) behind a probe.
 * Operations complete instantly; misuse sets the error flags the hardware would set.
 */
class FakeH7 implements DebugAccess {
  readonly mem = new Map<number, Uint8Array>(); // bank base -> contents
  readonly banks: BankState[];
  writeTransfers = 0;
  readonly v: { word: number; sector: number; bankBytes: number; startBit: number; snbShift: number; snbBits: number };

  constructor(kind: 'h74' | 'h7a', bankBytes: number, dual: boolean) {
    this.v = kind === 'h74'
      ? { word: 32, sector: 128 * K, bankBytes, startBit: 7, snbShift: 8, snbBits: 3 }
      : { word: 16, sector: 8 * K, bankBytes, startBit: 5, snbShift: 6, snbBits: 7 };
    this.mem.set(0x08000000, new Uint8Array(bankBytes).fill(0x00)); // pretend fully programmed
    if (dual) this.mem.set(H7_BANK2, new Uint8Array(bankBytes).fill(0x00));
    this.banks = [...this.mem.keys()].map(() => ({ locked: true, keyStage: 0, cr: 0, sr: 0, buf: null }));
  }

  private bankFor(a: number): [number, Uint8Array, number] {
    const bases = [...this.mem.keys()];
    for (let i = 0; i < bases.length; i++) {
      const m = this.mem.get(bases[i])!;
      if (a >= bases[i] && a < bases[i] + m.length) return [i, m, a - bases[i]];
    }
    throw new Error(`bus fault at 0x${a.toString(16)}`);
  }

  async readReg32(a: number): Promise<number> {
    const bank = this.banks[(a - BASE) >> 8];
    const off = (a - BASE) & 0xff;
    if (off === 0x0c) return bank.cr | (bank.locked ? 1 : 0);
    if (off === 0x10) return bank.sr | (bank.buf ? SR.WBNE : 0);
    throw new Error(`unmodelled read 0x${a.toString(16)}`);
  }

  async writeReg32(a: number, v: number): Promise<void> {
    const bi = (a - BASE) >> 8;
    const bank = this.banks[bi];
    const off = (a - BASE) & 0xff;
    if (off === 0x04) {
      if (bank.keyStage === 0 && v === KEY1) bank.keyStage = 1;
      else if (bank.keyStage === 1 && v === KEY2) {
        bank.locked = false;
        bank.keyStage = 0;
      } else bank.keyStage = 0;
      return;
    }
    if (off === 0x14) {
      bank.sr &= ~v;
      return;
    }
    if (off !== 0x0c) throw new Error(`unmodelled write 0x${a.toString(16)}`);
    if (v & 1) {
      bank.locked = true;
      return;
    }
    if (bank.locked) return; // CR is write-protected while locked
    bank.cr = v;
    if (v & (1 << this.v.startBit)) {
      const m = this.mem.get([...this.mem.keys()][bi])!;
      if (v & (1 << 3)) m.fill(0xff); // BER
      else if (v & (1 << 2)) {
        const snb = (v >> this.v.snbShift) & ((1 << this.v.snbBits) - 1);
        m.fill(0xff, snb * this.v.sector, (snb + 1) * this.v.sector);
      }
      bank.cr &= ~(1 << this.v.startBit);
    }
  }

  async writeMem32(a: number, data: Uint8Array): Promise<void> {
    this.writeTransfers++;
    for (let i = 0; i < data.length; i += 4) {
      const addr = a + i;
      const [bi, m, off] = this.bankFor(addr);
      const bank = this.banks[bi];
      if (!(bank.cr & 2)) {
        bank.sr |= SR.PGSERR; // write to flash without PG
        continue;
      }
      const wordAddr = addr - (addr % this.v.word);
      if (bank.buf && bank.buf.addr !== wordAddr) bank.sr |= SR.INCERR; // switched word mid-buffer
      if (!bank.buf || bank.buf.addr !== wordAddr) bank.buf = { addr: wordAddr, bytes: [] };
      bank.buf.bytes.push(...data.subarray(i, i + 4));
      if (bank.buf.bytes.length === this.v.word) {
        const start = off - (off % this.v.word);
        bank.buf.bytes.forEach((b, k) => (m[start + k] &= b));
        bank.buf = null;
      }
    }
  }

  async writeMem16(): Promise<void> {
    throw new Error('H7 must not use 16-bit writes');
  }
}

const pattern = (n: number, seed = 0) => new Uint8Array(n).map((_, i) => (i * 13 + seed) & 0xff);

function setup(pid: number, flashKB: number) {
  const dev = findDevice(pid)!;
  const geo = dev.layout(flashKB * K);
  const dual = geo.sectors.some((s) => s.address >= H7_BANK2);
  const bankBytes = dual ? (flashKB * K) / 2 : flashKB * K;
  const fake = new FakeH7(pid === 0x480 ? 'h7a' : 'h74', bankBytes, dual);
  const drv = createFlashDriver(fake, dev, geo);
  return { fake, drv, geo };
}

describe('H7 flash layout', () => {
  it('H74x 2 MB: 16 x 128 KB, bank 2 sectors numbered 8.. at 0x08100000', () => {
    const geo = findDevice(0x450)!.layout(2048 * K);
    expect(geo.sectors).toHaveLength(16);
    expect(geo.sectors[8]).toEqual({ index: 8, address: H7_BANK2, size: 128 * K });
  });

  it('H74x 1 MB keeps bank 2 at 0x08100000 and rejects the hole', () => {
    const geo = findDevice(0x450)!.layout(1024 * K);
    expect(geo.sectors.map((s) => s.index)).toEqual([0, 1, 2, 3, 8, 9, 10, 11]);
    expect(describeFlash(geo)).toBe('0x08000000..0x0807FFFF, 0x08100000..0x0817FFFF');
    expect(() => assertImageInFlash(geo, new MemoryImage([{ address: 0x08080000, data: new Uint8Array(32) }]))).toThrow(/outside flash/);
    const img = new MemoryImage([{ address: H7_BANK2, data: new Uint8Array(32) }]);
    expect(() => assertImageInFlash(geo, img)).not.toThrow();
    expect(planErase(geo, img).map((s) => s.index)).toEqual([8]);
  });

  it('H72x/73x is single bank, H7B0 (128 KB) is single bank', () => {
    expect(findDevice(0x483)!.layout(1024 * K).sectors.every((s) => s.address < H7_BANK2)).toBe(true);
    expect(findDevice(0x480)!.layout(128 * K).sectors).toHaveLength(16);
  });
});

describe('H7 flash driver (against a register model)', () => {
  it('refuses to program while locked', async () => {
    const { drv } = setup(0x450, 2048);
    await expect(drv.program(0x08000000, pattern(32))).rejects.toThrow(/Flash program at 0x08000000 failed/);
  });

  it('erases the right sector in the right bank (H74x)', async () => {
    const { fake, drv, geo } = setup(0x450, 2048);
    await drv.unlock();
    await drv.eraseSector(geo.sectors.find((s) => s.index === 9)!); // bank 2, local sector 1
    const b1 = fake.mem.get(0x08000000)!;
    const b2 = fake.mem.get(H7_BANK2)!;
    expect(b1.every((x) => x === 0)).toBe(true);
    expect(b2[128 * K - 1]).toBe(0x00);
    expect(b2[128 * K]).toBe(0xff);
    expect(b2[256 * K - 1]).toBe(0xff);
    expect(b2[256 * K]).toBe(0x00);
  });

  it('programs across the bank boundary in whole flash words', async () => {
    const { fake, drv } = setup(0x450, 2048);
    await drv.unlock();
    await drv.massErase();
    const start = H7_BANK2 - 64;
    const data = pattern(160, 5);
    await drv.program(start, data);
    const b1 = fake.mem.get(0x08000000)!;
    const b2 = fake.mem.get(H7_BANK2)!;
    expect(Array.from(b1.subarray(b1.length - 64))).toEqual(Array.from(data.subarray(0, 64)));
    expect(Array.from(b2.subarray(0, 96))).toEqual(Array.from(data.subarray(64)));
    expect(fake.banks.every((b) => b.sr === 0 && b.buf === null && !(b.cr & 2))).toBe(true);
  });

  it('skips erased (all-0xFF) words', async () => {
    const { fake, drv } = setup(0x450, 2048);
    await drv.unlock();
    await drv.massErase();
    const data = new Uint8Array(32 * 10).fill(0xff);
    data[0] = 1;
    data[32 * 9] = 2;
    await drv.program(0x08000000, data);
    expect(fake.writeTransfers).toBe(2);
  });

  it('rejects writes that are not whole flash words', async () => {
    const { drv } = setup(0x450, 2048);
    await drv.unlock();
    await expect(drv.program(0x08000010, pattern(32))).rejects.toThrow(/32-byte flash words/);
    expect(drv.unit).toBe(32);
  });

  it('H7A3: 16-byte words, 8 KB sectors, bank-2 sector field at bit 6', async () => {
    const { fake, drv, geo } = setup(0x480, 2048);
    expect(drv.unit).toBe(16);
    await drv.unlock();
    const s = geo.sectors.find((x) => x.address === H7_BANK2 + 2 * 8 * K)!;
    expect(s.index).toBe(130);
    await drv.eraseSector(s);
    const b2 = fake.mem.get(H7_BANK2)!;
    expect(b2[16 * K - 1]).toBe(0x00);
    expect(b2[16 * K]).toBe(0xff);
    expect(b2[24 * K]).toBe(0x00);
    await drv.program(s.address, pattern(48, 9));
    expect(Array.from(b2.subarray(16 * K, 16 * K + 48))).toEqual(Array.from(pattern(48, 9)));
    expect(fake.banks[1].sr).toBe(0);
  });

  it('H72x single bank: mass erase touches only bank 1 registers', async () => {
    const { fake, drv } = setup(0x483, 1024);
    await drv.unlock();
    await drv.massErase();
    expect(fake.banks).toHaveLength(1);
    expect(fake.mem.get(0x08000000)!.every((x) => x === 0xff)).toBe(true);
  });
});
