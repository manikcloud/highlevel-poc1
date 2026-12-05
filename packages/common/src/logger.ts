export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogContext {
  locationId?: string;
  traceId?: string;
  [key: string]: unknown;
}

export interface Logger {
  debug(msg: string, ctx?: LogContext): void;
  info(msg: string, ctx?: LogContext): void;
  warn(msg: string, ctx?: LogContext): void;
  error(msg: string, ctx?: LogContext): void;
}

export function createLogger(service: string): Logger {
  function write(level: LogLevel, msg: string, ctx: LogContext = {}): void {
    const line: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      service,
      msg,
      ...ctx,
    };
    // Single JSON line per log event, on stdout.
    process.stdout.write(JSON.stringify(line) + "\n");
  }
  return {
    debug: (msg, ctx) => write("debug", msg, ctx),
    info: (msg, ctx) => write("info", msg, ctx),
    warn: (msg, ctx) => write("warn", msg, ctx),
    error: (msg, ctx) => write("error", msg, ctx),
  };
}
