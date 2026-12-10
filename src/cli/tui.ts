import { parseConfig } from "../core/config.ts";
import { ProfileManager } from "../prompts/profiles.ts";
import { formatModelRef } from "../providers/fallback.ts";
import { APP_NAME, EXIT, VERSION } from "../shared/constants.ts";
import { cmdDiagnostics, gatherStatus, renderStatusLines } from "./commands/diagnostics.ts";
import { applyConfigChange, cmdConfig, cmdReset, openInEditor } from "./commands/maintenance.ts";
import { cmdProfiles } from "./commands/profiles.ts";
import { cmdProviders, listModelsFor, setActiveModel } from "./commands/providers.ts";
import { cmdLaunch, cmdRecover } from "./commands/session.ts";
import type { AppContext } from "./context.ts";
import { box, c, LOGO, pad, readKey } from "./ui.ts";

const ACTIONS: Array<[string, string]> = [
  ["L", "Launch"],
  ["M", "Choose model"],
  ["P", "Profiles"],
  ["C", "Check providers"],
  ["R", "Recover"],
  ["X", "Reset"],
  ["D", "Diagnostics"],
  ["S", "Settings"],
  ["Q", "Exit"],
];

function clear(): void {
  process.stdout.write("\x1b[2J\x1b[H");
}

async function pause(): Promise<void> {
  process.stdout.write(c.grey("\nPress any key to return to the dashboard…"));
  await readKey();
}

async function drawDashboard(ctx: AppContext): Promise<void> {
  const s = await gatherStatus(ctx);
  clear();
  process.stdout.write(`\n${LOGO.map((l) => `  ${c.white(l)}`).join("\n")}\n`);
  process.stdout.write(
    `  ${c.bold(c.white(APP_NAME))} ${c.grey(`v${VERSION} · control layer for OpenCode`)}\n\n`,
  );
  process.stdout.write(`${box("Status", renderStatusLines(s))}\n\n`);
  const menu = ACTIONS.map(([k, label]) => `${c.inverse(` ${k} `)} ${pad(label, 16)}`);
  const rows: string[] = [];
  for (let i = 0; i < menu.length; i += 3) rows.push(`  ${menu.slice(i, i + 3).join(" ")}`);
  process.stdout.write(`${rows.join("\n")}\n\n`);
  process.stdout.write(
    c.grey(
      "  Usage limits are set by each provider. This app reports provider data only when the provider supplies it.\n",
    ),
  );
}

async function chooseModel(ctx: AppContext): Promise<void> {
  const adapters = await ctx.adapters();
  const usable = adapters.filter((a) => a.hasCredential() || a.id === "openrouter");
  clear();
  process.stdout.write(
    `${box(
      "Choose provider",
      usable.map(
        (a, i) =>
          `${c.white(String(i + 1))}  ${a.displayName}${a.hasCredential() ? "" : c.grey("  (public list, no key)")}`,
      ),
    )}\n`,
  );
  if (usable.length < adapters.length) {
    process.stdout.write(
      c.grey(
        `Providers without credentials are hidden. Add one with: paradox-focuscode secrets set <provider>\n`,
      ),
    );
  }
  const pick = Number.parseInt(await ctx.io.ask("Provider number (blank to cancel): "), 10);
  const adapter = usable[pick - 1];
  if (!adapter) return;
  process.stdout.write(c.grey(`Fetching models from ${adapter.displayName}…\n`));
  let models: Awaited<ReturnType<typeof listModelsFor>>;
  try {
    models = await listModelsFor(ctx, adapter.id);
  } catch (err) {
    process.stdout.write(`${c.err((err as Error).message)}\n`);
    return pause();
  }
  const term = (await ctx.io.ask(`${models.length} models. Filter (blank for all): `)).toLowerCase();
  const filtered = models
    .filter((m) => `${m.modelId} ${m.displayName}`.toLowerCase().includes(term))
    .slice(0, 40);
  process.stdout.write(
    `${filtered.map((m, i) => `${c.white(String(i + 1).padStart(3))}  ${pad(m.modelId, 50)} ${c.grey(m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k` : "")}`).join("\n")}\n`,
  );
  const n = Number.parseInt(await ctx.io.ask("Model number (blank to cancel): "), 10);
  const model = filtered[n - 1];
  if (!model) return;
  const cur = ctx.config.providers.active;
  if (cur && cur.provider !== model.providerId) {
    process.stdout.write(
      c.warn(
        `Note: switching from ${cur.provider} to ${model.providerId} sends future prompts and code context to a different provider.\n`,
      ),
    );
  }
  await setActiveModel(ctx, `${model.providerId}/${model.modelId}`);
  await pause();
}

async function settings(ctx: AppContext): Promise<void> {
  while (true) {
    const cfg = ctx.config;
    clear();
    process.stdout.write(
      `${box("Settings", [
        `${c.white("A")}  Autorestart: ${cfg.supervisor.enabled ? c.ok("on") : c.grey("off")} ${c.grey(`(max ${cfg.supervisor.maxRestarts} restarts)`)}`,
        `${c.white("U")}  Resume with --continue after restart: ${cfg.supervisor.resumeOnRestart ? c.ok("on") : c.grey("off")}`,
        `${c.white("F")}  Cross-provider fallback: ${cfg.providers.allowCrossProviderFallback ? c.warn("enabled") : c.grey("disabled")} ${c.grey(`(${cfg.providers.fallbackOrder.length} fallback models)`)}`,
        `${c.white("M")}  Active model: ${cfg.providers.active ? formatModelRef(cfg.providers.active) : c.grey("OpenCode default")}  ${c.grey("(clear with K)")}`,
        `${c.white("E")}  Edit config file in editor`,
        `${c.white("V")}  View full configuration`,
        `${c.white("B")}  Back`,
        "",
        c.grey(ctx.paths.configFile),
      ])}\n`,
    );
    const k = await readKey();
    const set = (patch: (x: typeof cfg) => unknown) =>
      applyConfigChange(ctx, parseConfig(patch(structuredClone(cfg))));
    if (k === "a")
      await set((x) => ({ ...x, supervisor: { ...x.supervisor, enabled: !x.supervisor.enabled } }));
    else if (k === "u")
      await set((x) => ({
        ...x,
        supervisor: { ...x.supervisor, resumeOnRestart: !x.supervisor.resumeOnRestart },
      }));
    else if (k === "f") {
      if (!cfg.providers.allowCrossProviderFallback) {
        process.stdout.write(
          c.warn(
            "\nEnabling this lets recovery switch to a model from a DIFFERENT provider (only from your fallbackOrder list,\nand only after you confirm each time). Your prompts and code context would then go to that provider.\n",
          ),
        );
      }
      await set((x) => ({
        ...x,
        providers: { ...x.providers, allowCrossProviderFallback: !x.providers.allowCrossProviderFallback },
      }));
    } else if (k === "m") {
      await chooseModel(ctx);
      continue;
    } else if (k === "k") await set((x) => ({ ...x, providers: { ...x.providers, active: null } }));
    else if (k === "e") {
      await openInEditor(ctx.paths.configFile);
      try {
        ctx.reloadConfig();
      } catch (err) {
        process.stdout.write(c.err((err as Error).message));
      }
    } else if (k === "v") {
      ctx.args.positionals = ["show"];
      await cmdConfig(ctx);
    } else return;
    await pause();
  }
}

async function profilesMenu(ctx: AppContext): Promise<void> {
  clear();
  ctx.args.positionals = ["list"];
  await cmdProfiles(ctx);
  const mgr = new ProfileManager(ctx.paths.profilesDir);
  process.stdout.write(
    c.grey("\nType a profile id to preview / set active, 'none' to clear, or blank to go back.\n"),
  );
  const id = await ctx.io.ask("> ");
  if (!id) return;
  if (id === "none") {
    ctx.args.positionals = ["clear"];
    await cmdProfiles(ctx);
    return pause();
  }
  const p = mgr.get(id);
  if (!p) {
    process.stdout.write(c.err(`Profile not found: ${id}\n`));
    return pause();
  }
  ctx.args.positionals = ["preview", id];
  try {
    await cmdProfiles(ctx);
  } catch (err) {
    process.stdout.write(
      `${c.warn((err as Error).message)}\n${c.grey("(Variables use defaults when launching from the dashboard.)")}\n`,
    );
  }
  ctx.args.positionals = ["use", id];
  await cmdProfiles(ctx);
  await pause();
}

async function run(ctx: AppContext, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    process.stdout.write(`\n${c.err("Error:")} ${(err as Error).message}\n`);
    ctx.logger.error("tui.error", (err as Error).message);
  }
}

export async function runDashboard(ctx: AppContext): Promise<number> {
  while (true) {
    await drawDashboard(ctx);
    const key = await readKey();
    ctx.args.positionals = [];
    ctx.args.options = {};
    switch (key) {
      case "l":
        clear();
        await run(ctx, () => cmdLaunch(ctx));
        await pause();
        break;
      case "m":
        await run(ctx, () => chooseModel(ctx));
        break;
      case "p":
        await run(ctx, () => profilesMenu(ctx));
        break;
      case "c":
        clear();
        process.stdout.write(c.grey("Checking providers…\n"));
        await run(ctx, () => cmdProviders(ctx));
        await pause();
        break;
      case "r":
        clear();
        await run(ctx, () => cmdRecover(ctx));
        await pause();
        break;
      case "x":
        clear();
        await run(ctx, () => cmdReset(ctx));
        await pause();
        break;
      case "d":
        clear();
        process.stdout.write(c.grey("Running diagnostics…\n"));
        await run(ctx, () => cmdDiagnostics(ctx));
        await pause();
        break;
      case "s":
        await run(ctx, () => settings(ctx));
        break;
      case "q":
      case "ctrl-c":
      case "escape":
        clear();
        return EXIT.ok;
    }
  }
}
