import { spawn } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { diffObjects, getPath, parseCliValue, parseConfig, saveConfig, setPath } from "../../core/config.ts";
import { atomicWriteFile, atomicWriteJson, ensureDir, timestampId } from "../../core/fs.ts";
import { listLogFiles, pruneLogs, readRecentLogEntries } from "../../core/logger.ts";
import { isWithin } from "../../core/paths.ts";
import { redactPaths, redactText, redactValue } from "../../core/redact.ts";
import {
  inspectOpenCodeConfig,
  openCodeConfigCandidates,
  readOpenCodeConfig,
} from "../../opencode/config-reader.ts";
import {
  createBackup,
  executeReset,
  executeRestore,
  listBackups,
  planReset,
  planRestore,
  RESET_MODES,
  type ResetMode,
} from "../../reset/reset.ts";
import { APP_DIR_NAME, APP_ID, EXIT } from "../../shared/constants.ts";
import type { AppContext } from "../context.ts";
import { box, c, confirmTyped, confirmYesNo, formatBytes, kv } from "../ui.ts";
import { cmdLaunch, runOpenCodeAuthLogin } from "./session.ts";

// ── config ──────────────────────────────────────────────────────────────────

export async function cmdConfig(ctx: AppContext): Promise<number> {
  const [sub = "show", key, ...rest] = ctx.args.positionals;
  switch (sub) {
    case "show":
      ctx.print(() => JSON.stringify(redactValue(ctx.config), null, 2), ctx.config);
      return EXIT.ok;
    case "path":
      ctx.print(ctx.paths.configFile, { configFile: ctx.paths.configFile, dataDir: ctx.paths.dataDir });
      return EXIT.ok;
    case "validate":
      ctx.reloadConfig();
      ctx.print(c.ok("Configuration is valid."), { valid: true });
      return EXIT.ok;
    case "get": {
      if (!key) throw new Error("Usage: config get <key>");
      const v = getPath(ctx.config, key);
      if (v === undefined) throw new Error(`Unknown key: ${key}`);
      ctx.print(JSON.stringify(v, null, 2), { key, value: v });
      return EXIT.ok;
    }
    case "set": {
      if (!key || rest.length === 0) throw new Error("Usage: config set <key> <value>");
      const value = parseCliValue(rest.join(" "));
      const next = parseConfig(setPath(ctx.config, key, value));
      if (key === "providers.allowCrossProviderFallback" && value === true && !ctx.flags.json) {
        process.stdout.write(
          `${c.warn("!")} Cross-provider fallback can send your prompts and code context to a different provider than the one you started with.\n`,
        );
      }
      return applyConfigChange(ctx, next);
    }
    case "edit": {
      if (!existsSync(ctx.paths.configFile)) saveConfig(ctx.paths, ctx.config);
      await openInEditor(ctx.paths.configFile);
      try {
        ctx.reloadConfig();
        ctx.print(c.ok("Configuration saved and valid."));
        return EXIT.ok;
      } catch (err) {
        ctx.print(
          `${c.err((err as Error).message)}\nRestore the previous version with: paradox-focuscode reset restore <backup-id>`,
        );
        return EXIT.error;
      }
    }
    default:
      throw new Error(`Unknown config subcommand: ${sub}`);
  }
}

export async function applyConfigChange(
  ctx: AppContext,
  next: ReturnType<typeof parseConfig>,
): Promise<number> {
  const diff = diffObjects(redactValue(ctx.config), redactValue(next));
  if (diff.length === 0) {
    ctx.print("No change.", { changed: false });
    return EXIT.ok;
  }
  if (!ctx.flags.json)
    process.stdout.write(`${diff.map((l) => (l.startsWith("+") ? c.ok(l) : c.err(l))).join("\n")}\n`);
  if (!(await confirmYesNo(ctx.io, "Apply this change?", ctx.flags.yes))) {
    ctx.print(
      ctx.interactive ? "Cancelled." : "Not applied: pass --yes to confirm in non-interactive mode.",
      { changed: false },
    );
    return EXIT.declined;
  }
  const backup = saveConfig(ctx.paths, next);
  ctx.reloadConfig();
  ctx.logger.info("config.set", "Configuration updated", { diff });
  ctx.print(`${c.ok("Saved.")}${backup ? c.grey(` Backup: ${backup}`) : ""}`, {
    changed: true,
    diff,
    backup,
  });
  return EXIT.ok;
}

export function openInEditor(file: string): Promise<void> {
  const editor =
    process.env.VISUAL ?? process.env.EDITOR ?? (process.platform === "win32" ? "notepad.exe" : "vi");
  return new Promise((resolve) => {
    const child = spawn(editor, [file], { stdio: "inherit" });
    child.on("exit", () => resolve());
    child.on("error", () => resolve());
  });
}

// ── reset ───────────────────────────────────────────────────────────────────

const FILE_MODES: ResetMode[] = ["cache", "settings", "state", "logs", "checkpoints"];

export async function cmdReset(ctx: AppContext): Promise<number> {
  let [mode, arg] = ctx.args.positionals;
  if (!mode) {
    if (!ctx.interactive) {
      ctx.print(resetHelp(), {
        modes: [...FILE_MODES, "restart", "reauth", "opencode-config", "backups", "restore"],
      });
      return EXIT.ok;
    }
    process.stdout.write(`${resetHelp()}\n`);
    mode = await ctx.io.ask("Mode (blank to cancel): ");
    if (!mode) return EXIT.ok;
  }
  switch (mode) {
    case "restart":
      process.stdout.write(
        c.grey(
          "Restarting OpenCode under supervision with --continue (only the process this app starts is affected).\n",
        ),
      );
      ctx.args.options.continue = true;
      return cmdLaunch(ctx);
    case "reauth":
      process.stdout.write(
        c.grey(
          "Launching the official `opencode auth login` flow. Paradox FocusCode does not read or modify OpenCode credentials.\n",
        ),
      );
      return runOpenCodeAuthLogin(ctx);
    case "opencode-config":
      return resetOpenCodeConfig(ctx);
    case "backups":
      return listBackupsCmd(ctx);
    case "restore":
      return restoreCmd(ctx, arg);
    default:
      if (!(FILE_MODES as string[]).includes(mode))
        throw new Error(`Unknown reset mode: ${mode}\n${resetHelp()}`);
      return fileReset(ctx, mode as ResetMode);
  }
}

function resetHelp(): string {
  return box("Reset & recovery center", [
    kv("restart", "Restart OpenCode (supervised, --continue)"),
    kv("cache", RESET_MODES.cache),
    kv("settings", RESET_MODES.settings),
    kv("state", RESET_MODES.state),
    kv("logs", RESET_MODES.logs),
    kv("checkpoints", RESET_MODES.checkpoints),
    kv("opencode-config", "Inspect OpenCode config and propose safe patches"),
    kv("reauth", "Run the official `opencode auth login` flow"),
    kv("backups", "List backups"),
    kv("restore <id>", "Restore a backup"),
    "",
    c.grey("Every reset previews affected files and backs them up first. OpenCode credentials"),
    c.grey("and provider auth are never touched. Add --dry-run to only preview."),
  ]);
}

async function fileReset(ctx: AppContext, mode: ResetMode): Promise<number> {
  const plan = planReset(ctx.paths, mode);
  const total = plan.targets.reduce((n, t) => n + t.bytes, 0);
  ctx.print(
    () =>
      box("Reset preview", [
        kv("Target", plan.description),
        kv("Files affected", `${plan.targets.length} (${formatBytes(total)})`),
        ...plan.targets
          .slice(0, 15)
          .map((t) => c.grey(`  ${t.action === "delete" ? "delete " : "replace"} ${t.path}`)),
        ...(plan.targets.length > 15 ? [c.grey(`  … ${plan.targets.length - 15} more`)] : []),
        kv("Credentials", c.ok("untouched (OpenCode & providers)")),
        kv("Backup", plan.backupDir),
      ]),
    { plan },
  );
  if (plan.targets.length === 0) {
    ctx.print("Nothing to reset.");
    return EXIT.ok;
  }
  const dryRun = ctx.flag("dry-run") || (!ctx.interactive && ctx.opt("confirm") === undefined);
  if (dryRun) {
    ctx.print(c.grey("Dry run: no changes made. Re-run interactively, or with --confirm RESET to apply."), {
      dryRun: true,
    });
    return EXIT.ok;
  }
  if (!(await confirmTyped(ctx.io, "RESET", ctx.opt("confirm"), "Proceed?"))) {
    ctx.print("Cancelled; nothing changed.", { applied: false });
    return EXIT.declined;
  }
  const result = executeReset(ctx.paths, plan);
  ctx.logger.info("reset.applied", `Reset ${mode}`, {
    applied: result.applied.length,
    failures: result.failures,
    backup: result.backupDir,
  });
  if (mode === "settings") ctx.reloadConfig();
  const lines = [`${c.ok("Done.")} ${result.applied.length}/${plan.targets.length} file(s) reset.`];
  if (result.backupDir)
    lines.push(
      c.grey(`Backup: ${result.backupDir}  (restore with: reset restore ${basename(result.backupDir)})`),
    );
  for (const f of result.failures) lines.push(c.err(`Failed: ${f.path}: ${f.error}`));
  ctx.print(lines.join("\n"), result);
  return result.failures.length ? EXIT.error : EXIT.ok;
}

function listBackupsCmd(ctx: AppContext): number {
  const backups = listBackups(ctx.paths);
  ctx.print(
    () =>
      backups.length
        ? backups
            .map(
              (b) =>
                `${b.id}  ${b.manifest ? `${b.manifest.mode}, ${b.manifest.files.length} file(s)` : c.err(`invalid: ${b.error}`)}`,
            )
            .join("\n")
        : "No backups.",
    { backups },
  );
  return EXIT.ok;
}

async function restoreCmd(ctx: AppContext, id: string | undefined): Promise<number> {
  if (!id) {
    listBackupsCmd(ctx);
    if (!ctx.interactive) throw new Error("Usage: reset restore <backup-id>");
    id = await ctx.io.ask("Backup id to restore (blank to cancel): ");
    if (!id) return EXIT.ok;
  }
  const plan = planRestore(ctx.paths, id);
  ctx.print(
    () =>
      box("Restore preview", [
        kv("Backup", id!),
        ...plan.items.map((i) => c.grey(`  ${i.overwrites ? "overwrite" : "create   "} ${i.to}`)),
        kv("Checksums", c.ok("verified")),
      ]),
    { plan },
  );
  if (ctx.flag("dry-run") || (!ctx.interactive && ctx.opt("confirm") === undefined)) {
    ctx.print(c.grey("Dry run: no changes made."), { dryRun: true });
    return EXIT.ok;
  }
  if (!(await confirmTyped(ctx.io, "RESTORE", ctx.opt("confirm"), "Proceed?"))) return EXIT.declined;
  const overwritten = plan.items.filter((i) => i.overwrites).map((i) => i.to);
  if (overwritten.length)
    createBackup(
      ctx.paths,
      join(ctx.paths.backupsDir, `${timestampId()}-pre-restore`),
      "pre-restore",
      overwritten,
    );
  const result = executeRestore(ctx.paths, plan);
  ctx.logger.info("restore.applied", `Restored backup ${id}`, result);
  ctx.reloadConfig();
  ctx.print(
    [
      `${c.ok("Restored")} ${result.restored.length} file(s).`,
      ...result.failures.map((f) => c.err(`Failed: ${f.path}: ${f.error}`)),
    ].join("\n"),
    result,
  );
  return result.failures.length ? EXIT.error : EXIT.ok;
}

async function resetOpenCodeConfig(ctx: AppContext): Promise<number> {
  const files = openCodeConfigCandidates(process.cwd())
    .map((f) => readOpenCodeConfig(f.path, f.scope))
    .filter((f) => f.exists);
  if (files.length === 0) {
    ctx.print("No OpenCode config files found (OpenCode is using its defaults). Nothing to repair.", {
      files: [],
    });
    return EXIT.ok;
  }
  let code: number = EXIT.ok;
  for (const file of files) {
    const issues = inspectOpenCodeConfig(file);
    process.stdout.write(
      `${box(`OpenCode config (${file.scope})`, [
        file.path,
        ...(issues.length
          ? issues.map(
              (i) =>
                `${i.severity === "error" ? c.err("✖") : i.severity === "warning" ? c.warn("!") : c.grey("i")} ${i.message}`,
            )
          : [c.ok("No issues found.")]),
      ])}\n`,
    );
    const patches = issues.filter((i) => i.patch);
    if (!patches.length || file.hasComments || !file.parsed) continue;
    let next = file.parsed;
    for (const p of patches) next = p.patch!.apply(next);
    const diff = diffObjects(redactValue(file.parsed), redactValue(next));
    process.stdout.write(
      `${c.white("Proposed patch:")}\n${diff.map((l) => (l.startsWith("+") ? c.ok(l) : c.err(l))).join("\n")}\n`,
    );
    if (ctx.flag("dry-run") || !ctx.interactive) {
      process.stdout.write(c.grey("Dry run / non-interactive: not applied.\n"));
      continue;
    }
    if (!(await confirmYesNo(ctx.io, "Apply this patch? (a backup is saved first)", false))) continue;
    const dir = join(ctx.paths.backupsDir, `${timestampId()}-opencode-config`);
    ensureDir(dir);
    copyFileSync(file.path, join(dir, basename(file.path)));
    atomicWriteJson(join(dir, "manifest.json"), {
      original: file.path,
      createdAt: new Date().toISOString(),
      note: "Restore by copying the file back manually.",
    });
    try {
      atomicWriteFile(file.path, `${JSON.stringify(next, null, 2)}\n`);
      ctx.logger.info("opencode-config.patched", "Patched OpenCode config", { path: file.path, backup: dir });
      process.stdout.write(`${c.ok("Patched.")} ${c.grey(`Backup: ${dir}`)}\n`);
    } catch (err) {
      process.stdout.write(c.err(`Failed: ${(err as Error).message}\n`));
      code = EXIT.error;
    }
  }
  return code;
}

// ── logs ────────────────────────────────────────────────────────────────────

export async function cmdLogs(ctx: AppContext): Promise<number> {
  if (ctx.flag("prune")) {
    const removed = pruneLogs(ctx.paths.logsDir, ctx.config.privacy.logRetentionDays);
    ctx.print(
      `Removed ${removed.length} log file(s) older than ${ctx.config.privacy.logRetentionDays} days.`,
      { removed },
    );
    return EXIT.ok;
  }
  const limit = Number.parseInt(ctx.opt("limit") ?? "40", 10);
  const entries = readRecentLogEntries(ctx.paths.logsDir, Number.isFinite(limit) && limit > 0 ? limit : 40);
  const exportPath = ctx.opt("export");
  if (exportPath) {
    const text = entries.map((e) => redactPaths(redactText(JSON.stringify(redactValue(e))))).join("\n");
    atomicWriteFile(exportPath, `${text}\n`);
    ctx.print(`Exported ${entries.length} redacted log entries to ${exportPath}`, {
      exported: entries.length,
      path: exportPath,
    });
    return EXIT.ok;
  }
  ctx.print(
    () =>
      entries.length
        ? entries
            .map((e) => {
              const lvl =
                e.level === "error" ? c.err(e.level) : e.level === "warn" ? c.warn(e.level) : c.grey(e.level);
              return `${c.grey(e.ts.replace("T", " ").slice(0, 19))} ${lvl.padEnd(5)} ${c.light(e.event)} ${e.message}`;
            })
            .join("\n") + c.grey(`\n\nLog directory: ${ctx.paths.logsDir}`)
        : `No log entries yet. Log directory: ${ctx.paths.logsDir}`,
    { entries, logsDir: ctx.paths.logsDir, files: listLogFiles(ctx.paths.logsDir) },
  );
  return EXIT.ok;
}

// ── uninstall ───────────────────────────────────────────────────────────────

function ownedRoots(ctx: AppContext): string[] {
  const override = process.env.PARADOX_FOCUSCODE_HOME;
  return [ctx.paths.configDir, ctx.paths.dataDir].filter((dir) => {
    const name = basename(dir);
    const ok =
      name === APP_DIR_NAME || name === APP_ID || (override !== undefined && isWithin(override, dir));
    if (!ok) throw new Error(`Refusing to remove unexpected directory: ${dir}`);
    return existsSync(dir);
  });
}

function countFiles(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else {
        files++;
        bytes += st.size;
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

export async function cmdUninstall(ctx: AppContext): Promise<number> {
  const roots = ownedRoots(ctx);
  const lines = roots.map((r) => {
    const { files, bytes } = countFiles(r);
    return `  ${r}  ${c.grey(`(${files} files, ${formatBytes(bytes)})`)}`;
  });
  ctx.print(
    () =>
      box("Uninstall preview", [
        "Paradox FocusCode's own data that will be erased:",
        ...(lines.length ? lines : [c.grey("  (no data directories exist)")]),
        "",
        kv("OpenCode", c.ok("untouched (install, config and credentials)")),
        kv("Credential Manager", c.grey("entries removed only via `secrets remove`")),
        kv("Executable", c.grey(process.execPath)),
      ]),
    { roots, executable: process.execPath },
  );
  if (roots.length === 0) {
    ctx.print("Nothing to erase.");
  } else {
    if (ctx.flag("dry-run") || (!ctx.interactive && ctx.opt("confirm") === undefined)) {
      ctx.print(c.grey("Dry run: nothing removed. Use --confirm UNINSTALL to proceed non-interactively."), {
        dryRun: true,
      });
      return EXIT.ok;
    }
    if (!(await confirmTyped(ctx.io, "UNINSTALL", ctx.opt("confirm"), "Erase all Paradox FocusCode data?")))
      return EXIT.declined;
    for (const r of roots) rmSync(r, { recursive: true, force: true });
    ctx.print(c.ok("Paradox FocusCode data erased."));
  }
  ctx.print(
    c.grey(
      "To remove the program itself, run scripts\\uninstall.ps1 from the release package, or delete the executable:\n  " +
        process.execPath,
    ),
  );
  return EXIT.ok;
}
