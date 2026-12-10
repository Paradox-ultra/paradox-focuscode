import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { ensureDir } from "./fs.ts";
import { redactText, redactValue } from "./redact.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  ts: string;
  level: LogLevel;
  event: string;
  message: string;
  data?: unknown;
}

export interface Logger {
  debug(event: string, message: string, data?: unknown): void;
  info(event: string, message: string, data?: unknown): void;
  warn(event: string, message: string, data?: unknown): void;
  error(event: string, message: string, data?: unknown): void;
}

/** Structured JSONL logger. Every entry is redacted before it touches disk. */
export class FileLogger implements Logger {
  constructor(
    private readonly logsDir: string,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private write(level: LogLevel, event: string, message: string, data?: unknown): void {
    const now = this.clock();
    const entry: LogEntry = { ts: now.toISOString(), level, event, message: redactText(message) };
    if (data !== undefined) entry.data = redactValue(data);
    try {
      ensureDir(this.logsDir);
      appendFileSync(this.fileFor(now), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch {
      // Logging must never crash the app.
    }
  }

  fileFor(date: Date): string {
    return join(this.logsDir, `paradox-${date.toISOString().slice(0, 10)}.log`);
  }

  debug(event: string, message: string, data?: unknown) {
    this.write("debug", event, message, data);
  }
  info(event: string, message: string, data?: unknown) {
    this.write("info", event, message, data);
  }
  warn(event: string, message: string, data?: unknown) {
    this.write("warn", event, message, data);
  }
  error(event: string, message: string, data?: unknown) {
    this.write("error", event, message, data);
  }
}

export const nullLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

export function listLogFiles(logsDir: string): string[] {
  if (!existsSync(logsDir)) return [];
  return readdirSync(logsDir)
    .filter((f) => /^paradox-\d{4}-\d{2}-\d{2}\.log$/.test(f))
    .sort()
    .map((f) => join(logsDir, f));
}

export function readRecentLogEntries(logsDir: string, limit: number): LogEntry[] {
  const files = listLogFiles(logsDir).reverse();
  const out: LogEntry[] = [];
  for (const file of files) {
    const lines = readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean).reverse();
    for (const line of lines) {
      try {
        out.push(JSON.parse(line) as LogEntry);
      } catch {
        /* skip corrupt line */
      }
      if (out.length >= limit) return out.reverse();
    }
  }
  return out.reverse();
}

/** Delete log files older than the retention window. Returns deleted file paths. */
export function pruneLogs(logsDir: string, retentionDays: number, now = new Date()): string[] {
  const cutoff = now.getTime() - retentionDays * 86_400_000;
  const removed: string[] = [];
  for (const file of listLogFiles(logsDir)) {
    try {
      if (statSync(file).mtimeMs < cutoff) {
        rmSync(file, { force: true });
        removed.push(file);
      }
    } catch {
      /* ignore */
    }
  }
  return removed;
}
