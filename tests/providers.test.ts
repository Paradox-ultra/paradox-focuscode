import { describe, expect, test } from "bun:test";
import { defaultConfig, parseConfig } from "../src/core/config.ts";
import { type AdapterDeps, createAdapters } from "../src/providers/adapters.ts";
import { classifyProviderError, ProviderHttpError, statusFromError } from "../src/providers/errors.ts";
import { planFallback } from "../src/providers/fallback.ts";
import { loadSecretStore } from "../src/providers/secrets.ts";
import type { ProviderHealth } from "../src/providers/types.ts";
import { jsonResponse } from "./helpers.ts";

type Call = { url: string; headers: Record<string, string> };

function deps(
  responder: (url: string) => Response | Promise<Response>,
  secrets: Record<string, string> = {},
) {
  const calls: Call[] = [];
  const d: AdapterDeps = {
    fetch: async (url, init) => {
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      return responder(url);
    },
    getSecret: (v) => secrets[v],
    now: () => 1_700_000_000_000,
    timeoutMs: 1000,
  };
  return { d, calls };
}

const http = (status: number, body = "", headers: Record<string, string> = {}) =>
  new ProviderHttpError(status, new Headers(headers), body, "https://api.example.test/v1/models");

describe("error classification", () => {
  test("HTTP status codes", () => {
    expect(classifyProviderError(http(401)).kind).toBe("authentication");
    expect(classifyProviderError(http(403)).kind).toBe("permission");
    expect(classifyProviderError(http(403, "flagged by content policy")).kind).toBe("policy");
    expect(classifyProviderError(http(402)).kind).toBe("billing");
    expect(classifyProviderError(http(404)).retryable).toBe(false);
    expect(classifyProviderError(http(500)).retryable).toBe(true);
    expect(classifyProviderError(http(529)).kind).toBe("server");
  });

  test("429 with Retry-After is retryable and honours the header", () => {
    const e = classifyProviderError(http(429, "", { "retry-after": "42" }));
    expect(e).toMatchObject({ kind: "rate_limited", retryable: true, retryAfterMs: 42_000 });
    expect(statusFromError(e)).toBe("rate_limited");
  });

  test("429 for exhausted credit is not retried", () => {
    const e = classifyProviderError(http(429, '{"error":"insufficient_quota"}'));
    expect(e.kind).toBe("billing");
    expect(e.retryable).toBe(false);
  });

  test("auth errors are never retryable", () => {
    for (const s of [401, 402, 403])
      expect(classifyProviderError(http(s, "", { "retry-after": "1" })).retryable).toBe(false);
  });

  test("network, DNS and timeout errors", () => {
    expect(
      classifyProviderError(Object.assign(new Error("getaddrinfo ENOTFOUND x"), { code: "ENOTFOUND" })).kind,
    ).toBe("dns");
    expect(classifyProviderError(Object.assign(new Error("refused"), { code: "ECONNREFUSED" })).kind).toBe(
      "network",
    );
    expect(classifyProviderError(new DOMException("t", "TimeoutError")).kind).toBe("timeout");
  });

  test("error messages are redacted", () => {
    const e = classifyProviderError(new Error("failed with key sk-proj-aaaaaaaaaaaaaaaaaaaaaaaa"));
    expect(e.message).not.toContain("sk-proj");
  });
});

describe("adapters", () => {
  const cfg = defaultConfig();

  test("OpenRouter lists public models and parses metadata", async () => {
    const { d } = deps(() =>
      jsonResponse({
        data: [
          {
            id: "anthropic/claude-x",
            name: "Claude X",
            context_length: 200000,
            supported_parameters: ["tools"],
            architecture: { input_modalities: ["text", "image"] },
          },
        ],
      }),
    );
    const or = createAdapters(cfg, d).find((a) => a.id === "openrouter")!;
    const models = await or.listModels();
    expect(models[0]).toMatchObject({
      modelId: "anthropic/claude-x",
      contextWindow: 200000,
      capabilities: ["tools", "vision"],
    });
    const h = await or.checkConnectivity();
    expect(h.status).toBe("available");
    expect(h.hasCredential).toBe(false);
  });

  test("OpenRouter usage comes from the provider and never infers a reset time", async () => {
    const { d } = deps((url) =>
      url.endsWith("/key")
        ? jsonResponse({ data: { usage: 1.5, limit: 10, limit_remaining: 8.5 } })
        : jsonResponse({ data: [] }),
    );
    const or = createAdapters(cfg, { ...d, getSecret: () => "sk-or-test" }).find(
      (a) => a.id === "openrouter",
    )!;
    const u = await or.getUsage!();
    expect(u).toMatchObject({
      used: 1.5,
      limit: 10,
      remaining: 8.5,
      resetAt: null,
      source: "openrouter:/api/v1/key",
    });
  });

  test("providers without usage APIs do not expose getUsage", () => {
    const { d } = deps(() => jsonResponse({}));
    const openai = createAdapters(cfg, d).find((a) => a.id === "openai")!;
    expect(openai.getUsage).toBeUndefined();
  });

  test("missing key → authentication_required without any network call", async () => {
    const { d, calls } = deps(() => jsonResponse({}));
    const h = await createAdapters(cfg, d)
      .find((a) => a.id === "anthropic")!
      .checkConnectivity();
    expect(h.status).toBe("authentication_required");
    expect(calls).toHaveLength(0);
  });

  test("Anthropic uses x-api-key and version headers", async () => {
    const { d, calls } = deps(() => jsonResponse({ data: [{ id: "claude-a", display_name: "Claude A" }] }), {
      ANTHROPIC_API_KEY: "k1",
    });
    const models = await createAdapters(cfg, d)
      .find((a) => a.id === "anthropic")!
      .listModels();
    expect(models[0]?.displayName).toBe("Claude A");
    expect(calls[0]?.headers["x-api-key"]).toBe("k1");
    expect(calls[0]?.headers["anthropic-version"]).toBeDefined();
  });

  test("Google key is sent as a header, never in the URL", async () => {
    const { d, calls } = deps(
      () => jsonResponse({ models: [{ name: "models/gemini-x", inputTokenLimit: 1000000 }] }),
      { GEMINI_API_KEY: "gkey" },
    );
    const models = await createAdapters(cfg, d)
      .find((a) => a.id === "google")!
      .listModels();
    expect(models[0]?.modelId).toBe("gemini-x");
    expect(calls[0]?.url).not.toContain("gkey");
    expect(calls[0]?.headers["x-goog-api-key"]).toBe("gkey");
  });

  test("rate limits are classified with Retry-After", async () => {
    const { d } = deps(() => new Response("slow down", { status: 429, headers: { "retry-after": "7" } }), {
      OPENAI_API_KEY: "k",
    });
    const h = await createAdapters(cfg, d)
      .find((a) => a.id === "openai")!
      .checkConnectivity();
    expect(h.status).toBe("rate_limited");
    expect(h.retryAfterMs).toBe(7000);
  });

  test("expired auth is reported as authentication_required", async () => {
    const { d } = deps(() => new Response("nope", { status: 401 }), { OPENAI_API_KEY: "k" });
    expect(
      (
        await createAdapters(cfg, d)
          .find((a) => a.id === "openai")!
          .checkConnectivity()
      ).status,
    ).toBe("authentication_required");
  });

  test("network failure is reported as network_error", async () => {
    const { d } = deps(
      () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      },
      { OPENAI_API_KEY: "k" },
    );
    expect(
      (
        await createAdapters(cfg, d)
          .find((a) => a.id === "openai")!
          .checkConnectivity()
      ).status,
    ).toBe("network_error");
  });

  test("custom OpenAI-compatible providers", async () => {
    const c = parseConfig({
      version: 1,
      providers: {
        custom: [
          { id: "local", displayName: "Local", baseUrl: "http://localhost:1234/v1", apiKeyEnv: "LOCAL_KEY" },
        ],
      },
    });
    const { d, calls } = deps(() => jsonResponse({ data: [{ id: "m1" }] }), { LOCAL_KEY: "lk" });
    const a = createAdapters(c, d).find((x) => x.id === "local")!;
    expect((await a.listModels())[0]?.modelId).toBe("m1");
    expect(calls[0]?.url).toBe("http://localhost:1234/v1/models");
    expect(calls[0]?.headers.Authorization).toBe("Bearer lk");
  });
});

describe("secret store", () => {
  test("environment wins over Credential Manager; values never leak via sourceOf", async () => {
    const backend = {
      available: true,
      read: async (targets: string[]) =>
        Object.fromEntries(
          targets.filter((t) => t.endsWith("ANTHROPIC_API_KEY")).map((t) => [t, "from-cred"]),
        ),
      write: async () => {},
      remove: async () => true,
    };
    const store = await loadSecretStore(
      ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"],
      { OPENAI_API_KEY: "from-env" },
      backend,
    );
    expect(store.get("OPENAI_API_KEY")).toBe("from-env");
    expect(store.sourceOf("OPENAI_API_KEY")).toBe("env");
    expect(store.get("ANTHROPIC_API_KEY")).toBe("from-cred");
    expect(store.sourceOf("ANTHROPIC_API_KEY")).toBe("credential-manager");
    expect(store.get("GEMINI_API_KEY")).toBeUndefined();
  });
});

describe("fallback", () => {
  const health = (entries: Array<[string, ProviderHealth["status"]]>) =>
    new Map(entries.map(([id, status]) => [id, { providerId: id, status } as ProviderHealth]));
  const current = { provider: "anthropic", model: "claude-a" };

  test("disabled when no fallback models configured", () => {
    expect(planFallback(defaultConfig(), current, new Map()).action).toBe("none");
  });

  test("no cross-provider fallback without explicit opt-in", () => {
    const c = parseConfig({ version: 1, providers: { fallbackOrder: ["openai/gpt-x"] } });
    const plan = planFallback(c, current, new Map());
    expect(plan.action).toBe("none");
    if (plan.action === "none") expect(plan.reason).toMatch(/disabled/);
  });

  test("same-provider fallback allowed without cross-provider opt-in", () => {
    const c = parseConfig({
      version: 1,
      providers: { fallbackOrder: ["openai/gpt-x", "anthropic/claude-b"] },
    });
    const plan = planFallback(c, current, new Map());
    expect(plan).toMatchObject({
      action: "switch",
      target: { provider: "anthropic", model: "claude-b" },
      crossProvider: false,
    });
  });

  test("cross-provider fallback with opt-in carries a privacy warning and skips unusable providers", () => {
    const c = parseConfig({
      version: 1,
      providers: { allowCrossProviderFallback: true, fallbackOrder: ["openai/gpt-x", "google/gemini-y"] },
    });
    const plan = planFallback(c, current, health([["openai", "rate_limited"]]));
    expect(plan.action).toBe("switch");
    if (plan.action === "switch") {
      expect(plan.target.provider).toBe("google");
      expect(plan.crossProvider).toBe(true);
      expect(plan.warnings[0]).toMatch(/different provider/);
    }
  });
});
