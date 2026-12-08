import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Logger, LogEntry } from '../core/util/log';
import { Progress } from '../core/util/progress';
import { CancelledError, errorMessage } from '../core/util/errors';
import { Programmer, TargetInfo } from '../core/flasher/types';
import { Ctx } from '../core/flasher/operations';

const MAX_LOG = 2000;

/** App-wide session state: one connected programmer, a log, one running job at a time. */
export function useFlasher() {
  const logger = useMemo(() => new Logger(), []);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [target, setTarget] = useState<TargetInfo | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const programmer = useRef<Programmer | null>(null);
  const abort = useRef<AbortController | null>(null);

  useEffect(
    () =>
      logger.subscribe((e) =>
        setLogs((l) => (l.length >= MAX_LOG ? [...l.slice(-MAX_LOG / 2), e] : [...l, e])),
      ),
    [logger],
  );

  /** Run one job with busy flag, progress, cancellation and error logging. Returns undefined on failure. */
  const run = useCallback(
    async <T,>(label: string, job: (ctx: Ctx) => Promise<T>): Promise<T | undefined> => {
      const p = programmer.current;
      if (!p || !target) {
        logger.error('Not connected');
        return undefined;
      }
      const ac = new AbortController();
      abort.current = ac;
      setBusy(label);
      setProgress(null);
      let last = 0;
      try {
        return await job({
          p,
          target,
          log: logger,
          signal: ac.signal,
          progress: (x) => {
            const now = performance.now();
            if (now - last > 50 || x.done >= x.total) {
              last = now;
              setProgress(x);
            }
          },
        });
      } catch (e) {
        if (e instanceof CancelledError) logger.warn(`${label}: cancelled`);
        else logger.error(`${label} failed: ${errorMessage(e)}`);
        return undefined;
      } finally {
        abort.current = null;
        setBusy(null);
      }
    },
    [logger, target],
  );

  const connect = useCallback(
    async (make: () => Promise<Programmer>) => {
      setBusy('Connecting');
      setProgress(null);
      let p: Programmer | null = null;
      try {
        p = await make();
        logger.info(`Connecting via ${p.kind.toUpperCase()}…`);
        const info = await p.connect(logger);
        programmer.current = p;
        setTarget(info);
        logger.success(`Connected: ${info.name}`);
      } catch (e) {
        if ((e as DOMException)?.name === 'NotFoundError') logger.warn('No device selected');
        else logger.error(`Connect failed: ${errorMessage(e)}`);
        await p?.disconnect().catch(() => undefined);
      } finally {
        setBusy(null);
      }
    },
    [logger],
  );

  const disconnect = useCallback(async () => {
    abort.current?.abort();
    const p = programmer.current;
    programmer.current = null;
    setTarget(null);
    setProgress(null);
    if (p) {
      await p.disconnect().catch(() => undefined);
      logger.info('Disconnected');
    }
  }, [logger]);

  const cancel = useCallback(() => abort.current?.abort(), []);
  const clearLog = useCallback(() => setLogs([]), []);

  return { logger, logs, target, busy, progress, connect, disconnect, run, cancel, clearLog, programmer };
}

export type Flasher = ReturnType<typeof useFlasher>;
