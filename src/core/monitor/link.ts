import { FlasherError } from '../util/errors';

/** An open byte stream for the serial monitor (Web Serial port or simulator). */
export interface MonitorLink {
  readonly name: string;
  write(data: Uint8Array): Promise<void>;
  setSignals?(s: { dataTerminalReady?: boolean; requestToSend?: boolean }): Promise<void>;
  /** Restarts the simulated firmware (the real target is reset through the programmer instead). */
  resetTarget?(): Promise<void>;
  close(): Promise<void>;
}

export interface SerialFormat {
  baudRate: number;
  dataBits: 7 | 8;
  parity: ParityType;
  stopBits: 1 | 2;
}

/** Opens a Web Serial port and pushes everything it receives to `onData`. */
export async function openSerialMonitor(
  port: SerialPort,
  fmt: SerialFormat,
  onData: (chunk: Uint8Array) => void,
  onClose: (error?: string) => void,
): Promise<MonitorLink> {
  try {
    await port.open({ ...fmt, flowControl: 'none', bufferSize: 65536 });
  } catch (e) {
    throw new FlasherError(
      `Cannot open the serial port: ${(e as Error).message}. Is it already open, for example by the UART bootloader connection or another program?`,
    );
  }
  let closing = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const pump = (async () => {
    let ended = false;
    while (port.readable && !closing && !ended) {
      reader = port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            ended = true; // stream finished: cancelled by close(), or the device is gone
            break;
          }
          if (value?.length) onData(value);
        }
      } catch (e) {
        if (closing) break;
        // Framing, parity and break errors are recoverable: take a new reader and go on.
        if ((e as DOMException).name === 'NetworkError') break;
      } finally {
        reader.releaseLock();
        reader = null;
      }
    }
    // The stream ended without close(): the device went away (unplugged or re-enumerated).
    if (!closing) {
      closing = true;
      await port.close().catch(() => undefined);
      onClose('The serial device was disconnected');
    }
  })();
  const info = port.getInfo();
  const name = info.usbVendorId ? `USB ${info.usbVendorId.toString(16).padStart(4, '0')}:${(info.usbProductId ?? 0).toString(16).padStart(4, '0')}` : 'Serial port';
  return {
    name,
    async write(data) {
      if (!port.writable) throw new FlasherError('The serial port is not writable');
      const w = port.writable.getWriter();
      try {
        await w.write(data);
      } finally {
        w.releaseLock();
      }
    },
    setSignals: (s) => port.setSignals(s),
    async close() {
      closing = true;
      await reader?.cancel().catch(() => undefined);
      await pump.catch(() => undefined);
      await port.close().catch(() => undefined);
      onClose();
    },
  };
}

const C = { E: '\x1b[0;31m', W: '\x1b[0;33m', I: '\x1b[0;32m', D: '', V: '', reset: '\x1b[0m' };

/** A pretend ESP-IDF style firmware, for trying the monitor without hardware. Echoes what it is sent. */
export function openSimulatedMonitor(onData: (chunk: Uint8Array) => void, onClose: (error?: string) => void): MonitorLink {
  const enc = new TextEncoder();
  let t0 = Date.now();
  let n = 0;
  const log = (lvl: keyof typeof C, tag: string, msg: string) => {
    const ms = Date.now() - t0;
    const color = C[lvl];
    onData(enc.encode(`${color}${lvl} (${ms}) ${tag}: ${msg}${color ? C.reset : ''}\r\n`));
  };
  // A HardFault dump like a typical fault handler prints: a precise bus error at a NULL+4 read.
  const fault = () => {
    log('E', 'fault', 'HardFault!');
    for (const l of [
      '  R0 = 0x00000000  R1 = 0x20000148  R2 = 0x00000004  R3 = 0x00000000',
      '  R12 = 0x00000000  LR = 0x0800064b  PC = 0x08000d3c  PSR = 0x21000000',
      '  CFSR = 0x00008200  HFSR = 0x40000000  BFAR = 0x00000004  MMFAR = 0x00000004',
      '  Stack: 0x0800035b 0x20000ff0 0x08000f11',
    ])
      onData(enc.encode(l + '\r\n'));
  };
  const boot = (cause: string) => {
    t0 = Date.now();
    n = 0;
    onData(enc.encode(`\r\nSTM32 boot, reset cause: ${cause}\r\n`));
    log('I', 'main', 'firmware v1.4.2 built Dec  9 2026');
    log('I', 'clock', 'SYSCLK 216 MHz, HCLK 216 MHz');
  };
  boot('POR');
  const timer = setInterval(() => {
    n++;
    log('I', 'adc', `ch0=${2048 + Math.round(900 * Math.sin(n / 6))} mV ch1=${1500 + Math.round(400 * Math.cos(n / 9))} mV`);
    if (n % 3 === 0) log('D', 'i2c', `read 0x48 reg 0x00 -> 0x${(n * 37 & 0xff).toString(16).padStart(2, '0')}`);
    if (n % 5 === 0) log('V', 'sched', `tick ${n}, idle 87%`);
    if (n % 7 === 0) log('W', 'net', `retry ${n / 7}: link down`);
    if (n % 13 === 0) log('E', 'sensor', `timeout waiting for DRDY (code ${0x40 + n})`);
    if (n % 9 === 0) onData(enc.encode(`plain printf line #${n}\r\n`));
  }, 200);
  return {
    name: 'Simulator',
    async write(data) {
      const s = new TextDecoder().decode(data).trim();
      if (s) setTimeout(() => log('I', 'console', `received "${s}"`), 30);
      if (s === 'fault') setTimeout(fault, 60);
    },
    async resetTarget() {
      boot('SYSRESETREQ');
    },
    async setSignals(sig) {
      const parts: string[] = [];
      if (sig.dataTerminalReady !== undefined) parts.push(`DTR=${sig.dataTerminalReady ? 1 : 0}`);
      if (sig.requestToSend !== undefined) parts.push(`RTS=${sig.requestToSend ? 1 : 0}`);
      setTimeout(() => log('I', 'console', `modem lines: ${parts.join(' ')}`), 20);
    },
    async close() {
      clearInterval(timer);
      onClose();
    },
  };
}
