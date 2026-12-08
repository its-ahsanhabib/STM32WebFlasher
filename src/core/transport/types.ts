/** A byte-stream link (serial port, simulator) used by the UART bootloader client. */
export interface ByteTransport {
  write(data: Uint8Array): Promise<void>;
  /** Read exactly `n` bytes or throw TimeoutError. */
  read(n: number, timeoutMs: number, signal?: AbortSignal): Promise<Uint8Array>;
  /** Drop any bytes already received. */
  flushInput(): void;
  setSignals?(signals: { dataTerminalReady?: boolean; requestToSend?: boolean }): Promise<void>;
  close(): Promise<void>;
}
