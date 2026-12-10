import { atomicWriteJson, readJsonFile } from "./fs.ts";
import type { AppPaths } from "./paths.ts";

export type ExitClassification = "clean" | "user_cancelled" | "crash" | "spawn_error";

export interface RuntimeState {
  lastLaunch: { at: string; pid: number | null; executable: string; args: string[]; cwd: string } | null;
  lastExit: {
    at: string;
    code: number | null;
    signal: string | null;
    classification: ExitClassification;
    ranMs: number;
  } | null;
  lastFailure: { at: string; kind: string; message: string } | null;
  lastRecovery: { at: string; action: string } | null;
  /** The child currently owned by a running Paradox FocusCode instance (for status display only). */
  child: { pid: number; ownerPid: number; startedAt: string } | null;
  lastProviderCheck: { at: string; provider: string; status: string } | null;
}

export function emptyState(): RuntimeState {
  return {
    lastLaunch: null,
    lastExit: null,
    lastFailure: null,
    lastRecovery: null,
    child: null,
    lastProviderCheck: null,
  };
}

export function loadState(paths: AppPaths): RuntimeState {
  try {
    const raw = readJsonFile(paths.stateFile);
    if (raw && typeof raw === "object") return { ...emptyState(), ...(raw as Partial<RuntimeState>) };
  } catch {
    /* corrupt state is non-fatal */
  }
  return emptyState();
}

export function updateState(paths: AppPaths, patch: Partial<RuntimeState>): RuntimeState {
  const next = { ...loadState(paths), ...patch };
  atomicWriteJson(paths.stateFile, next);
  return next;
}

/** Check whether a PID is alive without signalling it (signal 0 performs only an existence check). */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
