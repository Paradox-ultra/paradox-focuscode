import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CONFIG_VERSION } from "../shared/constants.ts";
import { atomicWriteJson, ensureDir, readJsonFile, timestampId } from "./fs.ts";
import type { AppPaths } from "./paths.ts";

const modelRef = z.string().regex(/^[^/\s]+\/\S+$/, 'Expected "provider/model"');

export const CustomProviderSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,40}$/, "id must be lowercase letters, digits, - or _"),
    displayName: z.string().min(1).max(80),
    baseUrl: z
      .string()
      .url()
      .refine(
        (u) =>
          u.startsWith("https://") || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(`${u}/`),
        {
          message: "baseUrl must use https (http is allowed only for localhost)",
        },
      ),
    apiKeyEnv: z
      .string()
      .regex(/^[A-Z_][A-Z0-9_]*$/)
      .optional(),
  })
  .strict();

export const ConfigSchema = z
  .object({
    version: z.literal(CONFIG_VERSION),
    opencode: z
      .object({
        executablePath: z.string().min(1).nullable().default(null),
        launchArgs: z.array(z.string()).default([]),
        workingDirectory: z.string().min(1).nullable().default(null),
      })
      .strict()
      .prefault({}),
    supervisor: z
      .object({
        enabled: z.boolean().default(true),
        maxRestarts: z.number().int().min(0).max(20).default(3),
        initialBackoffMs: z.number().int().min(100).max(600_000).default(1500),
        maxBackoffMs: z.number().int().min(100).max(3_600_000).default(30_000),
        stableWindowMs: z.number().int().min(1000).max(86_400_000).default(60_000),
        resumeOnRestart: z.boolean().default(true),
      })
      .strict()
      .refine((s) => s.maxBackoffMs >= s.initialBackoffMs, {
        message: "maxBackoffMs must be >= initialBackoffMs",
      })
      .prefault({}),
    providers: z
      .object({
        active: z
          .object({ provider: z.string().min(1), model: z.string().min(1) })
          .strict()
          .nullable()
          .default(null),
        allowCrossProviderFallback: z.boolean().default(false),
        fallbackOrder: z.array(modelRef).max(20).default([]),
        custom: z.array(CustomProviderSchema).max(20).default([]),
      })
      .strict()
      .prefault({}),
    privacy: z
      .object({
        telemetryEnabled: z.literal(false).default(false),
        checkpointRetentionDays: z.number().int().min(0).max(3650).default(14),
        logRetentionDays: z.number().int().min(1).max(3650).default(14),
        storePromptContent: z.boolean().default(false),
      })
      .strict()
      .prefault({}),
    ui: z
      .object({
        theme: z.enum(["matte-dark", "plain"]).default("matte-dark"),
        showUsageWhenAvailable: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
    activeProfile: z.string().nullable().default(null),
  })
  .strict();

export type AppConfig = z.infer<typeof ConfigSchema>;

export class ConfigError extends Error {
  constructor(
    message: string,
    public readonly issues: string[] = [],
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

export function defaultConfig(): AppConfig {
  return ConfigSchema.parse({ version: CONFIG_VERSION });
}

/** Migrate older/unversioned config objects to the current schema version. */
export function migrateConfig(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("Configuration must be a JSON object");
  }
  const obj = { ...(raw as Record<string, unknown>) };
  const version = obj.version;
  if (version === undefined || version === 0) {
    // v0 (pre-release) used a flat `executablePath` key.
    if (typeof obj.executablePath === "string") {
      obj.opencode = { ...((obj.opencode as object) ?? {}), executablePath: obj.executablePath };
      delete obj.executablePath;
    }
    obj.version = 1;
  } else if (typeof version !== "number") {
    throw new ConfigError("Configuration 'version' must be a number");
  } else if (version > CONFIG_VERSION) {
    throw new ConfigError(
      `Configuration version ${version} is newer than this build supports (${CONFIG_VERSION}). Update Paradox FocusCode.`,
    );
  }
  return obj;
}

export function parseConfig(raw: unknown): AppConfig {
  const migrated = migrateConfig(raw);
  const result = ConfigSchema.safeParse(migrated);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new ConfigError(`Invalid configuration:\n  ${issues.join("\n  ")}`, issues);
  }
  return result.data;
}

export function loadConfig(paths: AppPaths): AppConfig {
  const raw = readJsonFile(paths.configFile);
  if (raw === null) return defaultConfig();
  return parseConfig(raw);
}

/** Validate, back up the existing file, then atomically write the new config. Returns backup path if any. */
export function saveConfig(paths: AppPaths, config: AppConfig): string | null {
  const validated = parseConfig(config);
  let backup: string | null = null;
  if (existsSync(paths.configFile)) {
    const dir = join(paths.backupsDir, "config");
    ensureDir(dir);
    backup = join(dir, `config-${timestampId()}.json`);
    copyFileSync(paths.configFile, backup);
  }
  atomicWriteJson(paths.configFile, validated);
  return backup;
}

/** Read a value by dot path. */
export function getPath(obj: unknown, dotPath: string): unknown {
  let cur: unknown = obj;
  for (const part of dotPath.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Return a deep-cloned config with a value set by dot path (validated by caller via parseConfig). */
export function setPath(config: AppConfig, dotPath: string, value: unknown): unknown {
  const clone = structuredClone(config) as unknown as Record<string, unknown>;
  const parts = dotPath.split(".");
  if (parts.some((p) => p === "" || p === "__proto__" || p === "constructor" || p === "prototype")) {
    throw new ConfigError(`Invalid key: ${dotPath}`);
  }
  let cur: Record<string, unknown> = clone;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i]!;
    const next = cur[p];
    if (next === null || typeof next !== "object") throw new ConfigError(`Unknown key: ${dotPath}`);
    cur = next as Record<string, unknown>;
  }
  const last = parts[parts.length - 1]!;
  if (!(last in cur)) throw new ConfigError(`Unknown key: ${dotPath}`);
  cur[last] = value;
  return clone;
}

/** Parse a CLI-provided value: JSON when possible, otherwise a raw string. */
export function parseCliValue(input: string): unknown {
  try {
    return JSON.parse(input);
  } catch {
    return input;
  }
}

/** Line diff of two JSON-serialisable values (flattened dot paths). */
export function diffObjects(before: unknown, after: unknown): string[] {
  const a = flatten(before);
  const b = flatten(after);
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const lines: string[] = [];
  for (const k of keys) {
    if (a[k] === b[k]) continue;
    if (k in a) lines.push(`- ${k}: ${a[k]}`);
    if (k in b) lines.push(`+ ${k}: ${b[k]}`);
  }
  return lines;
}

function flatten(value: unknown, prefix = "", out: Record<string, string> = {}): Record<string, string> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0 && prefix) out[prefix] = "{}";
    for (const [k, v] of entries) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else {
    out[prefix] = JSON.stringify(value);
  }
  return out;
}
