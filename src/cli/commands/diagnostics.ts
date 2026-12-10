import { existsSync } from "node:fs";
import { atomicWriteFile, ensureDir, sha256File } from "../../core/fs.ts";
import { listLogFiles } from "../../core/logger.ts";
import { redactPaths, redactValue } from "../../core/redact.ts";
import { isPidAlive, loadState } from "../../core/state.ts";
import { defaultConnectivityDeps, readProxyEnv, runConnectivity } from "../../diagnostics/connectivity.ts";
import { collectEnvironment } from "../../diagnostics/environment.ts";
import { checkForUpdate } from "../../diagnostics/update-check.ts";
import {
  inspectOpenCodeConfig,
  openCodeConfigCandidates,
  readOpenCodeConfig,
} from "../../opencode/config-reader.ts";
import { detectOpenCode } from "../../opencode/detection.ts";
import { ProfileManager } from "../../prompts/profiles.ts";
import { formatModelRef } from "../../providers/fallback.ts";
import { APP_NAME, EXIT, RELEASE_REPO, VERSION } from "../../shared/constants.ts";
import type { AppContext } from "../context.ts";
import { box, c, formatAgo, kv, statusBadge } from "../ui.ts";
import { checkpointStore, INSTALL_HINT, refreshCheckpoints } from "./session.ts";

export async function gatherStatus(ctx: AppContext) {
  refreshCheckpoints(ctx);
  const opencode = await detectOpenCode(ctx.config);
  const state = loadState(ctx.paths);
  const child =
    state.child && isPidAlive(state.child.ownerPid) && isPidAlive(state.child.pid) ? state.child : null;
  const store = checkpointStore(ctx);
  const checkpoints = store.list();
  return {
    app: { name: APP_NAME, version: VERSION },
    opencode,
    activeModel: ctx.config.providers.active ? formatModelRef(ctx.config.providers.active) : null,
    activeProfile: ctx.config.activeProfile,
    child: child ? { ...child, status: "running" } : { status: "not running" },
    lastLaunch: state.lastLaunch,
    lastExit: state.lastExit,
    lastFailure: state.lastFailure,
    lastRecovery: state.lastRecovery,
    lastProviderCheck: state.lastProviderCheck,
    task:
      checkpoints.find((c) => c.state === "active") ??
      checkpoints.find((c) => c.state === "interrupted") ??
      null,
    supervisor: ctx.config.supervisor,
    paths: { config: ctx.paths.configFile, data: ctx.paths.dataDir },
  };
}

export function renderStatusLines(s: Awaited<ReturnType<typeof gatherStatus>>): string[] {
  const oc = s.opencode;
  return [
    kv(
      "OpenCode",
      oc.runnable
        ? `${c.ok("installed")} ${c.white(oc.version ?? "?")} ${c.grey(`(${oc.source}: ${oc.path})`)}`
        : c.err(oc.error ?? "not found"),
    ),
    kv("Model", s.activeModel ? c.white(s.activeModel) : c.grey("OpenCode default")),
    kv("Profile", s.activeProfile ? c.white(s.activeProfile) : c.grey("none")),
    kv(
      "Process",
      s.child.status === "running"
        ? `${statusBadge("running")} ${c.grey(`pid ${(s.child as { pid: number }).pid}`)}`
        : c.grey("not running"),
    ),
    kv("Task", s.task ? `${s.task.title} ${c.grey("·")} ${statusBadge(s.task.state)}` : c.grey("none")),
    kv(
      "Provider check",
      s.lastProviderCheck
        ? `${s.lastProviderCheck.provider}: ${statusBadge(s.lastProviderCheck.status)} ${c.grey(formatAgo(s.lastProviderCheck.at))}`
        : c.grey("never (run providers)"),
    ),
    kv(
      "Last exit",
      s.lastExit
        ? `${statusBadge(s.lastExit.classification)} ${c.grey(`code ${s.lastExit.code ?? "—"} · ${formatAgo(s.lastExit.at)}`)}`
        : c.grey("—"),
    ),
    kv(
      "Last failure",
      s.lastFailure
        ? `${c.warn(s.lastFailure.kind)} ${c.grey(`${s.lastFailure.message} · ${formatAgo(s.lastFailure.at)}`)}`
        : c.grey("—"),
    ),
    kv(
      "Last recovery",
      s.lastRecovery ? `${s.lastRecovery.action} ${c.grey(formatAgo(s.lastRecovery.at))}` : c.grey("—"),
    ),
    kv(
      "Autorestart",
      s.supervisor.enabled
        ? `${c.ok("on")} ${c.grey(`max ${s.supervisor.maxRestarts}, backoff ${s.supervisor.initialBackoffMs}–${s.supervisor.maxBackoffMs}ms`)}`
        : c.grey("off"),
    ),
  ];
}

export async function cmdStatus(ctx: AppContext): Promise<number> {
  const s = await gatherStatus(ctx);
  ctx.print(() => box(`${APP_NAME} ${VERSION}`, renderStatusLines(s)), s);
  return EXIT.ok;
}

export async function cmdDiagnostics(ctx: AppContext): Promise<number> {
  const offline = ctx.flag("offline");
  const env = await collectEnvironment(ctx.paths);
  const opencode = await detectOpenCode(ctx.config);
  const adapters = await ctx.adapters();
  const hosts = adapters.flatMap((a) => a.hostnames);
  const connectivity = offline
    ? null
    : await runConnectivity(hosts, defaultConnectivityDeps(), {
        env: readProxyEnv(),
        winhttp: env.winhttpProxy,
      });
  const report = {
    generatedAt: new Date().toISOString(),
    environment: env,
    opencode,
    credentials: adapters.map((a) => ({ provider: a.id, configured: a.hasCredential() })),
    connectivity,
    note: "No prompts, code, credentials or personal data were transmitted. Connectivity checks are unauthenticated HEAD requests.",
  };
  const exportPath = ctx.opt("export");
  if (exportPath) {
    atomicWriteFile(exportPath, `${redactPaths(JSON.stringify(redactValue(report), null, 2))}\n`);
    ctx.print(`Redacted diagnostics report written to ${exportPath}`, { path: exportPath });
    return EXIT.ok;
  }
  ctx.print(() => {
    const out: string[] = [];
    out.push(
      box("Environment", [
        kv("OS", `${env.os.platform} ${env.os.release} ${env.os.arch}`),
        kv("Runtime", env.app.runtime),
        kv(
          "Elevated",
          env.elevated === null
            ? c.grey("unknown")
            : env.elevated
              ? c.warn("yes — not recommended")
              : c.ok("no"),
        ),
        ...Object.entries(env.tools).map(([k, v]) =>
          kv(k, v.found ? (v.version ?? "found") : c.grey("not found")),
        ),
        kv(
          "OpenCode",
          opencode.runnable ? `${opencode.version} (${opencode.path})` : c.err(opencode.error ?? "not found"),
        ),
      ]),
    );
    if (connectivity) {
      out.push(
        box("Network", [
          ...connectivity.hosts.map(
            (h) =>
              `${h.verdict === "reachable" ? c.ok("✔") : c.err("✖")} ${h.host.padEnd(36)} ${c.grey(
                `dns ${h.dns.ok ? `${h.dns.ms}ms` : "fail"} · https ${h.https.ok ? `${h.https.ms}ms (HTTP ${h.https.status})` : (h.https.error ?? "fail")}`,
              )}`,
          ),
          "",
          kv(
            "Assessment",
            {
              ok: c.ok("all provider endpoints reachable"),
              local_network: c.err(
                "nothing reachable — likely a local network, DNS, proxy or firewall problem",
              ),
              provider_side: c.warn("one provider unreachable — likely provider-side"),
              partial: c.warn("several endpoints unreachable"),
            }[connectivity.assessment],
          ),
          kv(
            "Proxy (env)",
            Object.keys(connectivity.proxy.env).length
              ? JSON.stringify(connectivity.proxy.env)
              : c.grey("none"),
          ),
          kv("Proxy (WinHTTP)", connectivity.proxy.winhttp ?? c.grey("n/a")),
          c.grey("Read-only: network, proxy, VPN and DNS settings are never changed."),
        ]),
      );
    }
    return out.join("\n");
  }, report);
  return EXIT.ok;
}

type Check = { name: string; status: "pass" | "warn" | "fail"; detail: string };

export async function cmdDoctor(ctx: AppContext): Promise<number> {
  const checks: Check[] = [];
  const add = (name: string, status: Check["status"], detail: string) =>
    checks.push({ name, status, detail });

  try {
    ctx.reloadConfig();
    add(
      "Configuration",
      "pass",
      existsSync(ctx.paths.configFile) ? ctx.paths.configFile : "defaults (no config file yet)",
    );
  } catch (err) {
    add("Configuration", "fail", (err as Error).message);
  }
  try {
    ensureDir(ctx.paths.dataDir);
    ensureDir(ctx.paths.configDir);
    add("Data directories", "pass", `${ctx.paths.configDir}, ${ctx.paths.dataDir}`);
  } catch (err) {
    add("Data directories", "fail", (err as Error).message);
  }
  const oc = await detectOpenCode(ctx.config);
  if (oc.runnable) add("OpenCode", "pass", `${oc.version} at ${oc.path}`);
  else add("OpenCode", "fail", `${oc.error}\n      ${INSTALL_HINT.replace(/\n/g, "\n      ")}`);

  const env = await collectEnvironment(ctx.paths);
  add(
    "Git",
    env.tools.git?.found ? "pass" : "warn",
    env.tools.git?.version ?? "git not found on PATH (recommended for session work)",
  );
  add(
    "Privileges",
    env.elevated ? "warn" : "pass",
    env.elevated
      ? "Running elevated; Paradox FocusCode does not need administrator rights."
      : "standard user",
  );

  const adapters = await ctx.adapters();
  const withKeys = adapters.filter((a) => a.hasCredential()).map((a) => a.id);
  add(
    "Provider credentials",
    withKeys.length ? "pass" : "warn",
    withKeys.length
      ? withKeys.join(", ")
      : "none found (OpenCode may still have its own; run `paradox-focuscode secrets set <provider>` to enable model listing)",
  );

  for (const f of openCodeConfigCandidates(process.cwd())
    .map((x) => readOpenCodeConfig(x.path, x.scope))
    .filter((x) => x.exists)) {
    const issues = inspectOpenCodeConfig(f);
    const worst = issues.some((i) => i.severity === "error")
      ? "fail"
      : issues.some((i) => i.severity === "warning")
        ? "warn"
        : "pass";
    add(
      `OpenCode config (${f.scope})`,
      worst,
      issues.length ? issues.map((i) => i.message).join("; ") : f.path,
    );
  }
  const profiles = new ProfileManager(ctx.paths.profilesDir).validateAll();
  const bad = profiles.filter((p) => p.error);
  add(
    "Prompt profiles",
    bad.length ? "warn" : "pass",
    bad.length
      ? `${bad.length} invalid: ${bad.map((b) => b.file).join(", ")}`
      : `${profiles.length} user profile(s) valid`,
  );
  add(
    "Logs",
    "pass",
    `${listLogFiles(ctx.paths.logsDir).length} file(s), retention ${ctx.config.privacy.logRetentionDays} days`,
  );
  add("Telemetry", "pass", "none (not implemented)");

  const failed = checks.some((x) => x.status === "fail");
  ctx.print(
    () =>
      box(
        "Doctor",
        checks.map(
          (x) =>
            `${x.status === "pass" ? c.ok("✔") : x.status === "warn" ? c.warn("!") : c.err("✖")} ${c.white(x.name.padEnd(26))} ${c.grey(x.detail)}`,
        ),
      ),
    { ok: !failed, checks },
  );
  return failed ? EXIT.error : EXIT.ok;
}

export async function cmdUpdateCheck(ctx: AppContext): Promise<number> {
  const result = await checkForUpdate((u, i) => fetch(u, i));
  const verify = ctx.opt("verify");
  if (verify) {
    if (!existsSync(verify)) throw new Error(`File not found: ${verify}`);
    const actual = sha256File(verify);
    const name = verify.split(/[\\/]/).pop()!;
    const expected = result.latest?.checksums[name];
    const ok = expected !== undefined && expected === actual;
    ctx.print(
      expected
        ? ok
          ? `${c.ok("✔ Checksum matches")} ${name} in release ${result.latest!.tag} (sha256 ${actual})`
          : `${c.err("✖ Checksum MISMATCH")} for ${name}\n  expected ${expected}\n  actual   ${actual}\nDo not run this file.`
        : `${c.warn("No published checksum for")} ${name}. sha256: ${actual}`,
      { file: name, sha256: actual, expected: expected ?? null, match: ok },
    );
    return ok ? EXIT.ok : EXIT.error;
  }
  ctx.print(() => {
    if (result.error)
      return `${c.warn("Update check failed:")} ${result.error}\n${c.grey(`Releases: https://github.com/${RELEASE_REPO}/releases`)}`;
    const l = result.latest!;
    return [
      kv("Installed", VERSION),
      kv("Latest", `${l.version} ${c.grey(l.publishedAt ?? "")}`),
      result.updateAvailable ? c.ok(`Update available: ${l.url}`) : c.ok("You are up to date."),
      c.grey(
        "Paradox FocusCode never downloads or installs updates itself. Download manually, then verify with:",
      ),
      c.grey("  paradox-focuscode update-check --verify <downloaded-file>"),
    ].join("\n");
  }, result);
  return EXIT.ok;
}
