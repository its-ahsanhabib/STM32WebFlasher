/** Base class for all flasher errors; `message` is always human-readable. */
export class FlasherError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}
export class TimeoutError extends FlasherError {}
export class ProtocolError extends FlasherError {}
export class NackError extends ProtocolError {}
export class CancelledError extends FlasherError {
  constructor() {
    super('Operation cancelled');
  }
}
export class UnsupportedError extends FlasherError {}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CancelledError();
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
