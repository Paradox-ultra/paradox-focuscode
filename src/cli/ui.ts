import { createInterface } from "node:readline";

/** Matte-dark terminal styling: white, greys and restrained status colours. No purple/neon. */

let colorEnabled = !process.env.NO_COLOR && process.stdout.isTTY === true;

export function setColor(enabled: boolean): void {
  colorEnabled = enabled;
}

const wrap =
  (open: string, close = "\x1b[0m") =>
  (s: string) =>
    colorEnabled ? `${open}${s}${close}` : s;

export const c = {
  bold: wrap("\x1b[1m", "\x1b[22m"),
  dim: wrap("\x1b[2m", "\x1b[22m"),
  white: wrap("\x1b[97m", "\x1b[39m"),
  grey: wrap("\x1b[90m", "\x1b[39m"),
  light: wrap("\x1b[37m", "\x1b[39m"),
  ok: wrap("\x1b[32m", "\x1b[39m"),
  warn: wrap("\x1b[33m", "\x1b[39m"),
  err: wrap("\x1b[31m", "\x1b[39m"),
  inverse: wrap("\x1b[7m", "\x1b[27m"),
};

const ANSI = /\x1b\[[0-9;]*m/g;
export const visibleLength = (s: string) => s.replace(ANSI, "").length;

export function pad(s: string, width: number): string {
  const n = visibleLength(s);
  return n >= width ? s : s + " ".repeat(width - n);
}

export function truncate(s: string, width: number): string {
  if (visibleLength(s) <= width) return s;
  const plain = s.replace(ANSI, "");
  return `${plain.slice(0, Math.max(0, width - 1))}…`;
}

/** Draw a box with a title and content lines. */
export function box(
  title: string,
  lines: string[],
  width = Math.min(Math.max(process.stdout.columns ?? 80, 60), 100),
): string {
  const inner = width - 4;
  const top = `${c.grey("┌─")} ${c.bold(c.white(title))} ${c.grey("─".repeat(Math.max(0, width - visibleLength(title) - 5)))}${c.grey("┐")}`;
  const body = lines.map((l) => `${c.grey("│")} ${pad(truncate(l, inner), inner)} ${c.grey("│")}`);
  const bottom = c.grey(`└${"─".repeat(width - 2)}┘`);
  return [top, ...body, bottom].join("\n");
}

export function kv(key: string, value: string, keyWidth = 18): string {
  return `${c.grey(pad(key, keyWidth))}${value}`;
}

export function statusBadge(status: string): string {
  switch (status) {
    case "available":
    case "running":
    case "ok":
    case "pass":
      return c.ok(status);
    case "rate_limited":
    case "unknown":
    case "warn":
    case "interrupted":
      return c.warn(status);
    case "authentication_required":
    case "network_error":
    case "fail":
    case "error":
    case "crash":
      return c.err(status);
    default:
      return c.light(status);
  }
}

export interface PromptIO {
  interactive: boolean;
  ask(question: string): Promise<string>;
  askHidden(question: string): Promise<string>;
}

export function createPromptIO(interactive: boolean): PromptIO {
  return {
    interactive,
    ask: (question) =>
      new Promise((resolve) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        rl.question(question, (a) => {
          rl.close();
          resolve(a.trim());
        });
      }),
    askHidden: (question) =>
      new Promise((resolve) => {
        process.stdout.write(question);
        const stdin = process.stdin;
        if (!stdin.isTTY) {
          const rl = createInterface({ input: stdin });
          rl.once("line", (l) => {
            rl.close();
            resolve(l.trim());
          });
          return;
        }
        stdin.setRawMode(true);
        stdin.resume();
        let value = "";
        const onData = (buf: Buffer) => {
          for (const ch of buf.toString("utf8")) {
            if (ch === "\r" || ch === "\n") {
              stdin.setRawMode(false);
              stdin.pause();
              stdin.off("data", onData);
              process.stdout.write("\n");
              resolve(value.trim());
              return;
            }
            if (ch === "\u0003") {
              stdin.setRawMode(false);
              stdin.pause();
              stdin.off("data", onData);
              process.stdout.write("\n");
              resolve("");
              return;
            }
            if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
            else value += ch;
          }
        };
        stdin.on("data", onData);
      }),
  };
}

/** Typed confirmation for destructive actions. Non-interactive mode requires the word via --confirm. */
export async function confirmTyped(
  io: PromptIO,
  word: string,
  provided: string | undefined,
  prompt: string,
): Promise<boolean> {
  if (provided !== undefined) return provided === word;
  if (!io.interactive) return false;
  const answer = await io.ask(`${prompt} Type ${c.bold(word)} to confirm: `);
  return answer === word;
}

export async function confirmYesNo(
  io: PromptIO,
  question: string,
  assumeYes: boolean,
  defaultNo = true,
): Promise<boolean> {
  if (assumeYes) return true;
  if (!io.interactive) return false;
  const a = (await io.ask(`${question} ${defaultNo ? "[y/N]" : "[Y/n]"} `)).toLowerCase();
  if (a === "") return !defaultNo;
  return a === "y" || a === "yes";
}

/** Read one keypress (raw mode). Returns lowercased key or "ctrl-c". */
export function readKey(): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      const rl = createInterface({ input: stdin });
      rl.once("line", (l) => {
        rl.close();
        resolve(l.trim().toLowerCase().slice(0, 1) || "\r");
      });
      rl.once("close", () => resolve("q"));
      return;
    }
    stdin.setRawMode(true);
    stdin.resume();
    stdin.once("data", (buf: Buffer) => {
      stdin.setRawMode(false);
      stdin.pause();
      const s = buf.toString("utf8");
      if (s === "\u0003") resolve("ctrl-c");
      else if (s === "\x1b") resolve("escape");
      else resolve(s.toLowerCase());
    });
  });
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function formatAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "—";
  return `${formatDuration(Math.max(0, now - t))} ago`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export const LOGO = ["█▀█ ▄▀█ █▀█ ▄▀█ █▀▄ █▀█ ▀▄▀", "█▀▀ █▀█ █▀▄ █▀█ █▄▀ █▄█ █ █"];
