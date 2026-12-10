#!/usr/bin/env bun
import { ConfigError } from "../core/config.ts";
import { pruneLogs } from "../core/logger.ts";
import { APP_ID, APP_NAME, EXIT, VERSION } from "../shared/constants.ts";
import { cmdDiagnostics, cmdDoctor, cmdStatus, cmdUpdateCheck } from "./commands/diagnostics.ts";
import { cmdConfig, cmdLogs, cmdReset, cmdUninstall } from "./commands/maintenance.ts";
import { cmdProfiles } from "./commands/profiles.ts";
import { cmdModels, cmdProviders, cmdSecrets } from "./commands/providers.ts";
import { cmdLaunch, cmdRecover } from "./commands/session.ts";
import { AppContext, parseArgs, UsageError } from "./context.ts";
import { runDashboard } from "./tui.ts";
import { c } from "./ui.ts";

const HELP = `${APP_NAME} ${VERSION}
A Windows-first control layer for OpenCode: launch, monitor, recover and continue
AI coding sessions across the model providers you are authorized to use.

Usage: ${APP_ID} [command] [options]

Commands:
  (none)                 Open the interactive dashboard
  launch                 Launch OpenCode under supervision (autorestart, checkpoints)
      --model p/m          Use a specific model (passed as --model to OpenCode)
      --profile <id>       Apply a prompt profile   --var name=value (repeatable)
      --task "<title>"     Title for the task checkpoint   --summary "<text>"
      --cwd <dir>          Working directory   --session <id>   --continue
      -- <args>            Extra arguments passed through to OpenCode
  status                 Show OpenCode, process, task and recovery status
  providers [--offline]  Provider health, credentials and provider-reported usage
  models [provider]      List models (--search q, --all) | models use p/m | models clear
  secrets [list|set|remove] <provider>   Manage API keys in Windows Credential Manager
  config [show|path|get|set|edit|validate]
  profiles [list|show|preview|create|edit|duplicate|import|export|enable|disable|delete|use|clear|validate]
  recover                Resume an interrupted task (--resume, --print-summary, --id)
      recover list | complete <id> | delete <id> | export <id> | note <id> "<step>" | prune
  reset [mode]           Reset center: restart, cache, settings, state, logs, checkpoints,
                         opencode-config, reauth, backups, restore <id>   (--dry-run, --confirm RESET)
  diagnostics            Environment and network diagnostics (--offline, --export <file>)
  logs                   Show recent logs (--limit N, --export <file>, --prune)
  update-check           Check GitHub releases (--verify <file> to check a download's SHA-256)
  doctor                 Run health checks
  uninstall              Erase Paradox FocusCode's own data (--dry-run, --confirm UNINSTALL)

Global options:
  -h, --help  -v, --version  --json  --no-color  --non-interactive  -y, --yes

Usage limits are governed by each provider's plans and policies. ${APP_NAME} never
rotates IPs, cycles accounts or bypasses rate limits.`;

type Handler = (ctx: AppContext) => Promise<number>;
const COMMANDS: Record<string, Handler> = {
  launch: cmdLaunch,
  status: cmdStatus,
  providers: cmdProviders,
  models: cmdModels,
  secrets: cmdSecrets,
  config: cmdConfig,
  profiles: cmdProfiles,
  recover: cmdRecover,
  reset: cmdReset,
  diagnostics: cmdDiagnostics,
  logs: cmdLogs,
  "update-check": cmdUpdateCheck,
  doctor: cmdDoctor,
  uninstall: cmdUninstall,
};

export async function main(argv: string[]): Promise<number> {
  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\nRun '${APP_ID} --help' for usage.\n`);
    return EXIT.usage;
  }
  const o = args.options;
  if (o.version) {
    process.stdout.write(`${VERSION}\n`);
    return EXIT.ok;
  }
  if (o.help || args.command === "help") {
    process.stdout.write(`${HELP}\n`);
    return EXIT.ok;
  }
  const flags = {
    json: o.json === true,
    noColor: o["no-color"] === true,
    nonInteractive: o["non-interactive"] === true,
    yes: o.yes === true,
  };
  const ctx = new AppContext(flags, args);

  try {
    if (args.command === null) {
      if (!ctx.interactive) {
        process.stdout.write(`${HELP}\n`);
        return EXIT.ok;
      }
      return await runDashboard(ctx);
    }
    const handler = COMMANDS[args.command];
    if (!handler) throw new UsageError(`Unknown command: ${args.command}`);
    // Housekeeping: apply log retention quietly.
    try {
      pruneLogs(ctx.paths.logsDir, ctx.config.privacy.logRetentionDays);
    } catch {
      /* ignore */
    }
    ctx.logger.debug("cli.command", args.command);
    return await handler(ctx);
  } catch (err) {
    const e = err as Error;
    ctx.logger.error("cli.error", e.message, { command: args.command });
    if (flags.json) process.stdout.write(`${JSON.stringify({ ok: false, error: e.message }, null, 2)}\n`);
    else process.stderr.write(`${c.err("Error:")} ${e.message}\n`);
    if (err instanceof UsageError) return EXIT.usage;
    if (err instanceof ConfigError) {
      process.stderr.write(
        c.grey(`Fix the file at ${ctx.paths.configFile}, or run '${APP_ID} reset settings'.\n`),
      );
    }
    return EXIT.error;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`Fatal: ${(err as Error).message}\n`);
      process.exit(EXIT.error);
    },
  );
}
