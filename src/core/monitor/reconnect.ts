/** Finding a serial port again after it was unplugged or re-enumerated. */

/** What identifies a USB serial port across re-plugging (Web Serial exposes no serial number). */
export interface PortId {
  usbVendorId?: number;
  usbProductId?: number;
}

export interface PortLike {
  getInfo(): PortId;
  readonly readable: unknown;
}

export interface SerialLike<P extends PortLike> {
  getPorts(): Promise<P[]>;
}

export const portId = (p: PortLike): PortId => {
  const i = p.getInfo();
  return { usbVendorId: i.usbVendorId, usbProductId: i.usbProductId };
};

/** True for two USB ports with the same VID:PID. Ports with no USB ids never match. */
export function samePort(a: PortId, b: PortId): boolean {
  return a.usbVendorId !== undefined && a.usbVendorId === b.usbVendorId && a.usbProductId === b.usbProductId;
}

export function portLabel(id: PortId): string {
  if (id.usbVendorId === undefined) return 'Serial port';
  const h = (n: number) => n.toString(16).padStart(4, '0');
  return `USB ${h(id.usbVendorId)}:${h(id.usbProductId ?? 0)}`;
}

/** Parses a stored PortId; null when it is not one. */
export function parsePortId(x: unknown): PortId | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  if (typeof o.usbVendorId !== 'number') return null;
  return { usbVendorId: o.usbVendorId, usbProductId: typeof o.usbProductId === 'number' ? o.usbProductId : undefined };
}

/** An already-granted port matching `id` that is not open, preferring `prefer` if it is still there. */
export async function findPort<P extends PortLike>(serial: SerialLike<P>, id: PortId, prefer?: P | null): Promise<P | null> {
  const ports = (await serial.getPorts()).filter((p) => !p.readable && samePort(portId(p), id));
  if (prefer && ports.includes(prefer)) return prefer;
  return ports[0] ?? null;
}

const abortError = () => new DOMException('Reconnect cancelled', 'AbortError');

/** Waits `ms`, or rejects with AbortError as soon as `signal` fires. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Polls the granted ports until one matching `id` is present and closed. Rejects with AbortError when `signal` fires. */
export async function waitForPort<P extends PortLike>(
  serial: SerialLike<P>,
  id: PortId,
  signal: AbortSignal,
  intervalMs = 500,
): Promise<P> {
  for (;;) {
    if (signal.aborted) throw abortError();
    const p = await findPort(serial, id);
    if (p) return p;
    await pause(intervalMs, signal);
  }
}
