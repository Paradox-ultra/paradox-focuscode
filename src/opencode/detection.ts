import { existsSync, statSync } from "node:fs";
import { join, delimiter as posixDelimiter } from "node:path";
import type { AppConfig } from "../core/config.ts";
import { buildSpawnCommand, type CaptureRunner, runCapture } from "../core/exec.ts";

export type DetectionSource = "config" | "path" | "known-location";

export interface OpenCodeInstall {
  found: boolean;
  runnable: boolean;
  path: string | null;
  source: DetectionSource | null;
  version: string | null;
  error: string | null;
  /** Every location inspected, in order. */
  searched: string[];
}

export interface DetectDeps {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  isFile: (p: string) => boolean;
  run: CaptureRunner;
}

export const defaultDetectDeps = (): DetectDeps => ({
  env: process.env,
  platform: process.platform,
  isFile: (p) => {
    try {
      return existsSync(p) && statSync(p).isFile();
    } catch {
      return false;
    }
  },
  run: runCapture,
});

export function executableNames(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform !== "win32") return ["opencode"];
  const exts = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => [".exe", ".cmd", ".bat", ".com"].includes(e));
  // Prefer a native .exe over script shims.
  const ordered = [".exe", ...exts.filter((e) => e !== ".exe")];
  return [...new Set(ordered)].map((e) => `opencode${e}`);
}

/** Common install locations for the official installers (npm, install script, Scoop, Bun). */
export function knownLocations(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === "win32") {
    const home = env.USERPROFILE ?? "";
    const appData = env.APPDATA ?? (home ? join(home, "AppData", "Roaming") : "");
    const local = env.LOCALAPPDATA ?? (home ? join(home, "AppData", "Local") : "");
    return [
      home && join(home, ".opencode", "bin", "opencode.exe"),
      appData && join(appData, "npm", "opencode.cmd"),
      home && join(home, "scoop", "shims", "opencode.exe"),
      home && join(home, ".bun", "bin", "opencode.exe"),
      local && join(local, "Microsoft", "WinGet", "Links", "opencode.exe"),
    ].filter(Boolean) as string[];
  }
  const home = env.HOME ?? "";
  return [
    home && join(home, ".opencode", "bin", "opencode"),
    home && join(home, ".bun", "bin", "opencode"),
    home && join(home, ".local", "bin", "opencode"),
    "/usr/local/bin/opencode",
    "/opt/homebrew/bin/opencode",
  ].filter(Boolean) as string[];
}

export function parseVersion(output: string): string | null {
  const m = output.match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/);
  return m ? m[1]! : null;
}

export async function detectOpenCode(
  config: AppConfig,
  deps: DetectDeps = defaultDetectDeps(),
): Promise<OpenCodeInstall> {
  const searched: string[] = [];
  const candidates: Array<{ path: string; source: DetectionSource }> = [];

  const configured = config.opencode.executablePath;
  if (configured) candidates.push({ path: configured, source: "config" });

  const pathVar = deps.env.PATH ?? deps.env.Path ?? "";
  const sep = deps.platform === "win32" ? ";" : posixDelimiter;
  const names = executableNames(deps.platform, deps.env);
  for (const dir of pathVar.split(sep).filter(Boolean)) {
    for (const name of names)
      candidates.push({ path: join(dir.replace(/^"|"$/g, ""), name), source: "path" });
  }
  for (const p of knownLocations(deps.platform, deps.env))
    candidates.push({ path: p, source: "known-location" });

  for (const c of candidates) {
    searched.push(c.path);
    if (!deps.isFile(c.path)) {
      if (c.source === "config") {
        return {
          found: false,
          runnable: false,
          path: c.path,
          source: "config",
          version: null,
          error: `Configured executablePath does not exist: ${c.path}`,
          searched,
        };
      }
      continue;
    }
    return validate(c.path, c.source, searched, deps);
  }
  return {
    found: false,
    runnable: false,
    path: null,
    source: null,
    version: null,
    error: "OpenCode was not found on PATH or in known install locations.",
    searched,
  };
}

async function validate(
  path: string,
  source: DetectionSource,
  searched: string[],
  deps: DetectDeps,
): Promise<OpenCodeInstall> {
  let cmd: ReturnType<typeof buildSpawnCommand>;
  try {
    cmd = buildSpawnCommand(path, ["--version"], deps.platform, deps.env.ComSpec);
  } catch (err) {
    return {
      found: true,
      runnable: false,
      path,
      source,
      version: null,
      error: (err as Error).message,
      searched,
    };
  }
  const res = await deps.run(cmd, { timeoutMs: 15_000 });
  if (res.error || res.timedOut || res.code !== 0) {
    const why = res.error ?? (res.timedOut ? "timed out" : `exit code ${res.code}`);
    return {
      found: true,
      runnable: false,
      path,
      source,
      version: null,
      error: `'opencode --version' failed: ${why}`,
      searched,
    };
  }
  const version = parseVersion(`${res.stdout}\n${res.stderr}`);
  return {
    found: true,
    runnable: true,
    path,
    source,
    version,
    error: version ? null : "Could not parse version",
    searched,
  };
}
