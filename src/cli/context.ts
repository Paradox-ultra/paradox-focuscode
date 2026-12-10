import { type AppConfig, loadConfig } from "../core/config.ts";
import { FileLogger, type Logger } from "../core/logger.ts";
import { type AppPaths, resolveAppPaths } from "../core/paths.ts";
import { redactValue } from "../core/redact.ts";
import { BUILTIN_SPECS, createAdapters, defaultAdapterDeps } from "../providers/adapters.ts";
import { loadSecretStore, type SecretStore } from "../providers/secrets.ts";
import type { ProviderAdapter } from "../providers/types.ts";
import { createPromptIO, type PromptIO, setColor } from "./ui.ts";

export interface GlobalFlags {
  json: boolean;
  noColor: boolean;
  nonInteractive: boolean;
  yes: boolean;
}

export interface ParsedArgs {
  command: string | null;
  positionals: string[];
  options: Record<string, string | boolean | string[]>;
  /** Arguments after `--`, passed through to OpenCode. */
  passthrough: string[];
}

const VALUE_OPTIONS = new Set([
  "task",
  "profile",
  "var",
  "model",
  "cwd",
  "confirm",
  "export",
  "limit",
  "file",
  "name",
  "instructions",
  "id",
  "summary",
  "session",
  "search",
  "verify",
  "description",
]);
const REPEATABLE = new Set(["var"]);
const SHORT: Record<string, string> = { h: "help", v: "version", y: "yes", m: "model", p: "profile" };

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = { command: null, positionals: [], options: {}, passthrough: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      out.passthrough = argv.slice(i + 1);
      break;
    }
    let name: string | null = null;
    let inline: string | undefined;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      inline = eq > 0 ? a.slice(eq + 1) : undefined;
    } else if (/^-[a-zA-Z]$/.test(a)) {
      name = SHORT[a[1]!] ?? null;
      if (!name) throw new UsageError(`Unknown option: ${a}`);
    }
    if (name === null) {
      if (out.command === null) out.command = a;
      else out.positionals.push(a);
      continue;
    }
    if (VALUE_OPTIONS.has(name)) {
      const v = inline ?? argv[++i];
      if (v === undefined) throw new UsageError(`Option --${name} requires a value`);
      if (REPEATABLE.has(name)) {
        const prev = out.options[name];
        out.options[name] = [...(Array.isArray(prev) ? prev : []), v];
      } else out.options[name] = v;
    } else {
      if (inline !== undefined) throw new UsageError(`Option --${name} does not take a value`);
      out.options[name] = true;
    }
  }
  return out;
}

export class AppContext {
  readonly paths: AppPaths;
  readonly logger: Logger;
  readonly io: PromptIO;
  private _config: AppConfig | null = null;
  private _secrets: SecretStore | null = null;

  constructor(
    readonly flags: GlobalFlags,
    readonly args: ParsedArgs,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.paths = resolveAppPaths(env);
    this.logger = new FileLogger(this.paths.logsDir);
    const interactive = !flags.nonInteractive && !flags.json && process.stdin.isTTY === true;
    this.io = createPromptIO(interactive);
    if (flags.noColor || flags.json) setColor(false);
  }

  get interactive(): boolean {
    return this.io.interactive;
  }

  get config(): AppConfig {
    if (!this._config) this._config = loadConfig(this.paths);
    return this._config;
  }

  reloadConfig(): AppConfig {
    this._config = loadConfig(this.paths);
    return this._config;
  }

  opt(name: string): string | undefined {
    const v = this.args.options[name];
    return typeof v === "string" ? v : undefined;
  }

  flag(name: string): boolean {
    return this.args.options[name] === true;
  }

  /** All env-var names that may hold provider credentials. */
  credentialEnvVars(): string[] {
    const vars = BUILTIN_SPECS.flatMap((s) => s.credentialEnvVars);
    for (const c of this.config.providers.custom) if (c.apiKeyEnv) vars.push(c.apiKeyEnv);
    return [...new Set(vars)];
  }

  async secrets(): Promise<SecretStore> {
    if (!this._secrets) this._secrets = await loadSecretStore(this.credentialEnvVars());
    return this._secrets;
  }

  async adapters(): Promise<ProviderAdapter[]> {
    const store = await this.secrets();
    return createAdapters(
      this.config,
      defaultAdapterDeps((v) => store.get(v)),
    );
  }

  /** Print human text, or the JSON payload when --json is set. Always redacted. */
  print(human: string | (() => string), json?: unknown): void {
    if (this.flags.json) {
      process.stdout.write(
        `${JSON.stringify(redactValue(json ?? { message: typeof human === "string" ? human : human() }), null, 2)}\n`,
      );
    } else {
      process.stdout.write(`${typeof human === "string" ? human : human()}\n`);
    }
  }
}
