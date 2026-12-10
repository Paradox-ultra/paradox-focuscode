import { type ChildProcess, spawn } from "node:child_process";

export interface SpawnCommand {
  file: string;
  args: string[];
  /** Pass arguments to the process verbatim (used for the cmd.exe wrapper on Windows). */
  verbatim?: boolean;
  display: string;
}

export class UnsafeArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeArgumentError";
  }
}

const CMD_METACHARS = /["&|<>^%!\r\n]/;

function quoteForDisplay(a: string): string {
  return /[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a;
}

/**
 * Build a spawn command without a shell. `.cmd`/`.bat` shims (e.g. npm-installed OpenCode) cannot run
 * without cmd.exe on Windows, so they are wrapped in `cmd.exe /d /s /c` and every argument is checked for
 * shell metacharacters first; unsafe arguments are rejected rather than escaped.
 */
export function buildSpawnCommand(
  executable: string,
  args: string[],
  platform = process.platform,
  comspec = process.env.ComSpec,
): SpawnCommand {
  const display = [executable, ...args].map(quoteForDisplay).join(" ");
  if (platform === "win32" && /\.(cmd|bat)$/i.test(executable)) {
    for (const a of [executable, ...args]) {
      if (CMD_METACHARS.test(a)) {
        throw new UnsafeArgumentError(
          `Argument contains characters that are unsafe for a .cmd launcher: ${JSON.stringify(a)}. ` +
            "Point opencode.executablePath at opencode.exe instead.",
        );
      }
    }
    const line = [executable, ...args].map((a) => (/\s/.test(a) || a === "" ? `"${a}"` : a)).join(" ");
    return { file: comspec || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true, display };
  }
  return { file: executable, args, display };
}

export interface CaptureResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

export type CaptureRunner = (
  cmd: SpawnCommand,
  opts?: { timeoutMs?: number; cwd?: string; input?: string; maxBytes?: number },
) => Promise<CaptureResult>;

/** Run a command with bounded output capture and a hard timeout. Only the spawned process is killed. */
export const runCapture: CaptureRunner = (cmd, opts = {}) => {
  const { timeoutMs = 15_000, cwd, input, maxBytes = 256 * 1024 } = opts;
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(cmd.file, cmd.args, {
        cwd,
        windowsHide: true,
        windowsVerbatimArguments: cmd.verbatim ?? false,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ code: null, stdout: "", stderr: "", timedOut: false, error: (err as Error).message });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const append = (buf: string, chunk: Buffer) =>
      buf.length >= maxBytes ? buf : (buf + chunk.toString("utf8")).slice(0, maxBytes);
    child.stdout?.on("data", (c: Buffer) => {
      stdout = append(stdout, c);
    });
    child.stderr?.on("data", (c: Buffer) => {
      stderr = append(stderr, c);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    const finish = (r: CaptureResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    child.on("error", (err) => finish({ code: null, stdout, stderr, timedOut, error: err.message }));
    child.on("close", (code) => finish({ code, stdout, stderr, timedOut }));
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });
};

/**
 * Terminate the process tree rooted at a PID that THIS application spawned. Never called with a PID
 * discovered by name; callers must pass the pid of their own child process.
 */
export function killTree(pid: number | undefined, platform = process.platform): void {
  if (!pid) return;
  if (platform === "win32") {
    try {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } catch {
      /* ignore */
    }
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* ignore */
    }
  }
}
