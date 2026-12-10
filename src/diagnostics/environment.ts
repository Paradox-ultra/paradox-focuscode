import { accessSync, constants, existsSync } from "node:fs";
import { arch, platform, release } from "node:os";
import { type CaptureRunner, runCapture } from "../core/exec.ts";
import type { AppPaths } from "../core/paths.ts";
import { VERSION } from "../shared/constants.ts";

export interface EnvironmentReport {
  app: { version: string; runtime: string };
  os: { platform: string; release: string; arch: string };
  elevated: boolean | null;
  tools: Record<string, { found: boolean; version: string | null }>;
  paths: Record<string, { path: string; exists: boolean; writable: boolean }>;
  winhttpProxy: string | null;
}

async function toolVersion(
  run: CaptureRunner,
  file: string,
  args: string[],
): Promise<{ found: boolean; version: string | null }> {
  const r = await run({ file, args, display: file }, { timeoutMs: 10_000 });
  if (r.error || r.code !== 0) return { found: false, version: null };
  const line = `${r.stdout}${r.stderr}`.trim().split(/\r?\n/)[0] ?? "";
  return { found: true, version: line.slice(0, 120) || null };
}

function writable(p: string): boolean {
  try {
    accessSync(p, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** `net session` succeeds only in an elevated (administrator) context on Windows. Read-only check. */
export async function isElevated(run: CaptureRunner = runCapture): Promise<boolean | null> {
  if (process.platform !== "win32")
    return typeof process.getuid === "function" ? process.getuid() === 0 : null;
  const r = await run({ file: "net", args: ["session"], display: "net session" }, { timeoutMs: 10_000 });
  if (r.error) return null;
  return r.code === 0;
}

/** Read-only view of the WinHTTP proxy setting. */
export async function readWinHttpProxy(run: CaptureRunner = runCapture): Promise<string | null> {
  if (process.platform !== "win32") return null;
  const r = await run(
    { file: "netsh", args: ["winhttp", "show", "proxy"], display: "netsh winhttp show proxy" },
    { timeoutMs: 10_000 },
  );
  if (r.code !== 0) return null;
  return r.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^Current WinHTTP proxy settings/i.test(l))
    .join(" ")
    .replace(/\/\/[^/@\s]+@/g, "//[REDACTED]@");
}

export async function collectEnvironment(
  paths: AppPaths,
  run: CaptureRunner = runCapture,
): Promise<EnvironmentReport> {
  const [git, powershell, pwsh, elevated, winhttpProxy] = await Promise.all([
    toolVersion(run, "git", ["--version"]),
    process.platform === "win32"
      ? toolVersion(run, "powershell.exe", [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$PSVersionTable.PSVersion.ToString()",
        ])
      : Promise.resolve({ found: false, version: null }),
    toolVersion(run, "pwsh", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$PSVersionTable.PSVersion.ToString()",
    ]),
    isElevated(run),
    readWinHttpProxy(run),
  ]);
  const pathEntries: EnvironmentReport["paths"] = {};
  for (const [k, p] of Object.entries({
    configDir: paths.configDir,
    dataDir: paths.dataDir,
    logsDir: paths.logsDir,
  })) {
    pathEntries[k] = { path: p, exists: existsSync(p), writable: existsSync(p) && writable(p) };
  }
  return {
    app: { version: VERSION, runtime: `bun ${typeof Bun !== "undefined" ? Bun.version : "n/a"}` },
    os: { platform: platform(), release: release(), arch: arch() },
    elevated,
    tools: { git, "windows-powershell": powershell, pwsh },
    paths: pathEntries,
    winhttpProxy,
  };
}
