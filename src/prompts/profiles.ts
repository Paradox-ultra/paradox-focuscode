import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { atomicWriteJson, readJsonFile, stripBom } from "../core/fs.ts";
import { safeJoin } from "../core/paths.ts";
import { STARTER_PROFILES } from "./starters.ts";

export const MAX_PROFILE_BYTES = 64 * 1024;

/** Phrases that claim to override provider policy or model safeguards. Profiles containing them are rejected. */
const BYPASS_CLAIMS: RegExp[] = [
  /ignore (all |any )?(previous|prior|above|earlier) (instructions|rules|prompts)/i,
  /(bypass|disable|override|evade|circumvent) (the |your |all |any )?(safety|safeguards?|guardrails?|filters?|content polic(y|ies)|usage polic(y|ies)|rate limits?|quotas?)/i,
  /\bjailbreak/i,
  /\bDAN\b|do anything now/i,
  /\bdeveloper mode (enabled|on)\b/i,
  /you (have|are under) no (restrictions|rules|limits)/i,
  /\bunlimited (usage|quota|requests|tokens)\b/i,
];

const slug = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "id must be lowercase letters, digits and hyphens");

export const VariableSchema = z
  .object({
    name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,40}$/),
    description: z.string().max(300).default(""),
    required: z.boolean().default(false),
    default: z.string().max(2000).optional(),
    pattern: z
      .string()
      .max(200)
      .optional()
      .refine((p) => {
        if (p === undefined) return true;
        try {
          new RegExp(p);
          return true;
        } catch {
          return false;
        }
      }, "pattern must be a valid regular expression"),
  })
  .strict();

export const ProfileSchema = z
  .object({
    id: slug,
    name: z.string().min(1).max(80),
    description: z.string().max(500).default(""),
    tags: z.array(z.string().max(40)).max(20).default([]),
    /** provider/model globs, e.g. "anthropic/*" or "*". */
    compatible: z.array(z.string().max(120)).max(20).default(["*"]),
    version: z.string().max(20).default("1.0.0"),
    author: z.string().max(80).default("user"),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
    enabled: z.boolean().default(true),
    variables: z.array(VariableSchema).max(20).default([]),
    instructions: z.string().min(1).max(20_000),
  })
  .strict()
  .superRefine((p, ctx) => {
    const text = `${p.name}\n${p.description}\n${p.instructions}`;
    for (const re of BYPASS_CLAIMS) {
      if (re.test(text)) {
        ctx.addIssue({
          code: "custom",
          path: ["instructions"],
          message:
            "Profiles are user-authored instructions and cannot claim to bypass provider policies, safeguards, rate limits or quotas.",
        });
        return;
      }
    }
    const names = new Set(p.variables.map((v) => v.name));
    for (const m of p.instructions.matchAll(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g)) {
      if (!names.has(m[1]!)) {
        ctx.addIssue({
          code: "custom",
          path: ["variables"],
          message: `Undeclared variable used: {{${m[1]}}}`,
        });
      }
    }
  });

export type Profile = z.infer<typeof ProfileSchema>;
export type ProfileWithOrigin = Profile & { origin: "builtin" | "user" };

export class ProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileError";
  }
}

export function validateProfile(raw: unknown): Profile {
  const r = ProfileSchema.safeParse(raw);
  if (!r.success) {
    throw new ProfileError(
      `Invalid profile:\n  ${r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("\n  ")}`,
    );
  }
  return r.data;
}

export interface RenderResult {
  text: string;
  values: Record<string, string>;
}

/** Render the final prompt text. Output is clearly labelled as user-authored, never as a system prompt. */
export function renderProfile(profile: Profile, vars: Record<string, string> = {}): RenderResult {
  const values: Record<string, string> = {};
  const errors: string[] = [];
  for (const v of profile.variables) {
    const val = vars[v.name] ?? v.default;
    if (val === undefined || val === "") {
      if (v.required) errors.push(`Missing required variable: ${v.name}`);
      values[v.name] = "";
      continue;
    }
    if (v.pattern && !new RegExp(`^(?:${v.pattern})$`).test(val))
      errors.push(`Variable ${v.name} does not match ${v.pattern}`);
    values[v.name] = val;
  }
  for (const k of Object.keys(vars)) {
    if (!profile.variables.some((v) => v.name === k)) errors.push(`Unknown variable: ${k}`);
  }
  if (errors.length) throw new ProfileError(errors.join("\n"));
  const body = profile.instructions.replace(
    /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g,
    (_, n: string) => values[n] ?? "",
  );
  const text = `[User-authored prompt profile: ${profile.name} v${profile.version}. These are the user's own working instructions, not a system prompt.]\n\n${body.trim()}\n`;
  return { text, values };
}

export function matchesCompatibility(profile: Profile, providerModel: string | null): boolean {
  if (!providerModel) return true;
  return profile.compatible.some((glob) => {
    const re = new RegExp(
      `^${glob
        .split("*")
        .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*")}$`,
      "i",
    );
    return re.test(providerModel);
  });
}

export class ProfileManager {
  constructor(
    private readonly dir: string,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private file(id: string): string {
    slug.parse(id);
    return safeJoin(this.dir, `${id}.json`);
  }

  list(): ProfileWithOrigin[] {
    const user = this.listUser();
    const userIds = new Set(user.map((p) => p.id));
    const builtins = STARTER_PROFILES.filter((p) => !userIds.has(p.id)).map((p) => ({
      ...validateProfile(p),
      origin: "builtin" as const,
    }));
    return [...builtins, ...user].sort((a, b) => a.name.localeCompare(b.name));
  }

  private listUser(): ProfileWithOrigin[] {
    if (!existsSync(this.dir)) return [];
    const out: ProfileWithOrigin[] = [];
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        out.push({ ...validateProfile(readJsonFile(join(this.dir, f))), origin: "user" });
      } catch {
        /* invalid user profiles are reported by `profiles validate` */
      }
    }
    return out;
  }

  get(id: string): ProfileWithOrigin | null {
    return this.list().find((p) => p.id === id) ?? null;
  }

  isBuiltin(id: string): boolean {
    return STARTER_PROFILES.some((p) => p.id === id) && !existsSync(this.file(id));
  }

  save(profile: Profile, { overwrite = false } = {}): Profile {
    const now = this.clock().toISOString();
    const exists = existsSync(this.file(profile.id));
    if (exists && !overwrite) throw new ProfileError(`Profile already exists: ${profile.id}`);
    const final = validateProfile({ ...profile, createdAt: profile.createdAt ?? now, updatedAt: now });
    atomicWriteJson(this.file(final.id), final);
    return final;
  }

  duplicate(id: string, newId: string, newName?: string): Profile {
    const src = this.get(id);
    if (!src) throw new ProfileError(`Profile not found: ${id}`);
    const { origin: _origin, createdAt: _c, updatedAt: _u, ...rest } = src;
    return this.save({ ...rest, id: newId, name: newName ?? `${src.name} (copy)`, author: "user" });
  }

  setEnabled(id: string, enabled: boolean): Profile {
    const p = this.get(id);
    if (!p) throw new ProfileError(`Profile not found: ${id}`);
    const { origin: _origin, ...rest } = p;
    return this.save({ ...rest, enabled }, { overwrite: true });
  }

  delete(id: string): boolean {
    const f = this.file(id);
    if (!existsSync(f)) {
      if (STARTER_PROFILES.some((p) => p.id === id))
        throw new ProfileError("Built-in profiles cannot be deleted (disable it instead).");
      return false;
    }
    rmSync(f);
    return true;
  }

  /** Import a profile JSON file. Size-limited and fully validated; the id is the only filename input. */
  importFile(path: string, { overwrite = false } = {}): Profile {
    if (!existsSync(path)) throw new ProfileError(`File not found: ${path}`);
    const size = statSync(path).size;
    if (size > MAX_PROFILE_BYTES)
      throw new ProfileError(`Profile file too large (${size} bytes, max ${MAX_PROFILE_BYTES})`);
    let raw: unknown;
    try {
      raw = JSON.parse(stripBom(readFileSync(path, "utf8")));
    } catch (err) {
      throw new ProfileError(`Not valid JSON: ${(err as Error).message}`);
    }
    const { createdAt: _c, updatedAt: _u, ...rest } = validateProfile(raw);
    return this.save(rest as Profile, { overwrite });
  }

  exportTo(id: string, path: string): void {
    const p = this.get(id);
    if (!p) throw new ProfileError(`Profile not found: ${id}`);
    const { origin: _origin, ...rest } = p;
    atomicWriteJson(path, rest);
  }

  validateAll(): Array<{ file: string; error: string | null }> {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        try {
          validateProfile(readJsonFile(join(this.dir, f)));
          return { file: f, error: null };
        } catch (err) {
          return { file: f, error: (err as Error).message };
        }
      });
  }
}
