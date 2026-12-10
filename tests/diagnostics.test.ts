import { describe, expect, test } from "bun:test";
import { assess, type ConnectivityDeps, checkHost, readProxyEnv } from "../src/diagnostics/connectivity.ts";
import { checkForUpdate, compareSemver, parseChecksums } from "../src/diagnostics/update-check.ts";
import { inspectOpenCodeConfig } from "../src/opencode/config-reader.ts";
import { jsonResponse } from "./helpers.ts";

const deps = (over: Partial<ConnectivityDeps>): ConnectivityDeps => ({
  resolve: async () => ["1.2.3.4"],
  fetch: async () => new Response(null, { status: 404 }),
  now: () => 0,
  timeoutMs: 100,
  ...over,
});

describe("connectivity", () => {
  test("any HTTP response means reachable", async () => {
    expect((await checkHost("api.example.test", deps({}))).verdict).toBe("reachable");
  });

  test("DNS failure", async () => {
    const h = await checkHost(
      "x.test",
      deps({ resolve: async () => Promise.reject(new Error("ENOTFOUND")) }),
    );
    expect(h.verdict).toBe("dns_failure");
  });

  test("timeout and connection failure", async () => {
    const timeout = await checkHost(
      "x.test",
      deps({ fetch: async () => Promise.reject(new DOMException("t", "TimeoutError")) }),
    );
    expect(timeout.verdict).toBe("timeout");
    const refused = await checkHost(
      "x.test",
      deps({
        fetch: async () => Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" })),
      }),
    );
    expect(refused.verdict).toBe("connection_failure");
  });

  test("diagnostics requests carry no credentials or bodies", async () => {
    const seen: RequestInit[] = [];
    await checkHost(
      "api.example.test",
      deps({
        fetch: async (_u, i) => {
          seen.push(i ?? {});
          return new Response(null);
        },
      }),
    );
    expect(seen[0]?.method).toBe("HEAD");
    expect(seen[0]?.headers).toBeUndefined();
    expect(seen[0]?.body).toBeUndefined();
  });

  test("assessment distinguishes local vs provider-side", () => {
    const h = (v: "reachable" | "dns_failure") => ({ verdict: v }) as never;
    expect(assess([h("reachable"), h("reachable")])).toBe("ok");
    expect(assess([h("dns_failure"), h("dns_failure")])).toBe("local_network");
    expect(assess([h("reachable"), h("dns_failure")])).toBe("provider_side");
  });

  test("proxy credentials are stripped", () => {
    expect(readProxyEnv({ HTTPS_PROXY: "http://u:p@proxy:8080" }).HTTPS_PROXY).toBe(
      "http://[REDACTED]@proxy:8080",
    );
  });
});

describe("update check", () => {
  test("semver comparison", () => {
    expect(compareSemver("0.2.0", "0.1.9")).toBe(1);
    expect(compareSemver("v1.0.0", "1.0.0")).toBe(0);
    expect(compareSemver("1.0.0-beta", "1.0.0")).toBe(-1);
  });

  test("parses SHA256SUMS", () => {
    const h = "a".repeat(64);
    expect(parseChecksums(`${h}  paradox-focuscode.exe\n${h} *other.zip`)).toEqual({
      "paradox-focuscode.exe": h,
      "other.zip": h,
    });
  });

  test("reads latest release metadata without downloading binaries", async () => {
    const urls: string[] = [];
    const h = "b".repeat(64);
    const r = await checkForUpdate(
      async (url) => {
        urls.push(url);
        if (url.endsWith("SHA256SUMS.txt")) return new Response(`${h}  paradox-focuscode.exe`);
        return jsonResponse({
          tag_name: "v9.9.9",
          html_url: "https://github.com/o/r/releases/tag/v9.9.9",
          assets: [
            {
              name: "paradox-focuscode.exe",
              browser_download_url: "https://github.com/o/r/releases/download/v9.9.9/paradox-focuscode.exe",
              size: 1,
            },
            {
              name: "SHA256SUMS.txt",
              browser_download_url: "https://github.com/o/r/releases/download/v9.9.9/SHA256SUMS.txt",
              size: 1,
            },
          ],
        });
      },
      "o/r",
      "0.1.0",
    );
    expect(r.updateAvailable).toBe(true);
    expect(r.latest?.checksums["paradox-focuscode.exe"]).toBe(h);
    expect(urls.some((u) => u.endsWith(".exe"))).toBe(false);
  });
});

describe("OpenCode config inspection", () => {
  const file = (parsed: Record<string, unknown>, hasComments = false) => ({
    path: "x",
    scope: "global" as const,
    exists: true,
    hasComments,
    parsed,
    error: null,
  });

  test("flags literal API keys without changing them, and offers a $schema patch", () => {
    const issues = inspectOpenCodeConfig(
      file({ model: "anthropic/claude", provider: { openai: { options: { apiKey: "sk-literal" } } } }),
    );
    expect(issues.some((i) => /literal key/.test(i.message) && !i.patch)).toBe(true);
    expect(issues.some((i) => i.patch)).toBe(true);
  });

  test("{env:VAR} keys are fine; bad model format warns", () => {
    const issues = inspectOpenCodeConfig(
      file({
        $schema: "s",
        model: "bad",
        provider: { openai: { options: { apiKey: "{env:OPENAI_API_KEY}" } } },
      }),
    );
    expect(issues.map((i) => i.severity)).toEqual(["warning"]);
  });

  test("parse errors produce no automatic patch", () => {
    const issues = inspectOpenCodeConfig({
      path: "x",
      scope: "global",
      exists: true,
      hasComments: false,
      parsed: null,
      error: "Unexpected token",
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.patch).toBeUndefined();
  });
});
