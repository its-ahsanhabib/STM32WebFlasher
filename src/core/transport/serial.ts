import { FlasherError, UnsupportedError } from '../util/errors';
import { ByteQueue } from './buffered';
import { ByteTransport } from './types';

export interface SerialOptions {
  baudRate: number;
  parity: ParityType; // 'even' for the STM32 bootloader
}

export function isWebSerialSupported(): boolean {
  return typeof navigator !== 'undefined' && 'serial' in navigator;
}

/** Ask the user to pick a serial port (must be called from a user gesture). */
export async function requestSerialPort(): Promise<SerialPort> {
  if (!isWebSerialSupported()) throw new UnsupportedError('Web Serial is not available in this browser. Use Chrome or Edge.');
  return navigator.serial.requestPort();
}

/** Web Serial implementation of ByteTransport with a background read pump. */
export class SerialTransport implements ByteTransport {
  private queue = new ByteQueue();
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private pump: Promise<void> | null = null;
  private closing = false;

  private constructor(private port: SerialPort) {}

  static async open(port: SerialPort, opts: SerialOptions): Promise<SerialTransport> {
    try {
      await port.open({ baudRate: opts.baudRate, parity: opts.parity, dataBits: 8, stopBits: 1, flowControl: 'none', bufferSize: 4096 });
    } catch (e) {
      throw new FlasherError(`Cannot open serial port: ${(e as Error).message}. Is another program (terminal, IDE) using it?`);
    }
    const t = new SerialTransport(port);
    t.startPump();
    return t;
  }

  private startPump() {
    this.pump = (async () => {
      while (this.port.readable && !this.closing) {
        this.reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            if (value) this.queue.push(value);
          }
        } catch (e) {
          // Framing/parity/break errors are recoverable: loop re-acquires the reader.
          if (this.closing) break;
          const name = (e as DOMException).name;
          if (name === 'NetworkError') {
            this.queue.fail(new FlasherError('Serial device disconnected'));
            break;
          }
        } finally {
          this.reader.releaseLock();
          this.reader = null;
        }
      }
    })();
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this.port.writable) throw new FlasherError('Serial port is not writable');
    const w = this.port.writable.getWriter();
    try {
      await w.write(data);
    } finally {
      w.releaseLock();
    }
  }

  read(n: number, timeoutMs: number, signal?: AbortSignal): Promise<Uint8Array> {
    return this.queue.take(n, timeoutMs, signal);
  }

  flushInput(): void {
    this.queue.clear();
  }

  async setSignals(signals: { dataTerminalReady?: boolean; requestToSend?: boolean }): Promise<void> {
    await this.port.setSignals(signals);
  }

  async close(): Promise<void> {
    this.closing = true;
    try {
      await this.reader?.cancel();
    } catch {
      /* ignore */
    }
    await this.pump?.catch(() => undefined);
    try {
      await this.port.close();
    } catch {
      /* already closed */
    }
  }
}
