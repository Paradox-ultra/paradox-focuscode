import { copyFileSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { defaultConfig, parseConfig } from "../core/config.ts";
import { atomicWriteJson, ensureDir, readJsonFile, sha256File, timestampId } from "../core/fs.ts";
import { type AppPaths, assertSafeAppPath, isWithin, safeJoin, UnsafePathError } from "../core/paths.ts";

export type ResetMode = "cache" | "settings" | "state" | "logs" | "checkpoints" | "all-data";

export const RESET_MODES: Record<ResetMode, string> = {
  cache: "Clear Paradox FocusCode cache",
  settings: "Reset Paradox FocusCode settings to defaults",
  state: "Clear runtime state (last launch/exit/failure records)",
  logs: "Delete Paradox FocusCode log files",
  checkpoints: "Delete saved task checkpoints",
  "all-data": "Erase all Paradox FocusCode data (used by uninstall)",
};

export interface ResetTarget {
  path: string;
  action: "delete" | "replace";
  bytes: number;
}

export interface ResetPlan {
  mode: ResetMode;
  description: string;
  targets: ResetTarget[];
  backupDir: string;
  /** Always false: reset never touches OpenCode or provider credentials. */
  touchesCredentials: false;
  confirmationWord: "RESET";
}

function listFiles(dir: string, exclude: (p: string) => boolean = () => false): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (exclude(p)) continue;
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

export function planReset(paths: AppPaths, mode: ResetMode, now = new Date()): ResetPlan {
  const backupDir = join(paths.backupsDir, `${timestampId(now)}-${mode}`);
  const del = (files: string[]): ResetTarget[] =>
    files.map((p) => ({ path: p, action: "delete", bytes: statSync(p).size }));
  let targets: ResetTarget[] = [];
  switch (mode) {
    case "cache":
      targets = del(listFiles(paths.cacheDir));
      break;
    case "settings":
      targets = [
        {
          path: paths.configFile,
          action: "replace",
          bytes: existsSync(paths.configFile) ? statSync(paths.configFile).size : 0,
        },
      ];
      break;
    case "state":
      targets = existsSync(paths.stateFile) ? del([paths.stateFile]) : [];
      break;
    case "logs":
      targets = del(listFiles(paths.logsDir));
      break;
    case "checkpoints":
      targets = del(listFiles(paths.checkpointsDir));
      break;
    case "all-data": {
      const notBackups = (p: string) => isWithin(paths.backupsDir, p);
      targets = del([...listFiles(paths.configDir), ...listFiles(paths.dataDir, notBackups)]);
      break;
    }
  }
  for (const t of targets) assertSafeAppPath(paths, t.path);
  return {
    mode,
    description: RESET_MODES[mode],
    targets,
    backupDir,
    touchesCredentials: false,
    confirmationWord: "RESET",
  };
}

const ManifestSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  mode: z.string(),
  files: z.array(
    z.object({
      original: z.string(),
      backupRel: z.string(),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      bytes: z.number().int().min(0),
    }),
  ),
});
export type BackupManifest = z.infer<typeof ManifestSchema>;

export interface ResetResult {
  backupDir: string | null;
  manifest: BackupManifest | null;
  applied: string[];
  failures: Array<{ path: string; error: string }>;
}

/** Back up then apply a reset plan. Every path is re-validated against the app-owned allowlist. */
export function executeReset(paths: AppPaths, plan: ResetPlan, now = new Date()): ResetResult {
  for (const t of plan.targets) assertSafeAppPath(paths, t.path);
  const existing = plan.targets.filter((t) => existsSync(t.path));
  let manifest: BackupManifest | null = null;
  if (existing.length)
    manifest = createBackup(
      paths,
      plan.backupDir,
      plan.mode,
      existing.map((t) => t.path),
      now,
    );

  const applied: string[] = [];
  const failures: ResetResult["failures"] = [];
  for (const t of plan.targets) {
    try {
      if (t.action === "delete") {
        rmSync(t.path, { force: true });
        if (existsSync(t.path)) throw new Error("file still exists after delete");
      } else {
        atomicWriteJson(t.path, defaultConfig());
        parseConfig(readJsonFile(t.path));
      }
      applied.push(t.path);
    } catch (err) {
      failures.push({ path: t.path, error: (err as Error).message });
    }
  }
  return { backupDir: manifest ? plan.backupDir : null, manifest, applied, failures };
}

/** Copy files into a timestamped backup directory with a manifest (sha256 per file). */
export function createBackup(
  paths: AppPaths,
  backupDir: string,
  mode: string,
  files: string[],
  now = new Date(),
): BackupManifest {
  if (!isWithin(paths.backupsDir, backupDir))
    throw new UnsafePathError("Backup directory must be inside the app backups folder");
  ensureDir(backupDir);
  const manifest: BackupManifest = {
    id: relative(paths.backupsDir, backupDir),
    createdAt: now.toISOString(),
    mode,
    files: [],
  };
  for (const file of files) {
    const abs = assertSafeAppPath(paths, file);
    const root = isWithin(paths.configDir, abs) ? "config" : "data";
    const rel = join(root, relative(root === "config" ? paths.configDir : paths.dataDir, abs));
    const dest = safeJoin(backupDir, rel);
    ensureDir(dirname(dest));
    copyFileSync(abs, dest);
    const hash = sha256File(dest);
    if (hash !== sha256File(abs)) throw new Error(`Backup verification failed for ${abs}`);
    manifest.files.push({
      original: abs,
      backupRel: rel.replace(/\\/g, "/"),
      sha256: hash,
      bytes: statSync(dest).size,
    });
  }
  atomicWriteJson(join(backupDir, "manifest.json"), manifest);
  return manifest;
}

export interface BackupInfo {
  id: string;
  dir: string;
  manifest: BackupManifest | null;
  error: string | null;
}

export function listBackups(paths: AppPaths): BackupInfo[] {
  if (!existsSync(paths.backupsDir)) return [];
  return readdirSync(paths.backupsDir)
    .filter((n) => existsSync(join(paths.backupsDir, n, "manifest.json")))
    .sort()
    .reverse()
    .map((id) => {
      const dir = join(paths.backupsDir, id);
      try {
        return {
          id,
          dir,
          manifest: ManifestSchema.parse(readJsonFile(join(dir, "manifest.json"))),
          error: null,
        };
      } catch (err) {
        return { id, dir, manifest: null, error: (err as Error).message };
      }
    });
}

export interface RestorePlan {
  backupId: string;
  items: Array<{ from: string; to: string; sha256: string; overwrites: boolean }>;
}

/** Validate a backup manifest and build a restore plan. Rejects tampered paths. */
export function planRestore(paths: AppPaths, backupId: string): RestorePlan {
  const dir = safeJoin(paths.backupsDir, backupId);
  const manifest = ManifestSchema.parse(readJsonFile(join(dir, "manifest.json")));
  const items = manifest.files.map((f) => {
    const from = safeJoin(dir, f.backupRel);
    const to = assertSafeAppPath(paths, resolve(f.original));
    if (!existsSync(from)) throw new Error(`Backup file missing: ${f.backupRel}`);
    if (sha256File(from) !== f.sha256)
      throw new Error(`Backup file corrupted (checksum mismatch): ${f.backupRel}`);
    return { from, to, sha256: f.sha256, overwrites: existsSync(to) };
  });
  return { backupId, items };
}

export function executeRestore(
  paths: AppPaths,
  plan: RestorePlan,
): { restored: string[]; failures: Array<{ path: string; error: string }> } {
  const restored: string[] = [];
  const failures: Array<{ path: string; error: string }> = [];
  for (const item of plan.items) {
    try {
      assertSafeAppPath(paths, item.to);
      ensureDir(dirname(item.to));
      copyFileSync(item.from, item.to);
      if (sha256File(item.to) !== item.sha256) throw new Error("checksum mismatch after restore");
      restored.push(item.to);
    } catch (err) {
      failures.push({ path: item.to, error: (err as Error).message });
    }
  }
  return { restored, failures };
}
