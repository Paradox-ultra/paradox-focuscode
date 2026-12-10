import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, parseConfig, saveConfig } from "../src/core/config.ts";
import { assertSafeAppPath, safeJoin, UnsafePathError } from "../src/core/paths.ts";
import { buildResumeSummary, CheckpointStore, planResume } from "../src/recovery/task-checkpoint.ts";
import { executeReset, executeRestore, listBackups, planReset, planRestore } from "../src/reset/reset.ts";
import { tempHome } from "./helpers.ts";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

describe("checkpoints", () => {
  test("create, update, list, latestInterrupted", () => {
    t = tempHome();
    const store = new CheckpointStore(t.paths.checkpointsDir);
    const a = store.create({ cwd: "C:\\proj", title: "Task A" });
    const b = store.create({ cwd: "C:\\proj", title: "Task B" });
    store.update(b.id, { state: "interrupted" });
    expect(store.list()).toHaveLength(2);
    expect(store.latestInterrupted()?.id).toBe(b.id);
    expect(store.get(a.id)?.state).toBe("active");
  });

  test("does not store prompt content or code — only minimal metadata", () => {
    t = tempHome();
    const store = new CheckpointStore(t.paths.checkpointsDir);
    const cp = store.create({ cwd: "C:\\proj", title: "x" });
    const keys = Object.keys(
      JSON.parse(readFileSync(join(t.paths.checkpointsDir, `${cp.id}.json`), "utf8")),
    ).sort();
    expect(keys).toEqual(
      [
        "createdAt",
        "cwd",
        "destructiveSteps",
        "id",
        "interruptions",
        "lastSafeCheckpoint",
        "model",
        "ownerPid",
        "profile",
        "provider",
        "sessionId",
        "state",
        "summary",
        "title",
        "updatedAt",
      ].sort(),
    );
  });

  test("retention prunes old non-active checkpoints", () => {
    t = tempHome();
    let now = new Date("2026-01-01T00:00:00Z");
    const store = new CheckpointStore(t.paths.checkpointsDir, () => now);
    const old = store.create({ cwd: ".", title: "old", state: "completed" });
    const active = store.create({ cwd: ".", title: "active" });
    now = new Date("2026-02-01T00:00:00Z");
    expect(store.prune(14)).toEqual([old.id]);
    expect(store.get(active.id)).not.toBeNull();
  });

  test("stale active checkpoints become interrupted", () => {
    t = tempHome();
    const store = new CheckpointStore(t.paths.checkpointsDir);
    const cp = store.create({ cwd: ".", title: "x", ownerPid: 999999 });
    store.markStaleActive(() => false);
    expect(store.get(cp.id)?.state).toBe("interrupted");
  });

  test("rejects path-like ids", () => {
    t = tempHome();
    expect(() => new CheckpointStore(t.paths.checkpointsDir).get("../../etc/passwd")).toThrow();
  });

  test("resume plan uses documented flags and always needs confirmation", () => {
    t = tempHome();
    const store = new CheckpointStore(t.paths.checkpointsDir);
    const withSession = store.create({ cwd: ".", title: "x", sessionId: "ses_123" });
    expect(planResume(withSession)).toMatchObject({
      args: ["--session", "ses_123"],
      requiresConfirmation: true,
    });
    const without = store.create({ cwd: ".", title: "y", destructiveSteps: ["ran database migration"] });
    const plan = planResume(without);
    expect(plan.args).toEqual(["--continue"]);
    expect(plan.warnings.join(" ")).toMatch(/destructive/);
  });

  test("resume summary warns against replaying destructive steps", () => {
    t = tempHome();
    const cp = new CheckpointStore(t.paths.checkpointsDir).create({
      cwd: "C:\\p",
      title: "Deploy",
      destructiveSteps: ["deployed to prod"],
    });
    const s = buildResumeSummary(cp);
    expect(s).toContain("Deploy");
    expect(s).toContain("deployed to prod");
    expect(s).toMatch(/must NOT be rerun/);
  });
});

describe("reset & backup", () => {
  function seed() {
    t = tempHome();
    mkdirSync(t.paths.cacheDir, { recursive: true });
    writeFileSync(join(t.paths.cacheDir, "a.json"), "{}");
    mkdirSync(join(t.paths.cacheDir, "sub"), { recursive: true });
    writeFileSync(join(t.paths.cacheDir, "sub", "b.bin"), "data");
    saveConfig(t.paths, parseConfig({ version: 1, supervisor: { maxRestarts: 7 } }));
  }

  test("dry-run plan lists exact files and never touches credentials", () => {
    seed();
    const plan = planReset(t.paths, "cache");
    expect(plan.targets.map((x) => x.path).sort()).toEqual(
      [join(t.paths.cacheDir, "a.json"), join(t.paths.cacheDir, "sub", "b.bin")].sort(),
    );
    expect(plan.touchesCredentials).toBe(false);
    expect(existsSync(join(t.paths.cacheDir, "a.json"))).toBe(true);
  });

  test("execute backs up first, applies, and restore round-trips with checksums", () => {
    seed();
    const plan = planReset(t.paths, "settings");
    const res = executeReset(t.paths, plan);
    expect(res.failures).toEqual([]);
    expect(loadConfig(t.paths).supervisor.maxRestarts).toBe(3);
    const backups = listBackups(t.paths);
    expect(backups).toHaveLength(1);
    const rp = planRestore(t.paths, backups[0]!.id);
    expect(executeRestore(t.paths, rp).failures).toEqual([]);
    expect(loadConfig(t.paths).supervisor.maxRestarts).toBe(7);
  });

  test("cache reset deletes files after backup", () => {
    seed();
    const res = executeReset(t.paths, planReset(t.paths, "cache"));
    expect(res.applied).toHaveLength(2);
    expect(existsSync(join(t.paths.cacheDir, "a.json"))).toBe(false);
    expect(res.manifest?.files).toHaveLength(2);
  });

  test("corrupted backups are refused", () => {
    seed();
    executeReset(t.paths, planReset(t.paths, "cache"));
    const b = listBackups(t.paths)[0]!;
    writeFileSync(join(b.dir, b.manifest!.files[0]!.backupRel), "tampered");
    expect(() => planRestore(t.paths, b.id)).toThrow(/checksum/);
  });

  test("tampered manifests cannot restore outside app directories or escape the backup dir", () => {
    seed();
    executeReset(t.paths, planReset(t.paths, "cache"));
    const b = listBackups(t.paths)[0]!;
    const manifestPath = join(b.dir, "manifest.json");
    const m = JSON.parse(readFileSync(manifestPath, "utf8"));
    m.files[0].original = join(t.home, "..", "outside.txt");
    writeFileSync(manifestPath, JSON.stringify(m));
    expect(() => planRestore(t.paths, b.id)).toThrow(UnsafePathError);
    m.files[0].original = join(t.paths.cacheDir, "a.json");
    m.files[0].backupRel = "../../../../escape.txt";
    writeFileSync(manifestPath, JSON.stringify(m));
    expect(() => planRestore(t.paths, b.id)).toThrow(UnsafePathError);
    expect(() => planRestore(t.paths, "../..")).toThrow();
  });

  test("allowlist rejects outside paths and credential-like files", () => {
    t = tempHome();
    expect(() => assertSafeAppPath(t.paths, join(t.home, "..", "x"))).toThrow(UnsafePathError);
    expect(() => assertSafeAppPath(t.paths, join(t.paths.dataDir, "auth.json"))).toThrow(UnsafePathError);
    expect(() => assertSafeAppPath(t.paths, join(t.paths.dataDir, ".ssh", "id_rsa"))).toThrow(
      UnsafePathError,
    );
    expect(assertSafeAppPath(t.paths, join(t.paths.cacheDir, "ok.json"))).toContain("ok.json");
  });

  test("safeJoin blocks traversal and absolute paths (archive-extraction guard)", () => {
    expect(() => safeJoin("C:\\base", "..\\evil")).toThrow(UnsafePathError);
    expect(() => safeJoin("C:\\base", "a/../../evil")).toThrow(UnsafePathError);
    expect(() => safeJoin("C:\\base", "C:\\Windows\\x")).toThrow(UnsafePathError);
    expect(() => safeJoin("/base", "/etc/passwd")).toThrow(UnsafePathError);
    expect(safeJoin("C:\\base", "a\\b.json")).toContain("b.json");
  });
});
