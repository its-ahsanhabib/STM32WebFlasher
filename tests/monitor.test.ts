import { describe, expect, it } from 'vitest';
import { parseLogLine } from '../src/core/monitor/logline';
import { MonitorSession } from '../src/core/monitor/session';

const enc = new TextEncoder();

describe('log level detection', () => {
  it('reads ESP-IDF lines, with or without colours, and their tag', () => {
    expect(parseLogLine('E (1234) wifi: connect failed')).toEqual({ level: 'E', tag: 'wifi', format: 'esp-idf' });
    expect(parseLogLine('\x1b[0;33mW (56) net: retry\x1b[0m')).toEqual({ level: 'W', tag: 'net', format: 'esp-idf' });
    expect(parseLogLine('I (12:01:02.345) main: up')).toMatchObject({ level: 'I', tag: 'main' });
    expect(parseLogLine('V (9) sched: tick')).toMatchObject({ level: 'V', tag: 'sched' });
  });

  it('reads Zephyr lines', () => {
    expect(parseLogLine('[00:00:01.234,567] <wrn> net_if: no carrier')).toEqual({ level: 'W', tag: 'net_if', format: 'zephyr' });
  });

  it('finds upper-case level words and leading markers', () => {
    expect(parseLogLine('[ 1113.081] #7859 WARN  main loop jitter').level).toBe('W');
    expect(parseLogLine('[ERROR] flash write failed').level).toBe('E');
    expect(parseLogLine('error: bad crc').level).toBe('E');
    expect(parseLogLine('<debug> state=3').level).toBe('D');
    expect(parseLogLine('HardFault at 0x08001234').level).toBeNull(); // mixed-case word: not a level
    expect(parseLogLine('HARDFAULT at 0x08001234').level).toBe('E');
  });

  it('leaves ordinary text alone', () => {
    expect(parseLogLine('error count = 0').level).toBeNull(); // lower-case word mid-sentence is not a level
    expect(parseLogLine('Information is power').level).toBeNull();
    expect(parseLogLine('adc=1560 mV').level).toBeNull();
  });
});

describe('monitor session', () => {
  it('splits lines on LF, CRLF and lone CR, across chunks and UTF-8 boundaries', () => {
    const s = new MonitorSession();
    const data = enc.encode('a\r\nb\nc\rd\n°C\n');
    for (let i = 0; i < data.length; i++) s.feed(data.subarray(i, i + 1));
    expect(s.lines.map((l) => l.text)).toEqual(['a', 'b', 'c', 'd', '°C']);
  });

  it('keeps empty lines but not the gap inside CRLF', () => {
    const s = new MonitorSession();
    s.feed(enc.encode('x\r\n\r\ny\n'));
    expect(s.lines.map((l) => l.text)).toEqual(['x', '', 'y']);
  });

  it('counts levels and tags and shows the unfinished line', () => {
    const s = new MonitorSession();
    s.feed(enc.encode('E (1) a: x\nW (2) b: y\nE (3) a: z\nI (4) a: par'));
    expect(s.levelCounts).toMatchObject({ E: 2, W: 1, I: 0 });
    expect([...s.tags]).toEqual([['a', 2], ['b', 1]]);
    expect(s.pending()).toMatchObject({ text: 'I (4) a: par', level: 'I' });
  });

  it('caps the buffer', () => {
    const s = new MonitorSession(5);
    s.feed(enc.encode('1\n2\n3\n4\n5\n6\n7\n'));
    expect(s.lines.map((l) => l.text)).toEqual(['3', '4', '5', '6', '7']);
    expect(s.dropped).toBe(2);
  });
});
