import { spawn } from "node:child_process";
import { killTree, type SpawnCommand } from "../core/exec.ts";
import type { ExitClassification } from "../core/state.ts";

export interface ExitInfo {
  code: number | null;
  signal: string | null;
  /** Set when the process could not be started at all. */
  spawnError?: string;
}

/** Handle to a child process owned (spawned) by this application. */
export interface ManagedChild {
  readonly pid: number | null;
  wait(): Promise<ExitInfo>;
  /** Stop this child (and only its own process tree). */
  stop(): void;
}

export type ChildSpawner = (cmd: SpawnCommand, opts: { cwd: string }) => ManagedChild;

/** Spawn a child with inherited stdio so OpenCode's TUI owns the terminal. */
export const spawnInteractive: ChildSpawner = (cmd, { cwd }) => {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(cmd.file, cmd.args, {
      cwd,
      stdio: "inherit",
      windowsVerbatimArguments: cmd.verbatim ?? false,
    });
  } catch (err) {
    const message = (err as Error).message;
    return { pid: null, wait: async () => ({ code: null, signal: null, spawnError: message }), stop() {} };
  }
  const done = new Promise<ExitInfo>((resolve) => {
    let settled = false;
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      resolve({ code: null, signal: null, spawnError: err.message });
    });
    child.on("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      resolve({ code, signal });
    });
  });
  return {
    pid: child.pid ?? null,
    wait: () => done,
    stop: () => killTree(child.pid),
  };
};

/** Windows exit status for a console process terminated by Ctrl+C (STATUS_CONTROL_C_EXIT). */
const WIN_CTRL_C_CODES = new Set([0xc000013a, -1073741510]);

export function classifyExit(exit: ExitInfo, userRequestedStop: boolean): ExitClassification {
  if (exit.spawnError) return "spawn_error";
  if (userRequestedStop) return "user_cancelled";
  if (exit.code === 0) return "clean";
  if (exit.signal === "SIGINT" || exit.signal === "SIGTERM") return "user_cancelled";
  if (exit.code !== null && (WIN_CTRL_C_CODES.has(exit.code) || exit.code === 130)) return "user_cancelled";
  return "crash";
}
