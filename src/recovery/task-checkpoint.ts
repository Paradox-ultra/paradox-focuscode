import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { atomicWriteJson, readJsonFile } from "../core/fs.ts";
import { safeJoin } from "../core/paths.ts";

export const CheckpointSchema = z
  .object({
    id: z.string().uuid(),
    createdAt: z.string(),
    updatedAt: z.string(),
    cwd: z.string(),
    title: z.string().max(200),
    summary: z.string().max(4000).nullable().default(null),
    /** OpenCode session id, only if supplied by the user or a supported interface. */
    sessionId: z.string().max(200).nullable().default(null),
    provider: z.string().nullable().default(null),
    model: z.string().nullable().default(null),
    profile: z.string().nullable().default(null),
    state: z.enum(["active", "interrupted", "completed"]),
    lastSafeCheckpoint: z.string().max(1000).nullable().default(null),
    /** Notes about steps that modify files, deploy, delete data or spend money; resume asks before rerunning. */
    destructiveSteps: z.array(z.string().max(500)).max(50).default([]),
    interruptions: z.number().int().min(0).default(0),
    /** PID of the Paradox FocusCode process that owns an "active" checkpoint. */
    ownerPid: z.number().int().nullable().default(null),
  })
  .strict();

export type Checkpoint = z.infer<typeof CheckpointSchema>;

export class CheckpointStore {
  constructor(
    private readonly dir: string,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private file(id: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error(`Invalid checkpoint id: ${id}`);
    return safeJoin(this.dir, `${id}.json`);
  }

  create(input: Pick<Checkpoint, "cwd" | "title"> & Partial<Checkpoint>): Checkpoint {
    const now = this.clock().toISOString();
    const cp = CheckpointSchema.parse({
      ...input,
      id: randomUUID(),
      createdAt: now,
      updatedAt: now,
      state: input.state ?? "active",
    });
    atomicWriteJson(this.file(cp.id), cp);
    return cp;
  }

  get(id: string): Checkpoint | null {
    const raw = readJsonFile(this.file(id));
    return raw ? CheckpointSchema.parse(raw) : null;
  }

  update(id: string, patch: Partial<Omit<Checkpoint, "id" | "createdAt">>): Checkpoint {
    const cur = this.get(id);
    if (!cur) throw new Error(`Checkpoint not found: ${id}`);
    const next = CheckpointSchema.parse({ ...cur, ...patch, updatedAt: this.clock().toISOString() });
    atomicWriteJson(this.file(id), next);
    return next;
  }

  list(): Checkpoint[] {
    if (!existsSync(this.dir)) return [];
    const out: Checkpoint[] = [];
    for (const f of readdirSync(this.dir)) {
      if (!/^[0-9a-f-]{36}\.json$/i.test(f)) continue;
      try {
        out.push(CheckpointSchema.parse(readJsonFile(join(this.dir, f))));
      } catch {
        /* skip corrupt */
      }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  latestInterrupted(): Checkpoint | null {
    return this.list().find((c) => c.state === "interrupted") ?? null;
  }

  delete(id: string): boolean {
    const f = this.file(id);
    if (!existsSync(f)) return false;
    rmSync(f);
    return true;
  }

  /** Remove checkpoints not updated within the retention window. 0 days keeps only active ones. */
  prune(retentionDays: number): string[] {
    const cutoff = this.clock().getTime() - retentionDays * 86_400_000;
    const removed: string[] = [];
    for (const cp of this.list()) {
      if (cp.state === "active") continue;
      if (Date.parse(cp.updatedAt) < cutoff) {
        this.delete(cp.id);
        removed.push(cp.id);
      }
    }
    return removed;
  }

  /** Mark stale "active" checkpoints (owner process gone) as interrupted. */
  markStaleActive(isOwnerAlive: (cp: Checkpoint) => boolean): Checkpoint[] {
    const changed: Checkpoint[] = [];
    for (const cp of this.list()) {
      if (cp.state === "active" && !isOwnerAlive(cp)) {
        changed.push(this.update(cp.id, { state: "interrupted", interruptions: cp.interruptions + 1 }));
      }
    }
    return changed;
  }

  dirSizeBytes(): number {
    if (!existsSync(this.dir)) return 0;
    return readdirSync(this.dir).reduce((n, f) => n + statSync(join(this.dir, f)).size, 0);
  }
}

/** A copyable plain-text summary the user can paste into a new session to continue work. */
export function buildResumeSummary(cp: Checkpoint): string {
  const lines = [
    "Continue a previously interrupted task.",
    "",
    `Task: ${cp.title}`,
    `Project directory: ${cp.cwd}`,
  ];
  if (cp.summary) lines.push(`Summary: ${cp.summary}`);
  if (cp.lastSafeCheckpoint) lines.push(`Last known safe checkpoint: ${cp.lastSafeCheckpoint}`);
  if (cp.provider && cp.model) lines.push(`Previously used model: ${cp.provider}/${cp.model}`);
  lines.push(
    "",
    "Before continuing:",
    "1. Inspect the current state of the working tree (e.g. `git status` and `git diff`) to see what was already done.",
    "2. Do not repeat steps that modify files, deploy services, delete data or spend money without asking me first.",
  );
  if (cp.destructiveSteps.length) {
    lines.push(
      "3. These steps were flagged as destructive and must NOT be rerun without my explicit confirmation:",
    );
    for (const s of cp.destructiveSteps) lines.push(`   - ${s}`);
  }
  lines.push("", "Then propose the next step and wait for confirmation.");
  return lines.join("\n");
}

export interface ResumePlan {
  checkpoint: Checkpoint;
  /** OpenCode args that resume via the documented CLI flags. */
  args: string[];
  mechanism: "session-id" | "continue-last";
  requiresConfirmation: true;
  warnings: string[];
}

/** Build a resume plan that uses OpenCode's documented `--session` / `--continue` flags. */
export function planResume(cp: Checkpoint): ResumePlan {
  const warnings = [
    "Paradox FocusCode does not replay commands; OpenCode reopens the session and you decide what happens next.",
  ];
  if (cp.destructiveSteps.length) {
    warnings.push(
      `${cp.destructiveSteps.length} destructive step(s) are flagged on this task — confirm before rerunning any.`,
    );
  }
  if (cp.sessionId) {
    return {
      checkpoint: cp,
      args: ["--session", cp.sessionId],
      mechanism: "session-id",
      requiresConfirmation: true,
      warnings,
    };
  }
  warnings.push(
    "No session id was recorded; OpenCode's --continue resumes the most recent session in this directory.",
  );
  return {
    checkpoint: cp,
    args: ["--continue"],
    mechanism: "continue-last",
    requiresConfirmation: true,
    warnings,
  };
}
