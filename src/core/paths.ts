import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { APP_DIR_NAME, APP_ID } from "../shared/constants.ts";

export interface AppPaths {
  /** Roaming settings (%APPDATA%\ParadoxFocusCode). */
  configDir: string;
  /** Local machine data (%LOCALAPPDATA%\ParadoxFocusCode). */
  dataDir: string;
  configFile: string;
  stateFile: string;
  logsDir: string;
  backupsDir: string;
  cacheDir: string;
  checkpointsDir: string;
  profilesDir: string;
}

export function resolveAppPaths(env: NodeJS.ProcessEnv = process.env, platform = process.platform): AppPaths {
  let configDir: string;
  let dataDir: string;
  const override = env.PARADOX_FOCUSCODE_HOME;
  if (override && override.trim() !== "") {
    const base = resolve(override);
    configDir = join(base, "config");
    dataDir = join(base, "data");
  } else if (platform === "win32") {
    const home = env.USERPROFILE ?? homedir();
    configDir = join(env.APPDATA ?? join(home, "AppData", "Roaming"), APP_DIR_NAME);
    dataDir = join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), APP_DIR_NAME);
  } else {
    const home = env.HOME ?? homedir();
    configDir = join(env.XDG_CONFIG_HOME ?? join(home, ".config"), APP_ID);
    dataDir = join(env.XDG_DATA_HOME ?? join(home, ".local", "share"), APP_ID);
  }
  return {
    configDir,
    dataDir,
    configFile: join(configDir, "config.json"),
    stateFile: join(dataDir, "state.json"),
    logsDir: join(dataDir, "logs"),
    backupsDir: join(dataDir, "backups"),
    cacheDir: join(dataDir, "cache"),
    checkpointsDir: join(dataDir, "checkpoints"),
    profilesDir: join(configDir, "profiles"),
  };
}

/** True when `child` is the same as or nested within `parent` (no `..` escape). */
export function isWithin(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  if (rel === "") return true;
  return !rel.startsWith("..") && !isAbsolute(rel);
}

/** True when the path is owned by this application (inside its config or data dir). */
export function isAppOwned(paths: AppPaths, target: string): boolean {
  return isWithin(paths.configDir, target) || isWithin(paths.dataDir, target);
}

/** Path components that must never be touched by reset/restore, even inside app dirs. */
const CREDENTIAL_PATTERNS = [
  /(^|[\\/])auth\.json$/i,
  /(^|[\\/])\.ssh([\\/]|$)/i,
  /(^|[\\/])id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
  /\.(pem|pfx|p12|key)$/i,
  /(^|[\\/])cookies(-journal)?$/i,
  /(^|[\\/])credentials?(\.json)?$/i,
  /(^|[\\/])\.npmrc$/i,
  /(^|[\\/])\.netrc$/i,
];

export function looksLikeCredential(target: string): boolean {
  return CREDENTIAL_PATTERNS.some((re) => re.test(target));
}

export class UnsafePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafePathError";
  }
}

/** Throws unless the path is inside the app-owned allowlist and does not look like a credential. */
export function assertSafeAppPath(paths: AppPaths, target: string): string {
  const abs = resolve(target);
  if (!isAppOwned(paths, abs)) {
    throw new UnsafePathError(`Refusing to modify path outside Paradox FocusCode's own directories: ${abs}`);
  }
  if (looksLikeCredential(abs)) {
    throw new UnsafePathError(`Refusing to modify credential-like file: ${abs}`);
  }
  return abs;
}

/** Join a relative path onto a base, refusing traversal outside the base. */
export function safeJoin(base: string, rel: string): string {
  if (isAbsolute(rel) || /^[a-zA-Z]:/.test(rel))
    throw new UnsafePathError(`Absolute path not allowed: ${rel}`);
  const target = resolve(base, rel);
  if (!isWithin(base, target) || resolve(base) === target) {
    throw new UnsafePathError(`Path escapes base directory: ${rel}`);
  }
  return target;
}
