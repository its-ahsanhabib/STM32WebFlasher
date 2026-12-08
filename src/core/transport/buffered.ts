import { CancelledError, TimeoutError } from '../util/errors';

/**
 * Receive-side byte queue with timed, exact-length reads.
 * Producers call `push()`; consumers `await take(n, timeout)`.
 */
export class ByteQueue {
  private chunks: Uint8Array[] = [];
  private length = 0;
  private waiter: (() => void) | null = null;
  private closedError: Error | null = null;

  push(data: Uint8Array): void {
    if (!data.length) return;
    this.chunks.push(data);
    this.length += data.length;
    this.waiter?.();
  }

  fail(err: Error): void {
    this.closedError = err;
    this.waiter?.();
  }

  clear(): void {
    this.chunks = [];
    this.length = 0;
  }

  get available(): number {
    return this.length;
  }

  private takeNow(n: number): Uint8Array {
    const out = new Uint8Array(n);
    let o = 0;
    while (o < n) {
      const c = this.chunks[0];
      const k = Math.min(c.length, n - o);
      out.set(c.subarray(0, k), o);
      o += k;
      if (k === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(k);
    }
    this.length -= n;
    return out;
  }

  async take(n: number, timeoutMs: number, signal?: AbortSignal): Promise<Uint8Array> {
    const deadline = Date.now() + timeoutMs;
    while (this.length < n) {
      if (this.closedError) throw this.closedError;
      if (signal?.aborted) throw new CancelledError();
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new TimeoutError(`Timeout waiting for ${n} byte(s) (got ${this.length})`);
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, remaining);
        const onAbort = () => done();
        signal?.addEventListener('abort', onAbort, { once: true });
        function done() {
          clearTimeout(t);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }
        this.waiter = () => {
          this.waiter = null;
          done();
        };
      });
    }
    return this.takeNow(n);
  }
}
