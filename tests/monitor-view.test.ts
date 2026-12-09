import { describe, expect, it, vi } from 'vitest';
import { MonitorLine, MonitorSession } from '../src/core/monitor/session';
import { asciiOf, hexOf, hexRows } from '../src/core/monitor/hexrows';
import { cleanRules, compileRules } from '../src/core/monitor/highlight';
import { deltaTime, formatLogLine, LineRecorder } from '../src/core/monitor/recorder';

const enc = new TextEncoder();

describe('session raw log and line numbers', () => {
  it('numbers lines, tells listeners, and keeps raw bytes both ways', () => {
    const s = new MonitorSession();
    const seen: MonitorLine[] = [];
    const off = s.onLine((l) => seen.push(l));
    s.feed(enc.encode('E (1) a: x\r\nhal'), 1000);
    s.sent(enc.encode('go\r\n'), 1001);
    s.note('go', 'tx', 1001);
    s.feed(enc.encode('f\n'), 1002);
    expect(seen.map((l) => [l.seq, l.kind, l.text])).toEqual([
      [1, 'rx', 'E (1) a: x'],
      [2, 'tx', 'go'],
      [3, 'rx', 'half'],
    ]);
    expect(s.raw.map((c) => [c.dir, c.offset, c.bytes.length])).toEqual([
      ['rx', 0, 15],
      ['tx', 0, 4],
      ['rx', 15, 2],
    ]);
    off();
    s.feed(enc.encode('more\n'));
    expect(seen).toHaveLength(3);
  });

  it('keeps about the last 1 MiB of raw bytes', () => {
    const s = new MonitorSession();
    const block = new Uint8Array(100_000).fill(0x41);
    for (let i = 0; i < 15; i++) s.feed(block);
    const total = s.raw.reduce((n, c) => n + c.bytes.length, 0);
    expect(total).toBeLessThanOrEqual(1 << 20);
    expect(total).toBeGreaterThan((1 << 20) - 100_000);
    expect(s.raw.at(-1)!.offset).toBe(1_400_000);
  });
});

describe('hex rows', () => {
  const chunk = (dir: 'rx' | 'tx', offset: number, bytes: number[], at = 0) => ({ at, dir, offset, bytes: Uint8Array.from(bytes) });

  it('runs chunks on in 16-byte rows and starts a new row when the direction changes', () => {
    const rows = hexRows([
      chunk('rx', 0, Array.from({ length: 10 }, (_, i) => i), 1),
      chunk('rx', 10, Array.from({ length: 10 }, (_, i) => 10 + i), 2),
      chunk('tx', 0, [0x61, 0x0d, 0x0a], 3),
      chunk('rx', 20, [0xff], 4),
    ]);
    expect(rows.map((r) => [r.dir, r.offset, r.bytes.length, r.at])).toEqual([
      ['rx', 0, 16, 1],
      ['rx', 16, 4, 2],
      ['tx', 0, 3, 3],
      ['rx', 20, 1, 4],
    ]);
    expect(Array.from(rows[1].bytes)).toEqual([16, 17, 18, 19]);
  });

  it('returns only the tail and formats bytes', () => {
    const big = Array.from({ length: 50 }, (_, i) => chunk('rx', i * 16, new Array(16).fill(i)));
    const rows = hexRows(big, 5);
    expect(rows).toHaveLength(5);
    expect(rows[0].offset).toBe(45 * 16);
    expect(hexOf(10)).toBe('0a');
    expect([0x41, 0x0a, 0x7f, 0x20].map(asciiOf).join('')).toBe('A·· ');
  });
});

describe('highlight rules', () => {
  it('uses the first matching rule, ignores case, ANSI and bad patterns', () => {
    const m = compileRules([
      { pattern: '(', color: 'red' },
      { pattern: 'timeout', color: 'orange' },
      { pattern: 'time', color: 'blue' },
    ]);
    expect(m('E (5) i2c: TIMEOUT on bus')).toBe('orange');
    expect(m('\x1b[0;32mI (5) rtc: time set\x1b[0m')).toBe('blue');
    expect(m('nothing here')).toBeNull();
    expect(compileRules([])('x')).toBeNull();
    expect(cleanRules([{ pattern: 'a', color: 'green' }, { pattern: '', color: 'red' }, { pattern: 'b', color: 'pink' }, 7])).toEqual([
      { pattern: 'a', color: 'green' },
    ]);
  });
});

describe('recording to a file', () => {
  it('formats times and lines', () => {
    expect(deltaTime(4)).toBe('+0.004');
    expect(deltaTime(12_500)).toBe('+12.500');
    expect(deltaTime(62_300)).toBe('+1:02.300');
    expect(deltaTime(-1)).toBe('+?');
    const at = new Date(2026, 11, 9, 14, 3, 27, 91).getTime();
    expect(formatLogLine({ at, text: '\x1b[0;31mE (1) x: bad\x1b[0m', kind: 'rx', level: 'E' })).toBe('14:03:27.091  E (1) x: bad');
    expect(formatLogLine({ at, text: 'reboot', kind: 'tx', level: null })).toBe('14:03:27.091  > reboot');
  });

  it('batches writes and flushes the rest on close', async () => {
    vi.useFakeTimers();
    try {
      const writes: string[] = [];
      let closed = false;
      const rec = new LineRecorder({ write: async (d) => void writes.push(d), close: async () => void (closed = true) }, undefined, 500);
      const line = (text: string): MonitorLine => ({ at: 0, text, kind: 'rx', level: null });
      rec.add(line('a'));
      rec.add(line('b'));
      expect(writes).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(500);
      expect(writes).toHaveLength(1);
      expect(writes[0].split('\n').filter(Boolean)).toHaveLength(2);
      rec.add(line('c'));
      await rec.close();
      expect(writes).toHaveLength(2);
      expect(writes[1]).toMatch(/ c\n$/);
      expect(closed).toBe(true);
      expect(rec.lines).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops and reports when the file cannot be written', async () => {
    const errors: unknown[] = [];
    const rec = new LineRecorder({ write: async () => Promise.reject(new Error('disk full')), close: async () => undefined }, (e) => errors.push(e), 50);
    rec.add({ at: 0, text: 'x', kind: 'rx', level: null });
    await rec.flush();
    rec.add({ at: 0, text: 'y', kind: 'rx', level: null });
    await rec.close();
    expect(errors).toHaveLength(1);
    expect(rec.lines).toBe(1); // nothing more is queued after a failure
  });
});
