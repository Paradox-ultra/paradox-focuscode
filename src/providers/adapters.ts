import type { AppConfig } from "../core/config.ts";
import { classifyProviderError, ProviderHttpError, statusFromError } from "./errors.ts";
import type { ModelInfo, ProviderAdapter, ProviderError, ProviderHealth, UsageSnapshot } from "./types.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface AdapterDeps {
  fetch: FetchLike;
  /** Resolve a credential by env-var name (env first, then the OS credential store). */
  getSecret: (envVar: string) => string | undefined;
  now: () => number;
  timeoutMs: number;
}

export const defaultAdapterDeps = (getSecret: (envVar: string) => string | undefined): AdapterDeps => ({
  fetch: (input, init) => fetch(input, init),
  getSecret,
  now: Date.now,
  timeoutMs: 15_000,
});

interface ProviderSpec {
  id: string;
  displayName: string;
  baseUrl: string;
  credentialEnvVars: string[];
  /** The models endpoint works without a key (OpenRouter). */
  publicModels: boolean;
  modelsPath: string;
  authHeaders: (key: string) => Record<string, string>;
  parseModels: (json: unknown, providerId: string, source: string) => ModelInfo[];
  usage?: (ctx: SpecContext) => Promise<UsageSnapshot | null>;
}

interface SpecContext {
  key: string | undefined;
  getJson: (path: string, headers?: Record<string, string>) => Promise<unknown>;
  nowIso: () => string;
}

const asArray = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as Record<string, unknown>[]) : [];
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

function openAiStyleModels(json: unknown, providerId: string, source: string): ModelInfo[] {
  return asArray((json as { data?: unknown })?.data)
    .map((m) => str(m.id))
    .filter((id): id is string => id !== null)
    .map((id) => ({
      providerId,
      modelId: id,
      displayName: id,
      contextWindow: null,
      capabilities: [],
      source,
    }));
}

export const BUILTIN_SPECS: ProviderSpec[] = [
  {
    id: "openrouter",
    displayName: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    credentialEnvVars: ["OPENROUTER_API_KEY"],
    publicModels: true,
    modelsPath: "/models",
    authHeaders: (key) => ({ Authorization: `Bearer ${key}` }),
    parseModels: (json, providerId, source) =>
      asArray((json as { data?: unknown })?.data).flatMap((m) => {
        const id = str(m.id);
        if (!id) return [];
        const caps: string[] = [];
        const params = Array.isArray(m.supported_parameters) ? (m.supported_parameters as unknown[]) : [];
        if (params.includes("tools")) caps.push("tools");
        if (params.includes("reasoning")) caps.push("reasoning");
        const arch = m.architecture as { input_modalities?: unknown } | undefined;
        if (Array.isArray(arch?.input_modalities) && arch.input_modalities.includes("image"))
          caps.push("vision");
        return [
          {
            providerId,
            modelId: id,
            displayName: str(m.name) ?? id,
            contextWindow: num(m.context_length),
            capabilities: caps,
            source,
          },
        ];
      }),
    usage: async (ctx) => {
      if (!ctx.key) return null;
      const json = (await ctx.getJson("/key")) as { data?: Record<string, unknown> };
      const d = json?.data ?? {};
      return {
        providerId: "openrouter",
        source: "openrouter:/api/v1/key",
        fetchedAt: ctx.nowIso(),
        unit: "credits (USD)",
        used: num(d.usage),
        limit: num(d.limit),
        remaining: num(d.limit_remaining),
        resetAt: null,
        note: d.is_free_tier === true ? "Free tier key" : null,
      };
    },
  },
  {
    id: "openai",
    displayName: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    credentialEnvVars: ["OPENAI_API_KEY"],
    publicModels: false,
    modelsPath: "/models",
    authHeaders: (key) => ({ Authorization: `Bearer ${key}` }),
    parseModels: openAiStyleModels,
  },
  {
    id: "anthropic",
    displayName: "Anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    credentialEnvVars: ["ANTHROPIC_API_KEY"],
    publicModels: false,
    modelsPath: "/models?limit=1000",
    authHeaders: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    parseModels: (json, providerId, source) =>
      asArray((json as { data?: unknown })?.data).flatMap((m) => {
        const id = str(m.id);
        return id
          ? [
              {
                providerId,
                modelId: id,
                displayName: str(m.display_name) ?? id,
                contextWindow: null,
                capabilities: [],
                source,
              },
            ]
          : [];
      }),
  },
  {
    id: "google",
    displayName: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    credentialEnvVars: ["GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "GOOGLE_API_KEY"],
    publicModels: false,
    modelsPath: "/models?pageSize=1000",
    // Header auth keeps the key out of URLs (and therefore out of logs).
    authHeaders: (key) => ({ "x-goog-api-key": key }),
    parseModels: (json, providerId, source) =>
      asArray((json as { models?: unknown })?.models).flatMap((m) => {
        const name = str(m.name);
        if (!name) return [];
        const id = name.replace(/^models\//, "");
        const methods = Array.isArray(m.supportedGenerationMethods)
          ? (m.supportedGenerationMethods as string[])
          : [];
        return [
          {
            providerId,
            modelId: id,
            displayName: str(m.displayName) ?? id,
            contextWindow: num(m.inputTokenLimit),
            capabilities: methods.includes("generateContent") ? ["generate"] : [],
            source,
          },
        ];
      }),
  },
];

class HttpProviderAdapter implements ProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly hostnames: string[];
  readonly credentialEnvVars: string[];

  constructor(
    private readonly spec: ProviderSpec,
    private readonly deps: AdapterDeps,
  ) {
    this.id = spec.id;
    this.displayName = spec.displayName;
    this.hostnames = [new URL(spec.baseUrl).hostname];
    this.credentialEnvVars = spec.credentialEnvVars;
    if (spec.usage) this.getUsage = () => this.fetchUsage();
  }

  getUsage?: () => Promise<UsageSnapshot | null>;

  private key(): string | undefined {
    for (const v of this.spec.credentialEnvVars) {
      const k = this.deps.getSecret(v);
      if (k) return k;
    }
    return undefined;
  }

  hasCredential(): boolean {
    return this.key() !== undefined;
  }

  private async getJson(path: string, requireKey: boolean): Promise<unknown> {
    const key = this.key();
    const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "paradox-focuscode" };
    if (key) Object.assign(headers, this.spec.authHeaders(key));
    else if (requireKey) throw new MissingCredentialError(this.spec.credentialEnvVars);
    const url = `${this.spec.baseUrl}${path}`;
    const res = await this.deps.fetch(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(this.deps.timeoutMs),
      redirect: "error",
    });
    const text = await res.text();
    if (!res.ok) throw new ProviderHttpError(res.status, res.headers, text, url);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Invalid JSON from ${this.spec.displayName}`);
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    const json = await this.getJson(this.spec.modelsPath, !this.spec.publicModels);
    const source = `${this.id}:${new URL(this.spec.baseUrl).pathname}${this.spec.modelsPath.split("?")[0]}`;
    return this.spec.parseModels(json, this.id, source).sort((a, b) => a.modelId.localeCompare(b.modelId));
  }

  async checkConnectivity(): Promise<ProviderHealth> {
    const started = this.deps.now();
    const hasCredential = this.hasCredential();
    const base = { providerId: this.id, checkedAt: new Date(started).toISOString(), hasCredential };
    if (!hasCredential && !this.spec.publicModels) {
      return {
        ...base,
        status: "authentication_required",
        latencyMs: null,
        retryAfterMs: null,
        detail: `No API key. Set ${this.spec.credentialEnvVars[0]} or run 'paradox-focuscode secrets set ${this.id}'.`,
      };
    }
    try {
      const models = await this.listModels();
      return {
        ...base,
        status: "available",
        latencyMs: this.deps.now() - started,
        retryAfterMs: null,
        detail: hasCredential
          ? `${models.length} models listed`
          : `${models.length} public models listed; no API key configured`,
      };
    } catch (err) {
      const e = this.classifyError(err);
      return {
        ...base,
        status: statusFromError(e),
        latencyMs: this.deps.now() - started,
        retryAfterMs: e.retryAfterMs,
        detail: e.message,
      };
    }
  }

  private async fetchUsage(): Promise<UsageSnapshot | null> {
    if (!this.spec.usage) return null;
    return this.spec.usage({
      key: this.key(),
      getJson: (path) => this.getJson(path, true),
      nowIso: () => new Date(this.deps.now()).toISOString(),
    });
  }

  classifyError(error: unknown): ProviderError {
    if (error instanceof MissingCredentialError) {
      return {
        kind: "authentication",
        retryable: false,
        status: null,
        retryAfterMs: null,
        message: error.message,
      };
    }
    return classifyProviderError(error, this.deps.now());
  }
}

export class MissingCredentialError extends Error {
  constructor(envVars: string[]) {
    super(`No API key configured (set ${envVars.join(" or ")})`);
    this.name = "MissingCredentialError";
  }
}

export function createAdapters(config: AppConfig, deps: AdapterDeps): ProviderAdapter[] {
  const adapters: ProviderAdapter[] = BUILTIN_SPECS.map((s) => new HttpProviderAdapter(s, deps));
  for (const c of config.providers.custom) {
    const baseUrl = c.baseUrl.replace(/\/+$/, "");
    const envVar = c.apiKeyEnv;
    adapters.push(
      new HttpProviderAdapter(
        {
          id: c.id,
          displayName: `${c.displayName} (custom)`,
          baseUrl,
          credentialEnvVars: envVar ? [envVar] : [],
          publicModels: !envVar,
          modelsPath: "/models",
          authHeaders: (key) => ({ Authorization: `Bearer ${key}` }),
          parseModels: openAiStyleModels,
        },
        deps,
      ),
    );
  }
  return adapters;
}
