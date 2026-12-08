export type LogLevel = 'debug' | 'info' | 'success' | 'warn' | 'error';

export interface LogEntry {
  time: Date;
  level: LogLevel;
  message: string;
}

export type LogSink = (entry: LogEntry) => void;

export class Logger {
  private sinks = new Set<LogSink>();

  subscribe(sink: LogSink): () => void {
    this.sinks.add(sink);
    return () => this.sinks.delete(sink);
  }

  log(level: LogLevel, message: string): void {
    const entry = { time: new Date(), level, message };
    for (const s of this.sinks) s(entry);
  }
  debug = (m: string) => this.log('debug', m);
  info = (m: string) => this.log('info', m);
  success = (m: string) => this.log('success', m);
  warn = (m: string) => this.log('warn', m);
  error = (m: string) => this.log('error', m);
}

/** A logger that discards everything; handy default for tests. */
export const nullLogger = new Logger();
