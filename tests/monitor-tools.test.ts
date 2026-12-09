import { describe, expect, it, vi } from 'vitest';
import { CommandHistory, cleanSavedCommands } from '../src/core/monitor/history';
import { findPort, parsePortId, pause, portLabel, samePort, waitForPort } from '../src/core/monitor/reconnect';
import { openSerialMonitor, openSimulatedMonitor } from '../src/core/monitor/link';

describe('command history', () => {
  it('walks back and forward and keeps the line being typed', () => {
    const h = new CommandHistory(['a', 'b', 'c']);
    expect(h.up('dra')).toBe('c');
    expect(h.up('c')).toBe('b');
    expect(h.up('b')).toBe('a');
    expect(h.up('a')).toBeNull(); // oldest
    expect(h.down()).toBe('b');
    expect(h.down()).toBe('c');
    expect(h.down()).toBe('dra'); // back to the draft
    expect(h.down()).toBeNull();
  });

  it('moves a repeated command to the end, ignores empty ones and keeps at most max', () => {
    const h = new CommandHistory([], 3);
    for (const c of ['x', 'y', '', 'x', 'z', 'w']) h.push(c);
    expect(h.list()).toEqual(['x', 'z', 'w']);
    expect(h.up('')).toBe('w');
    h.push('q'); // sending resets the position
    expect(h.up('')).toBe('q');
  });

  it('cleans stored history and saved commands', () => {
    expect(new CommandHistory(['a', '', 5 as unknown as string, 'b']).list()).toEqual(['a', 'b']);
    expect(cleanSavedCommands([{ label: ' Status ', text: 'status' }, { label: '', text: 'reboot' }, { label: 'x', text: '' }, null, 'junk'])).toEqual([
      { label: 'Status', text: 'status' },
      { label: 'reboot', text: 'reboot' },
    ]);
    expect(cleanSavedCommands({})).toEqual([]);
  });
});

class FakePort {
  readable: unknown = null;
  constructor(public vid?: number, public pid?: number) {}
  getInfo() {
    return { usbVendorId: this.vid, usbProductId: this.pid };
  }
}

describe('finding a port again', () => {
  const stlink = { usbVendorId: 0x0483, usbProductId: 0x374b };

  it('matches by USB VID:PID only', () => {
    expect(samePort(stlink, { usbVendorId: 0x0483, usbProductId: 0x374b })).toBe(true);
    expect(samePort(stlink, { usbVendorId: 0x0483, usbProductId: 0x3748 })).toBe(false);
    expect(samePort({}, {})).toBe(false); // built-in ports have no ids and are never matched
    expect(portLabel(stlink)).toBe('USB 0483:374b');
    expect(parsePortId({ usbVendorId: 1155, usbProductId: 14155 })).toEqual(stlink);
    expect(parsePortId({ usbProductId: 1 })).toBeNull();
    expect(parsePortId('x')).toBeNull();
  });

  it('skips ports that are open and prefers the one used before', async () => {
    const a = new FakePort(0x0483, 0x374b);
    const b = new FakePort(0x0483, 0x374b);
    const other = new FakePort(0x10c4, 0xea60);
    const serial = { getPorts: async () => [other, a, b] };
    expect(await findPort(serial, stlink)).toBe(a);
    expect(await findPort(serial, stlink, b)).toBe(b);
    a.readable = {};
    expect(await findPort(serial, stlink, a)).toBe(b);
    b.readable = {};
    expect(await findPort(serial, stlink)).toBeNull();
  });

  it('waits until the port is back, and can be cancelled', async () => {
    vi.useFakeTimers();
    try {
      const ports: FakePort[] = [];
      const serial = { getPorts: async () => ports };
      const p = waitForPort(serial, stlink, new AbortController().signal, 500);
      await vi.advanceTimersByTimeAsync(1600);
      const back = new FakePort(0x0483, 0x374b);
      ports.push(back);
      await vi.advanceTimersByTimeAsync(600);
      await expect(p).resolves.toBe(back);

      const ac = new AbortController();
      const q = waitForPort({ getPorts: async () => [] }, stlink, ac.signal, 500);
      const caught = q.catch((e) => e.name);
      await vi.advanceTimersByTimeAsync(700);
      ac.abort();
      expect(await caught).toBe('AbortError');
      await expect(pause(10, ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      vi.useRealTimers();
    }
  });
});

/** A Web Serial port whose incoming stream the test controls. */
function streamPort() {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const port = {
    readable: null as ReadableStream<Uint8Array> | null,
    writable: null,
    closed: 0,
    async open() {
      port.readable = new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) });
    },
    async close() {
      port.closed++;
      port.readable = null;
    },
    getInfo: () => ({ usbVendorId: 0x0483, usbProductId: 0x374b }),
    setSignals: async () => undefined,
  };
  return { port, ctl: () => ctl };
}

const fmt = { baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1 } as const;
const settle = () => new Promise((r) => setTimeout(r, 10));

describe('serial monitor link', () => {
  it('reports a device that went away, whether the stream errors or just ends', async () => {
    for (const end of ['network-error', 'done'] as const) {
      const { port, ctl } = streamPort();
      const got: number[] = [];
      const closes: (string | undefined)[] = [];
      const link = await openSerialMonitor(port as unknown as SerialPort, fmt, (c) => got.push(...c), (e) => closes.push(e));
      expect(link.name).toBe('USB 0483:374b');
      ctl().enqueue(new Uint8Array([65, 66]));
      await settle();
      if (end === 'done') ctl().close();
      else ctl().error(new DOMException('lost', 'NetworkError'));
      await settle();
      expect(got).toEqual([65, 66]);
      expect(closes).toEqual(['The serial device was disconnected']);
      expect(port.closed).toBe(1); // the dead port is closed so it can be reopened
    }
  });

  it('closes quietly when asked to', async () => {
    const { port } = streamPort();
    const closes: (string | undefined)[] = [];
    const link = await openSerialMonitor(port as unknown as SerialPort, fmt, () => undefined, (e) => closes.push(e));
    await link.close();
    expect(closes).toEqual([undefined]);
    expect(port.closed).toBe(1);
  });

  it('simulated firmware prints its boot banner again on reset', async () => {
    const text: string[] = [];
    const dec = new TextDecoder();
    const link = openSimulatedMonitor((c) => text.push(dec.decode(c)), () => undefined);
    expect(text.join('')).toContain('reset cause: POR');
    await link.resetTarget!();
    expect(text.join('')).toContain('reset cause: SYSRESETREQ');
    await link.close();
  });
});
