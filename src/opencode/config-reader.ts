import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripBom, stripJsonComments } from "../core/fs.ts";
import { redactValue } from "../core/redact.ts";

/**
 * Read-only access to OpenCode's documented configuration files (opencode.json / opencode.jsonc).
 * Paradox FocusCode never reads OpenCode's auth store.
 */

export const OPENCODE_SCHEMA_URL = "https://opencode.ai/config.json";

export interface OpenCodeConfigFile {
  path: string;
  scope: "env" | "global" | "project";
  exists: boolean;
  hasComments: boolean;
  parsed: Record<string, unknown> | null;
  error: string | null;
}

export function openCodeConfigCandidates(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Array<{ path: string; scope: OpenCodeConfigFile["scope"] }> {
  const home = env.USERPROFILE ?? env.HOME ?? homedir();
  const xdg = env.XDG_CONFIG_HOME ?? join(home, ".config");
  const out: Array<{ path: string; scope: OpenCodeConfigFile["scope"] }> = [];
  if (env.OPENCODE_CONFIG) out.push({ path: env.OPENCODE_CONFIG, scope: "env" });
  out.push({ path: join(xdg, "opencode", "opencode.json"), scope: "global" });
  out.push({ path: join(xdg, "opencode", "opencode.jsonc"), scope: "global" });
  out.push({ path: join(cwd, "opencode.json"), scope: "project" });
  out.push({ path: join(cwd, "opencode.jsonc"), scope: "project" });
  return out;
}

export function readOpenCodeConfig(path: string, scope: OpenCodeConfigFile["scope"]): OpenCodeConfigFile {
  if (!existsSync(path)) return { path, scope, exists: false, hasComments: false, parsed: null, error: null };
  const text = stripBom(readFileSync(path, "utf8"));
  const stripped = stripJsonComments(text);
  const hasComments = stripped.replace(/\s/g, "") !== text.replace(/\s/g, "");
  try {
    const parsed = JSON.parse(stripped);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        path,
        scope,
        exists: true,
        hasComments,
        parsed: null,
        error: "Top-level value must be an object",
      };
    }
    return { path, scope, exists: true, hasComments, parsed, error: null };
  } catch (err) {
    return { path, scope, exists: true, hasComments, parsed: null, error: (err as Error).message };
  }
}

export interface ConfigIssue {
  severity: "error" | "warning" | "info";
  message: string;
  /** A safe, previewable patch, when one exists. */
  patch?: { description: string; apply: (cfg: Record<string, unknown>) => Record<string, unknown> };
}

/** Inspect an OpenCode config for common problems. Never writes. */
export function inspectOpenCodeConfig(file: OpenCodeConfigFile): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  if (!file.exists) return issues;
  if (file.error) {
    issues.push({
      severity: "error",
      message: `Cannot parse ${file.path}: ${file.error}. Fix it manually; no automatic patch is offered.`,
    });
    return issues;
  }
  const cfg = file.parsed!;
  if (typeof cfg.$schema !== "string") {
    issues.push({
      severity: "info",
      message: "No $schema reference (editor validation and completion are unavailable).",
      patch: {
        description: `Add "$schema": "${OPENCODE_SCHEMA_URL}"`,
        apply: (c) => ({ $schema: OPENCODE_SCHEMA_URL, ...c }),
      },
    });
  }
  for (const key of ["model", "small_model"]) {
    const v = cfg[key];
    if (v !== undefined && (typeof v !== "string" || !/^[^/\s]+\/\S+$/.test(v))) {
      issues.push({
        severity: "warning",
        message: `"${key}" should use the "provider/model" format (found ${JSON.stringify(v)}).`,
      });
    }
  }
  if (cfg.provider !== undefined && (typeof cfg.provider !== "object" || Array.isArray(cfg.provider))) {
    issues.push({ severity: "warning", message: '"provider" should be an object keyed by provider id.' });
  }
  const providers = (cfg.provider && typeof cfg.provider === "object" ? cfg.provider : {}) as Record<
    string,
    unknown
  >;
  for (const [id, p] of Object.entries(providers)) {
    const key = (p as { options?: { apiKey?: unknown } })?.options?.apiKey;
    if (typeof key === "string" && !/^\{env:[^}]+\}$/.test(key) && !/^\{file:[^}]+\}$/.test(key)) {
      issues.push({
        severity: "warning",
        message: `provider.${id}.options.apiKey appears to contain a literal key. Prefer "{env:VAR_NAME}" so the key is not stored in the config file. (Not changed automatically.)`,
      });
    }
  }
  if (file.hasComments) {
    issues.push({
      severity: "info",
      message: "File contains comments; automatic patches are disabled to avoid losing them.",
    });
  }
  return issues;
}

/** Summary of the OpenCode config for display (secrets redacted). */
export function summarizeOpenCodeConfig(file: OpenCodeConfigFile): Record<string, unknown> {
  const cfg = file.parsed ?? {};
  return redactValue({
    path: file.path,
    scope: file.scope,
    model: cfg.model ?? null,
    providers: cfg.provider && typeof cfg.provider === "object" ? Object.keys(cfg.provider as object) : [],
  });
}
