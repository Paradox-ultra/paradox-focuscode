import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { FileLogger, readRecentLogEntries } from "../src/core/logger.ts";
import { tempHome } from "./helpers.ts";

/** Static safety checks over the shipped source tree. */

const SRC = join(import.meta.dir, "..", "src");

function sourceFiles(dir = SRC): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? sourceFiles(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const code = sourceFiles().map((f) => ({ f, text: readFileSync(f, "utf8") }));

function noMatch(re: RegExp) {
  const hits = code.filter(({ text }) => re.test(text)).map(({ f }) => f);
  expect(hits).toEqual([]);
}

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

describe("safety invariants", () => {
  test("no code path rotates IPs or touches VPN/Tor/WARP/DNS/firewall settings", () => {
    noMatch(
      /warp-cli|\btor\.exe|torrc|socks5h?:\/\/|ipconfig\s*\/(release|renew)|netsh\s+(interface|int|advfirewall|wlan)|Set-DnsClient|New-NetFirewallRule|route\s+(add|delete)/i,
    );
  });

  test("no process is terminated by name; only owned PIDs", () => {
    noMatch(/taskkill[^\n]*\/IM|Stop-Process\s+-Name|pkill|killall/i);
    const killers = code.filter(({ text }) => /taskkill/.test(text)).map(({ f }) => f.replace(SRC, ""));
    expect(killers).toEqual([
      join("/core", "exec.ts").replace(/\//g, process.platform === "win32" ? "\\" : "/"),
    ]);
  });

  test("OpenCode auth store is never written or deleted", () => {
    noMatch(/(writeFile|rmSync|unlink|rm\()[^\n]*auth\.json/i);
    noMatch(/opencode[\\/]+auth\.json/i);
  });

  test("no telemetry or remote upload endpoints", () => {
    noMatch(/sentry|segment\.io|mixpanel|amplitude|posthog|google-analytics|datadoghq/i);
  });

  test("no download-and-execute or remote script execution", () => {
    noMatch(
      /iex\s*\(|Invoke-Expression|DownloadString|Invoke-WebRequest[^\n]*\|\s*iex|curl[^\n]*\|\s*(sh|bash)/i,
    );
  });

  test("no persistence mechanisms", () => {
    noMatch(/schtasks|CurrentVersion\\\\Run|New-Service|sc\.exe\s+create|Register-ScheduledTask/i);
  });

  test("never advertises unlimited usage", () => {
    const offenders = code.filter(
      ({ f, text }) =>
        !f.endsWith("profiles.ts") &&
        /unlimited/i.test(text.replace(/never (advertises|promises) unlimited/gi, "")),
    );
    expect(offenders.map((o) => o.f)).toEqual([]);
  });

  test("logs are redacted before reaching disk", () => {
    t = tempHome();
    const logger = new FileLogger(t.paths.logsDir);
    logger.info("x", "calling with Authorization: Bearer abcdefghijklmnop", {
      apiKey: "sk-proj-zzzzzzzzzzzzzzzzzzzzzzzz",
      url: "https://a.test/?key=SECRET",
    });
    const raw = readdirSync(t.paths.logsDir)
      .map((f) => readFileSync(join(t.paths.logsDir, f), "utf8"))
      .join("");
    expect(raw).not.toContain("abcdefghijklmnop");
    expect(raw).not.toContain("sk-proj-zzzz");
    expect(raw).not.toContain("SECRET");
    expect(readRecentLogEntries(t.paths.logsDir, 10)).toHaveLength(1);
  });
});
