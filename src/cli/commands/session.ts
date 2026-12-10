import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { buildSpawnCommand, runCapture } from "../../core/exec.ts";
import { isPidAlive, loadState, updateState } from "../../core/state.ts";
import { detectOpenCode, type OpenCodeInstall } from "../../opencode/detection.ts";
import { spawnInteractive } from "../../opencode/process-manager.ts";
import { ProfileManager, renderProfile } from "../../prompts/profiles.ts";
import { formatModelRef, type ModelRef, parseModelRef, planFallback } from "../../providers/fallback.ts";
import type { ProviderHealth } from "../../providers/types.ts";
import { abortableSleep } from "../../recovery/retry-policy.ts";
import { type SupervisorEvent, type SupervisorResult, supervise } from "../../recovery/supervisor.ts";
import {
  buildResumeSummary,
  type Checkpoint,
  CheckpointStore,
  planResume,
} from "../../recovery/task-checkpoint.ts";
import { EXIT } from "../../shared/constants.ts";
import type { AppContext } from "../context.ts";
import { box, c, confirmYesNo, formatDuration, kv } from "../ui.ts";

export const INSTALL_HINT =
  "Install OpenCode with its official installer (see https://opencode.ai/docs), e.g. `npm install -g opencode-ai`,\n" +
  'or set the path explicitly: paradox-focuscode config set opencode.executablePath "C:\\\\path\\\\to\\\\opencode.exe"';

export async function requireOpenCode(ctx: AppContext): Promise<OpenCodeInstall | null> {
  const install = await detectOpenCode(ctx.config);
  if (!install.found || !install.runnable || !install.path) {
    ctx.print(
      `${c.err("OpenCode is not available:")} ${install.error ?? "unknown error"}\n${c.grey(INSTALL_HINT)}`,
      {
        ok: false,
        opencode: install,
      },
    );
    ctx.logger.warn("opencode.missing", install.error ?? "not found");
    return null;
  }
  return install;
}

export function checkpointStore(ctx: AppContext): CheckpointStore {
  return new CheckpointStore(ctx.paths.checkpointsDir);
}

export function activeModel(ctx: AppContext): ModelRef | null {
  const fromFlag = ctx.opt("model");
  if (fromFlag) {
    const r = parseModelRef(fromFlag);
    if (!r) throw new Error(`--model must be "provider/model" (got ${fromFlag})`);
    return r;
  }
  return ctx.config.providers.active;
}

function resolveCwd(ctx: AppContext): string {
  const cwd = resolve(ctx.opt("cwd") ?? ctx.config.opencode.workingDirectory ?? process.cwd());
  if (!existsSync(cwd) || !statSync(cwd).isDirectory())
    throw new Error(`Working directory does not exist: ${cwd}`);
  return cwd;
}

function parseVars(ctx: AppContext): Record<string, string> {
  const raw = ctx.args.options.var;
  const list = Array.isArray(raw) ? raw : [];
  const out: Record<string, string> = {};
  for (const item of list) {
    const eq = item.indexOf("=");
    if (eq <= 0) throw new Error(`--var must be name=value (got ${item})`);
    out[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return out;
}

/** Copy text to the Windows clipboard via clip.exe (stdin only). */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const r = await runCapture(
    { file: "clip.exe", args: [], display: "clip.exe" },
    { input: text, timeoutMs: 5000 },
  );
  return r.code === 0;
}

async function supportsPromptFlag(install: OpenCodeInstall): Promise<boolean> {
  try {
    const r = await runCapture(buildSpawnCommand(install.path!, ["--help"]), { timeoutMs: 15_000 });
    return /--prompt\b/.test(`${r.stdout}${r.stderr}`);
  } catch {
    return false;
  }
}

interface SessionOptions {
  install: OpenCodeInstall;
  cwd: string;
  args: string[];
  restartArgs: string[];
  checkpoint: Checkpoint;
  label: string;
}

/** Run OpenCode under the supervisor, keeping state and the checkpoint up to date. */
async function runSupervised(ctx: AppContext, o: SessionOptions): Promise<SupervisorResult> {
  const command = buildSpawnCommand(o.install.path!, o.args);
  const restartCommand = buildSpawnCommand(o.install.path!, o.restartArgs);
  const controller = new AbortController();
  let userStop = false;
  let waiting = false;
  const onSigint = () => {
    userStop = true;
    if (waiting) controller.abort();
  };
  process.on("SIGINT", onSigint);

  const policy = ctx.config.supervisor;
  const onEvent = (e: SupervisorEvent) => {
    switch (e.type) {
      case "started":
        ctx.logger.info("child.started", `OpenCode started (pid ${e.pid}, attempt ${e.attempt})`, {
          command: e.command,
          cwd: o.cwd,
        });
        updateState(ctx.paths, {
          lastLaunch: {
            at: new Date().toISOString(),
            pid: e.pid,
            executable: o.install.path!,
            args: e.attempt === 0 ? o.args : o.restartArgs,
            cwd: o.cwd,
          },
          child: e.pid ? { pid: e.pid, ownerPid: process.pid, startedAt: new Date().toISOString() } : null,
        });
        break;
      case "exited": {
        const at = new Date().toISOString();
        ctx.logger.info("child.exited", `OpenCode exited: ${e.classification}`, {
          code: e.exit.code,
          signal: e.exit.signal,
          ranMs: e.ranMs,
        });
        const patch: Parameters<typeof updateState>[1] = {
          child: null,
          lastExit: {
            at,
            code: e.exit.code,
            signal: e.exit.signal,
            classification: e.classification,
            ranMs: e.ranMs,
          },
        };
        if (e.classification === "crash" || e.classification === "spawn_error") {
          patch.lastFailure = {
            at,
            kind: e.classification,
            message:
              e.exit.spawnError ??
              `exit code ${e.exit.code ?? "?"}${e.exit.signal ? ` (${e.exit.signal})` : ""}`,
          };
        }
        updateState(ctx.paths, patch);
        break;
      }
      case "restart-scheduled":
        process.stdout.write(
          `\n${c.warn("OpenCode stopped unexpectedly")} (${e.reason}). ${c.light(`Autorestart ${e.attempt}/${e.maxRestarts}`)} ` +
            `with ${policy.resumeOnRestart ? "--continue" : "a fresh session"}.\n`,
        );
        ctx.logger.warn("supervisor.restart", `Restart ${e.attempt}/${e.maxRestarts} in ${e.delayMs}ms`, {
          reason: e.reason,
        });
        updateState(ctx.paths, {
          lastRecovery: { at: new Date().toISOString(), action: `autorestart ${e.attempt}/${e.maxRestarts}` },
        });
        break;
      case "counter-reset":
        ctx.logger.info(
          "supervisor.counter-reset",
          "Ran longer than the stable window; restart counter reset",
        );
        break;
      case "stopped":
        ctx.logger.info("supervisor.stopped", e.reason);
        break;
    }
  };

  const wait = async (ms: number, signal: AbortSignal) => {
    waiting = true;
    const stdin = process.stdin;
    const raw = stdin.isTTY && ctx.interactive;
    const onKey = (buf: Buffer) => {
      const k = buf.toString("utf8").toLowerCase();
      if (k === "c" || k === "\u0003" || k === "q") controller.abort();
    };
    if (raw) {
      stdin.setRawMode(true);
      stdin.resume();
      stdin.on("data", onKey);
    }
    try {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const left = end - Date.now();
        process.stdout.write(
          `\r${c.grey(`Restarting in ${Math.ceil(left / 1000)}s — press C or Ctrl+C to cancel `)}`,
        );
        await abortableSleep(Math.min(1000, left), signal);
      }
      process.stdout.write("\r\x1b[K");
    } finally {
      waiting = false;
      if (raw) {
        stdin.off("data", onKey);
        stdin.setRawMode(false);
        stdin.pause();
      }
    }
  };

  process.stdout.write(`${c.grey(`▸ ${o.label}: ${command.display}`)}\n${c.grey(`  in ${o.cwd}`)}\n`);
  try {
    return await supervise(
      {
        command,
        restartCommand,
        cwd: o.cwd,
        policy,
        signal: controller.signal,
        userRequestedStop: () => userStop,
      },
      { spawn: spawnInteractive, now: Date.now, random: Math.random, wait, onEvent },
    );
  } finally {
    process.off("SIGINT", onSigint);
    updateState(ctx.paths, { child: null });
  }
}

function finishCheckpoint(ctx: AppContext, cp: Checkpoint, result: SupervisorResult): Checkpoint {
  const store = checkpointStore(ctx);
  const interrupted = ["circuit-open", "restart-cancelled", "autorestart-disabled", "spawn-error"].includes(
    result.reason,
  );
  return store.update(cp.id, {
    state: interrupted ? "interrupted" : "completed",
    interruptions: cp.interruptions + (interrupted ? 1 : 0) + result.restarts,
    ownerPid: null,
  });
}

function describeResult(result: SupervisorResult): string {
  switch (result.reason) {
    case "clean-exit":
      return c.ok("OpenCode exited normally.");
    case "user-cancelled":
      return c.light("OpenCode was closed by you. No restart was attempted.");
    case "autorestart-disabled":
      return c.warn("OpenCode crashed; autorestart is disabled. Run `paradox-focuscode recover` to resume.");
    case "circuit-open":
      return c.err(
        "OpenCode kept crashing; restart limit reached (circuit open). Run `paradox-focuscode recover` or `paradox-focuscode doctor`.",
      );
    case "restart-cancelled":
      return c.warn("Restart cancelled. Run `paradox-focuscode recover` when you are ready to resume.");
    case "spawn-error":
      return c.err(`Could not start OpenCode: ${result.lastExit?.spawnError ?? "unknown error"}`);
  }
}

export async function cmdLaunch(ctx: AppContext): Promise<number> {
  const install = await requireOpenCode(ctx);
  if (!install) return EXIT.notFound;
  const cwd = resolveCwd(ctx);
  const model = activeModel(ctx);
  const baseArgs = [...ctx.config.opencode.launchArgs];
  if (model) baseArgs.push("--model", formatModelRef(model));
  if (ctx.opt("session")) baseArgs.push("--session", ctx.opt("session")!);
  if (ctx.flag("continue")) baseArgs.push("--continue");
  baseArgs.push(...ctx.args.passthrough);

  const args = [...baseArgs];
  const profileId = ctx.opt("profile") ?? ctx.config.activeProfile;
  if (profileId) {
    const profile = new ProfileManager(ctx.paths.profilesDir).get(profileId);
    if (!profile) throw new Error(`Profile not found: ${profileId}`);
    if (!profile.enabled) throw new Error(`Profile is disabled: ${profileId}`);
    const rendered = renderProfile(profile, parseVars(ctx));
    const canPass = !/\.(cmd|bat)$/i.test(install.path!) && (await supportsPromptFlag(install));
    if (canPass) {
      args.push("--prompt", rendered.text);
      ctx.print(
        c.grey(
          `Profile "${profile.name}" will be submitted as the first prompt via OpenCode's --prompt flag.`,
        ),
      );
    } else {
      const copied = await copyToClipboard(rendered.text);
      ctx.print(
        `${c.warn("Note:")} this OpenCode build/launcher cannot receive the profile automatically.\n` +
          `${copied ? "The rendered profile was copied to your clipboard — paste it as your first message." : "Paste the profile below as your first message:"}\n` +
          (copied ? "" : `${c.grey("─".repeat(40))}\n${rendered.text}${c.grey("─".repeat(40))}`),
      );
    }
  }

  const restartArgs = [...baseArgs];
  if (
    ctx.config.supervisor.resumeOnRestart &&
    !restartArgs.includes("--continue") &&
    !restartArgs.includes("--session")
  ) {
    restartArgs.push("--continue");
  }

  const store = checkpointStore(ctx);
  const cp = store.create({
    cwd,
    title: ctx.opt("task") ?? `OpenCode session in ${basename(cwd)}`,
    summary: ctx.opt("summary") ?? null,
    sessionId: ctx.opt("session") ?? null,
    provider: model?.provider ?? null,
    model: model?.model ?? null,
    profile: profileId ?? null,
    ownerPid: process.pid,
  });
  const result = await runSupervised(ctx, {
    install,
    cwd,
    args,
    restartArgs,
    checkpoint: cp,
    label: "Launching OpenCode",
  });
  finishCheckpoint(ctx, cp, result);
  ctx.print(describeResult(result), {
    ok: result.reason === "clean-exit" || result.reason === "user-cancelled",
    result,
    checkpoint: cp.id,
  });
  return result.reason === "clean-exit" || result.reason === "user-cancelled" ? EXIT.ok : EXIT.error;
}

/** Mark "active" checkpoints whose owning process is gone as interrupted. */
export function refreshCheckpoints(ctx: AppContext): void {
  checkpointStore(ctx).markStaleActive(
    (cp) => cp.ownerPid !== null && cp.ownerPid !== process.pid && isPidAlive(cp.ownerPid),
  );
}

export function describeCheckpoint(cp: Checkpoint): string[] {
  return [
    kv("Task", c.white(cp.title)),
    kv("Directory", cp.cwd),
    kv("State", cp.state === "interrupted" ? c.warn(cp.state) : cp.state),
    kv("Model", cp.provider && cp.model ? `${cp.provider}/${cp.model}` : c.grey("OpenCode default")),
    kv("Session id", cp.sessionId ?? c.grey("not recorded")),
    kv("Updated", cp.updatedAt),
    kv("Interruptions", String(cp.interruptions)),
    ...(cp.destructiveSteps.length
      ? [kv("Destructive steps", c.warn(String(cp.destructiveSteps.length)))]
      : []),
  ];
}

export async function cmdRecover(ctx: AppContext): Promise<number> {
  refreshCheckpoints(ctx);
  const store = checkpointStore(ctx);
  const sub = ctx.args.positionals[0];

  if (sub === "list") {
    const list = store.list();
    ctx.print(
      () =>
        list.length
          ? list
              .map((cp) => `${cp.id.slice(0, 8)}  ${cp.state.padEnd(11)}  ${cp.updatedAt}  ${cp.title}`)
              .join("\n")
          : "No checkpoints.",
      { checkpoints: list },
    );
    return EXIT.ok;
  }
  if (sub === "delete" || sub === "export" || sub === "note" || sub === "complete") {
    const id = resolveCheckpointId(store, ctx.args.positionals[1]);
    if (sub === "delete") {
      store.delete(id);
      ctx.print(`Deleted checkpoint ${id}.`, { deleted: id });
    } else if (sub === "export") {
      ctx.print(JSON.stringify(store.get(id), null, 2), store.get(id));
    } else if (sub === "complete") {
      store.update(id, { state: "completed", ownerPid: null });
      ctx.print(`Marked ${id} as completed.`, { completed: id });
    } else {
      const text = ctx.args.positionals.slice(2).join(" ");
      if (!text) throw new Error('Usage: recover note <id> "description of destructive step"');
      const cp = store.get(id)!;
      store.update(id, { destructiveSteps: [...cp.destructiveSteps, text] });
      ctx.print(`Flagged destructive step on ${id}.`, { id, note: text });
    }
    return EXIT.ok;
  }
  if (sub === "prune") {
    const removed = store.prune(ctx.config.privacy.checkpointRetentionDays);
    ctx.print(
      `Removed ${removed.length} checkpoint(s) older than ${ctx.config.privacy.checkpointRetentionDays} days.`,
      { removed },
    );
    return EXIT.ok;
  }

  const cp = ctx.opt("id") ? store.get(resolveCheckpointId(store, ctx.opt("id"))) : store.latestInterrupted();
  if (!cp) {
    const st = loadState(ctx.paths);
    ctx.print(
      `No interrupted task found.${st.lastExit ? ` Last OpenCode exit: ${st.lastExit.classification} (${st.lastExit.at}).` : ""}`,
      { checkpoint: null, lastExit: st.lastExit },
    );
    return EXIT.ok;
  }
  const plan = planResume(cp);
  const summary = buildResumeSummary(cp);

  if (ctx.flag("print-summary")) {
    ctx.print(summary, { checkpoint: cp, summary });
    return EXIT.ok;
  }

  if (!ctx.flags.json) {
    process.stdout.write(`${box("Interrupted task", describeCheckpoint(cp))}\n`);
    for (const w of plan.warnings) process.stdout.write(`${c.grey("•")} ${w}\n`);
  }

  let action: string;
  if (ctx.flag("resume")) action = "r";
  else if (!ctx.interactive) {
    ctx.print(
      "Non-interactive: use --resume --yes to relaunch OpenCode, or --print-summary for a copyable resume summary.",
      { checkpoint: cp, plan, summary },
    );
    return EXIT.ok;
  } else {
    process.stdout.write(
      `\n  ${c.bold("R")} Resume in OpenCode (${plan.args.join(" ")})   ${c.bold("S")} Copy resume summary   ` +
        `${c.bold("F")} Resume with fallback model   ${c.bold("C")} Mark completed   ${c.bold("Q")} Cancel\n`,
    );
    action = (await ctx.io.ask("> ")).toLowerCase();
  }

  if (action === "s") {
    const copied = await copyToClipboard(summary);
    process.stdout.write(`\n${summary}\n\n${copied ? c.ok("Copied to clipboard.") : ""}\n`);
    return EXIT.ok;
  }
  if (action === "c") {
    store.update(cp.id, { state: "completed", ownerPid: null });
    ctx.print("Marked as completed.");
    return EXIT.ok;
  }
  if (action !== "r" && action !== "f") return EXIT.ok;

  let model: ModelRef | null =
    cp.provider && cp.model ? { provider: cp.provider, model: cp.model } : ctx.config.providers.active;
  if (action === "f") {
    const health = new Map<string, ProviderHealth>();
    for (const a of await ctx.adapters()) {
      if (
        ctx.config.providers.fallbackOrder.some((r) => r.startsWith(`${a.id}/`)) ||
        a.id === model?.provider
      ) {
        health.set(a.id, await a.checkConnectivity());
      }
    }
    const fb = planFallback(ctx.config, model, health);
    if (fb.action === "none") {
      ctx.print(c.warn(fb.reason));
      return EXIT.ok;
    }
    process.stdout.write(`\nFallback: ${c.white(formatModelRef(fb.target))}\n`);
    for (const w of fb.warnings) process.stdout.write(`${c.warn("!")} ${w}\n`);
    if (!(await confirmYesNo(ctx.io, "Use this fallback model?", false))) return EXIT.declined;
    model = fb.target;
  }

  if (!(await confirmYesNo(ctx.io, "Relaunch OpenCode to resume this task?", ctx.flags.yes))) {
    ctx.print("Cancelled.");
    return EXIT.declined;
  }
  const install = await requireOpenCode(ctx);
  if (!install) return EXIT.notFound;
  const args = [...ctx.config.opencode.launchArgs, ...plan.args];
  if (model) args.push("--model", formatModelRef(model));
  store.update(cp.id, {
    state: "active",
    ownerPid: process.pid,
    provider: model?.provider ?? null,
    model: model?.model ?? null,
  });
  updateState(ctx.paths, {
    lastRecovery: { at: new Date().toISOString(), action: `resume (${plan.mechanism})` },
  });
  ctx.logger.info("recover.resume", `Resuming checkpoint ${cp.id}`, { mechanism: plan.mechanism });
  const result = await runSupervised(ctx, {
    install,
    cwd: cp.cwd,
    args,
    restartArgs: args.includes("--continue") || args.includes("--session") ? args : [...args, "--continue"],
    checkpoint: cp,
    label: "Resuming OpenCode",
  });
  finishCheckpoint(ctx, store.get(cp.id)!, result);
  ctx.print(describeResult(result), { result });
  return result.reason === "clean-exit" || result.reason === "user-cancelled" ? EXIT.ok : EXIT.error;
}

function resolveCheckpointId(store: CheckpointStore, prefix: string | undefined): string {
  if (!prefix) throw new Error("A checkpoint id (or unique prefix) is required. See `recover list`.");
  const matches = store.list().filter((c) => c.id.startsWith(prefix));
  if (matches.length !== 1)
    throw new Error(matches.length ? `Ambiguous id prefix: ${prefix}` : `No checkpoint matches: ${prefix}`);
  return matches[0]!.id;
}

/** Launch the official OpenCode login flow (interactive). */
export async function runOpenCodeAuthLogin(ctx: AppContext): Promise<number> {
  const install = await requireOpenCode(ctx);
  if (!install) return EXIT.notFound;
  const cmd = buildSpawnCommand(install.path!, ["auth", "login"]);
  ctx.logger.info("reauth.start", "Launching opencode auth login");
  return new Promise((resolveExit) => {
    const child = spawn(cmd.file, cmd.args, {
      stdio: "inherit",
      windowsVerbatimArguments: cmd.verbatim ?? false,
    });
    child.on("exit", (code) => resolveExit(code ?? EXIT.error));
    child.on("error", () => resolveExit(EXIT.error));
  });
}

export { formatDuration };
