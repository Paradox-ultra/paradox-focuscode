import type { SpawnCommand } from "../core/exec.ts";
import type { ExitClassification } from "../core/state.ts";
import { type ChildSpawner, classifyExit, type ExitInfo } from "../opencode/process-manager.ts";
import { abortableSleep, computeBackoff } from "./retry-policy.ts";

export interface SupervisorPolicy {
  enabled: boolean;
  maxRestarts: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  stableWindowMs: number;
}

export type SupervisorEvent =
  | { type: "started"; pid: number | null; attempt: number; command: string }
  | { type: "exited"; exit: ExitInfo; classification: ExitClassification; ranMs: number }
  | { type: "restart-scheduled"; attempt: number; maxRestarts: number; delayMs: number; reason: string }
  | { type: "counter-reset"; ranMs: number }
  | { type: "stopped"; reason: SupervisorStopReason };

export type SupervisorStopReason =
  | "clean-exit"
  | "user-cancelled"
  | "autorestart-disabled"
  | "circuit-open"
  | "spawn-error"
  | "restart-cancelled";

export interface SupervisorResult {
  reason: SupervisorStopReason;
  restarts: number;
  lastExit: ExitInfo | null;
  lastClassification: ExitClassification | null;
}

export interface SupervisorDeps {
  spawn: ChildSpawner;
  now: () => number;
  random: () => number;
  /** Waits before a restart; must reject with AbortError when `signal` aborts. */
  wait: (ms: number, signal: AbortSignal, info: { attempt: number }) => Promise<void>;
  onEvent: (e: SupervisorEvent) => void;
}

export interface SuperviseOptions {
  command: SpawnCommand;
  /** Command used for restarts (e.g. with `--continue`). Defaults to `command`. */
  restartCommand?: SpawnCommand;
  cwd: string;
  policy: SupervisorPolicy;
  /** Aborted when the user requests exit (Ctrl+C) or cancels a pending restart. */
  signal: AbortSignal;
  /** Returns true if the user asked to stop while the child was running. */
  userRequestedStop: () => boolean;
}

export const defaultSupervisorDeps = (overrides: Partial<SupervisorDeps> = {}): SupervisorDeps => ({
  spawn: overrides.spawn!,
  now: Date.now,
  random: Math.random,
  wait: (ms, signal) => abortableSleep(ms, signal),
  onEvent: () => {},
  ...overrides,
});

/**
 * Run a child process and restart it after crashes with bounded, cancellable exponential backoff.
 * Never restarts after a clean exit or a user-requested stop. The restart counter resets once the child
 * has run longer than `stableWindowMs`; exceeding `maxRestarts` opens the circuit and stops.
 */
export async function supervise(opts: SuperviseOptions, deps: SupervisorDeps): Promise<SupervisorResult> {
  const { policy, signal } = opts;
  let consecutiveFailures = 0;
  let restarts = 0;
  let attempt = 0;
  let lastExit: ExitInfo | null = null;
  let lastClassification: ExitClassification | null = null;

  const stop = (reason: SupervisorStopReason): SupervisorResult => {
    deps.onEvent({ type: "stopped", reason });
    return { reason, restarts, lastExit, lastClassification };
  };

  while (true) {
    const cmd = attempt === 0 ? opts.command : (opts.restartCommand ?? opts.command);
    const startedAt = deps.now();
    const child = deps.spawn(cmd, { cwd: opts.cwd });
    deps.onEvent({ type: "started", pid: child.pid, attempt, command: cmd.display });
    const exit = await child.wait();
    const ranMs = deps.now() - startedAt;
    const classification = classifyExit(exit, opts.userRequestedStop() || signal.aborted);
    lastExit = exit;
    lastClassification = classification;
    deps.onEvent({ type: "exited", exit, classification, ranMs });

    if (classification === "spawn_error") return stop("spawn-error");
    if (classification === "user_cancelled") return stop("user-cancelled");
    if (classification === "clean") return stop("clean-exit");

    // crash
    if (!policy.enabled) return stop("autorestart-disabled");
    if (ranMs >= policy.stableWindowMs && consecutiveFailures > 0) {
      consecutiveFailures = 0;
      deps.onEvent({ type: "counter-reset", ranMs });
    }
    consecutiveFailures++;
    if (consecutiveFailures > policy.maxRestarts) return stop("circuit-open");

    const delayMs = computeBackoff(consecutiveFailures, policy, deps.random);
    deps.onEvent({
      type: "restart-scheduled",
      attempt: consecutiveFailures,
      maxRestarts: policy.maxRestarts,
      delayMs,
      reason:
        exit.code !== null
          ? `exited with code ${exit.code}`
          : `terminated by ${exit.signal ?? "unknown signal"}`,
    });
    try {
      await deps.wait(delayMs, signal, { attempt: consecutiveFailures });
    } catch {
      return stop("restart-cancelled");
    }
    if (signal.aborted) return stop("restart-cancelled");
    restarts++;
    attempt++;
  }
}
