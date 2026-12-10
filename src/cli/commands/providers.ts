import { diffObjects, parseConfig, saveConfig } from "../../core/config.ts";
import { updateState } from "../../core/state.ts";
import { BUILTIN_SPECS } from "../../providers/adapters.ts";
import { formatModelRef, parseModelRef } from "../../providers/fallback.ts";
import { CRED_PREFIX, windowsCredentialBackend } from "../../providers/secrets.ts";
import type { ModelInfo, ProviderAdapter, ProviderHealth, UsageSnapshot } from "../../providers/types.ts";
import { EXIT } from "../../shared/constants.ts";
import type { AppContext } from "../context.ts";
import { box, c, confirmYesNo, kv, pad, statusBadge } from "../ui.ts";

interface ProviderRow {
  id: string;
  name: string;
  credential: string | null;
  health: ProviderHealth | null;
  usage: UsageSnapshot | null;
  usageError: string | null;
}

function formatUsage(u: UsageSnapshot | null, err: string | null): string {
  if (err) return c.grey(`usage: ${err}`);
  if (!u) return c.grey("usage: Not provided by this provider");
  const parts: string[] = [];
  if (u.used !== null) parts.push(`used ${u.used}`);
  if (u.limit !== null) parts.push(`limit ${u.limit}`);
  if (u.remaining !== null) parts.push(`remaining ${u.remaining}`);
  if (parts.length === 0) parts.push("no limit reported");
  parts.push(`reset ${u.resetAt ?? "Unknown"}`);
  return c.grey(`usage (${u.unit}): ${parts.join(", ")} — source ${u.source}, ${u.fetchedAt}`);
}

export async function collectProviderRows(ctx: AppContext, online: boolean): Promise<ProviderRow[]> {
  const store = await ctx.secrets();
  const adapters = await ctx.adapters();
  return Promise.all(
    adapters.map(async (a): Promise<ProviderRow> => {
      const credVar = a.credentialEnvVars.find((v) => store.sourceOf(v));
      const row: ProviderRow = {
        id: a.id,
        name: a.displayName,
        credential: credVar ? `${credVar} (${store.sourceOf(credVar)})` : null,
        health: null,
        usage: null,
        usageError: null,
      };
      if (!online) return row;
      row.health = await a.checkConnectivity();
      if (
        a.getUsage &&
        a.hasCredential() &&
        ctx.config.ui.showUsageWhenAvailable &&
        row.health.status === "available"
      ) {
        try {
          row.usage = await a.getUsage();
        } catch (err) {
          row.usageError = a.classifyError(err).message;
        }
      }
      return row;
    }),
  );
}

export async function cmdProviders(ctx: AppContext): Promise<number> {
  const online = !ctx.flag("offline");
  const rows = await collectProviderRows(ctx, online);
  const active = ctx.config.providers.active;
  for (const r of rows) {
    if (r.health)
      ctx.logger.info("provider.health", `${r.id}: ${r.health.status}`, { detail: r.health.detail });
  }
  const act = rows.find((r) => r.id === active?.provider)?.health;
  if (act)
    updateState(ctx.paths, {
      lastProviderCheck: { at: act.checkedAt, provider: act.providerId, status: act.status },
    });

  ctx.print(
    () => {
      const lines: string[] = [];
      for (const r of rows) {
        const status = r.health ? statusBadge(r.health.status) : c.grey("not checked");
        const marker = active?.provider === r.id ? c.white("●") : " ";
        lines.push(
          `${marker} ${pad(c.white(r.name), 26)} ${pad(status, 26)} ${r.credential ? c.grey(`key: ${r.credential}`) : c.grey("key: none")}`,
        );
        if (r.health) {
          const extra = r.health.latencyMs !== null ? ` · ${r.health.latencyMs}ms` : "";
          const ra = r.health.retryAfterMs
            ? ` · retry after ${Math.ceil(r.health.retryAfterMs / 1000)}s (provider Retry-After)`
            : "";
          lines.push(`    ${c.grey(r.health.detail + extra + ra)}`);
        }
        if (r.health?.status === "available" && r.credential) {
          const hasUsageApi = r.id === "openrouter";
          lines.push(
            `    ${hasUsageApi ? formatUsage(r.usage, r.usageError) : c.grey("usage: Not provided by this provider")}`,
          );
        }
      }
      lines.push("", c.grey(`Active model: ${active ? formatModelRef(active) : "OpenCode default"}`));
      lines.push(
        c.grey(
          `Cross-provider fallback: ${ctx.config.providers.allowCrossProviderFallback ? "enabled (opt-in)" : "disabled"}`,
        ),
      );
      return box("Providers", lines);
    },
    { active, providers: rows },
  );
  return EXIT.ok;
}

async function findAdapter(ctx: AppContext, id: string): Promise<ProviderAdapter> {
  const a = (await ctx.adapters()).find((x) => x.id === id);
  if (!a)
    throw new Error(`Unknown provider: ${id}. Known: ${(await ctx.adapters()).map((x) => x.id).join(", ")}`);
  return a;
}

export async function setActiveModel(ctx: AppContext, ref: string): Promise<boolean> {
  const parsed = parseModelRef(ref);
  if (!parsed) throw new Error(`Expected provider/model, got ${ref}`);
  const before = ctx.config;
  const after = parseConfig({ ...before, providers: { ...before.providers, active: parsed } });
  const diff = diffObjects(before, after);
  if (diff.length === 0) {
    ctx.print(`Active model is already ${ref}.`);
    return true;
  }
  if (!ctx.flags.json)
    process.stdout.write(`${diff.map((l) => (l.startsWith("+") ? c.ok(l) : c.err(l))).join("\n")}\n`);
  if (
    !(await confirmYesNo(
      ctx.io,
      "Save this change to Paradox FocusCode settings?",
      ctx.flags.yes || !ctx.interactive,
    ))
  )
    return false;
  const backup = saveConfig(ctx.paths, after);
  ctx.reloadConfig();
  ctx.logger.info("config.model", `Active model set to ${ref}`);
  ctx.print(
    `${c.ok("Active model:")} ${ref}\n${c.grey("Applied at launch via OpenCode's --model flag. OpenCode's own config is unchanged.")}${backup ? c.grey(`\nBackup: ${backup}`) : ""}`,
    { active: parsed, backup },
  );
  return true;
}

export async function listModelsFor(ctx: AppContext, providerId: string): Promise<ModelInfo[]> {
  const a = await findAdapter(ctx, providerId);
  try {
    return await a.listModels();
  } catch (err) {
    const e = a.classifyError(err);
    throw new Error(
      `${a.displayName}: ${e.message}${e.retryAfterMs ? ` (retry after ${Math.ceil(e.retryAfterMs / 1000)}s)` : ""}`,
    );
  }
}

export async function cmdModels(ctx: AppContext): Promise<number> {
  const [first, second] = ctx.args.positionals;
  if (first === "use") {
    if (!second) throw new Error("Usage: models use <provider/model>");
    return (await setActiveModel(ctx, second)) ? EXIT.ok : EXIT.declined;
  }
  if (first === "clear") {
    const after = parseConfig({ ...ctx.config, providers: { ...ctx.config.providers, active: null } });
    saveConfig(ctx.paths, after);
    ctx.print("Active model cleared; OpenCode will use its own default.", { active: null });
    return EXIT.ok;
  }
  const providerIds = first
    ? [first]
    : (await ctx.adapters()).filter((a) => a.hasCredential() || a.id === "openrouter").map((a) => a.id);
  const search = ctx.opt("search")?.toLowerCase();
  const results: Record<string, ModelInfo[] | { error: string }> = {};
  for (const id of providerIds) {
    try {
      let models = await listModelsFor(ctx, id);
      if (search)
        models = models.filter((m) => `${m.modelId} ${m.displayName}`.toLowerCase().includes(search));
      results[id] = models;
    } catch (err) {
      results[id] = { error: (err as Error).message };
    }
  }
  ctx.print(
    () =>
      Object.entries(results)
        .map(([id, r]) => {
          if (!Array.isArray(r)) return `${c.white(id)}\n  ${c.err(r.error)}`;
          const lines = r
            .slice(0, ctx.flag("all") ? r.length : 50)
            .map(
              (m) =>
                `  ${pad(`${id}/${m.modelId}`, 56)} ${c.grey(m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k ctx` : "")} ${c.grey(m.capabilities.join(","))}`,
            );
          const more =
            r.length > lines.length
              ? c.grey(`  … ${r.length - lines.length} more (use --all or --search)`)
              : "";
          return [
            `${c.white(id)} ${c.grey(`(${r.length} models, source: ${r[0]?.source ?? "n/a"})`)}`,
            ...lines,
            more,
          ]
            .filter(Boolean)
            .join("\n");
        })
        .join("\n\n") || "No providers with credentials. Run `paradox-focuscode secrets set <provider>`.",
    results,
  );
  return EXIT.ok;
}

function resolveEnvVar(ctx: AppContext, target: string): string {
  if (/^[A-Z_][A-Z0-9_]*$/.test(target)) return target;
  const spec = BUILTIN_SPECS.find((s) => s.id === target);
  if (spec) return spec.credentialEnvVars[0]!;
  const custom = ctx.config.providers.custom.find((p) => p.id === target);
  if (custom?.apiKeyEnv) return custom.apiKeyEnv;
  throw new Error(`Unknown provider or env var: ${target}`);
}

export async function cmdSecrets(ctx: AppContext): Promise<number> {
  const [sub, target] = ctx.args.positionals;
  const backend = windowsCredentialBackend();
  if (!sub || sub === "list") {
    const store = await ctx.secrets();
    const rows = ctx.credentialEnvVars().map((v) => ({ envVar: v, source: store.sourceOf(v) }));
    ctx.print(
      () =>
        box("Credentials (values never shown)", [
          ...rows.map((r) => kv(r.envVar, r.source ? c.ok(r.source) : c.grey("not set"), 32)),
          "",
          c.grey("Environment variables take precedence over Windows Credential Manager entries."),
        ]),
      { credentials: rows },
    );
    return EXIT.ok;
  }
  if (!target) throw new Error(`Usage: secrets ${sub} <provider|ENV_VAR>`);
  const envVar = resolveEnvVar(ctx, target);
  if (!backend.available)
    throw new Error(
      "Credential Manager storage is only available on Windows; set the environment variable instead.",
    );
  if (sub === "set") {
    if (!ctx.interactive)
      throw new Error("secrets set requires an interactive terminal (the key is read without echo).");
    const value = await ctx.io.askHidden(`Paste API key for ${envVar} (input hidden): `);
    if (!value) {
      ctx.print("No key entered; nothing changed.");
      return EXIT.declined;
    }
    await backend.write(CRED_PREFIX + envVar, value);
    ctx.logger.info("secrets.set", `Stored credential for ${envVar} in Windows Credential Manager`);
    ctx.print(`${c.ok("Stored")} ${envVar} in Windows Credential Manager (target ${CRED_PREFIX}${envVar}).`);
    return EXIT.ok;
  }
  if (sub === "remove") {
    if (
      !(await confirmYesNo(
        ctx.io,
        `Remove the Paradox FocusCode entry for ${envVar} from Credential Manager? (OpenCode's own credentials are not affected)`,
        ctx.flags.yes,
      ))
    ) {
      return EXIT.declined;
    }
    const ok = await backend.remove(CRED_PREFIX + envVar);
    ctx.logger.info("secrets.remove", `Removed credential entry for ${envVar}`, { removed: ok });
    ctx.print(ok ? `Removed ${CRED_PREFIX}${envVar}.` : `No entry found for ${envVar}.`, { removed: ok });
    return EXIT.ok;
  }
  throw new Error(`Unknown secrets subcommand: ${sub}`);
}
