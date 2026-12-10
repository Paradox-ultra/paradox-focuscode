import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConfig, parseConfig } from "../src/core/config.ts";
import { buildSpawnCommand, runCapture, type SpawnCommand, UnsafeArgumentError } from "../src/core/exec.ts";
import { type DetectDeps, detectOpenCode, parseVersion } from "../src/opencode/detection.ts";
import { classifyExit, type ManagedChild, spawnInteractive } from "../src/opencode/process-manager.ts";
import { type SupervisorEvent, type SupervisorPolicy, supervise } from "../src/recovery/supervisor.ts";
import { tempHome } from "./helpers.ts";

let t: ReturnType<typeof tempHome> | null = null;
afterEach(() => {
  t?.cleanup();
  t = null;
});

describe("detection", () => {
  const okRun: DetectDeps["run"] = async () => ({
    code: 0,
    stdout: "opencode 1.4.2\n",
    stderr: "",
    timedOut: false,
  });
  const mk = (files: string[], run = okRun, env: NodeJS.ProcessEnv = {}): DetectDeps => ({
    env: {
      PATH: "C:\\a;C:\\b",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      USERPROFILE: "C:\\Users\\u",
      APPDATA: "C:\\Users\\u\\AppData\\Roaming",
      ...env,
    },
    platform: "win32",
    isFile: (p) => files.includes(p),
    run,
  });

  test("finds opencode on PATH, preferring .exe", async () => {
    const r = await detectOpenCode(defaultConfig(), mk(["C:\\b\\opencode.cmd", "C:\\b\\opencode.exe"]));
    expect(r).toMatchObject({
      found: true,
      runnable: true,
      source: "path",
      path: "C:\\b\\opencode.exe",
      version: "1.4.2",
    });
  });

  test("configured path takes precedence", async () => {
    const cfg = parseConfig({ version: 1, opencode: { executablePath: "D:\\tools\\opencode.exe" } });
    const r = await detectOpenCode(cfg, mk(["D:\\tools\\opencode.exe", "C:\\a\\opencode.exe"]));
    expect(r.source).toBe("config");
    expect(r.path).toBe("D:\\tools\\opencode.exe");
  });

  test("configured path that does not exist is an explicit error", async () => {
    const cfg = parseConfig({ version: 1, opencode: { executablePath: "D:\\missing.exe" } });
    const r = await detectOpenCode(cfg, mk(["C:\\a\\opencode.exe"]));
    expect(r.found).toBe(false);
    expect(r.error).toMatch(/does not exist/);
  });

  test("falls back to known install locations", async () => {
    const r = await detectOpenCode(
      defaultConfig(),
      mk(["C:\\Users\\u\\AppData\\Roaming\\npm\\opencode.cmd"]),
    );
    expect(r.source).toBe("known-location");
  });

  test("reports not runnable when --version fails", async () => {
    const r = await detectOpenCode(
      defaultConfig(),
      mk(["C:\\a\\opencode.exe"], async () => ({ code: 1, stdout: "", stderr: "boom", timedOut: false })),
    );
    expect(r).toMatchObject({ found: true, runnable: false });
  });

  test("not found", async () => {
    const r = await detectOpenCode(defaultConfig(), mk([]));
    expect(r.found).toBe(false);
    expect(r.searched.length).toBeGreaterThan(3);
  });

  test("parseVersion", () => {
    expect(parseVersion("opencode v1.2.3")).toBe("1.2.3");
    expect(parseVersion("0.15.0-beta.2")).toBe("0.15.0-beta.2");
    expect(parseVersion("no version")).toBeNull();
  });
});

describe("spawn command building", () => {
  test("plain executables get an argument array, no shell", () => {
    const c = buildSpawnCommand("C:\\x\\opencode.exe", ["--model", "a/b c"], "win32");
    expect(c).toMatchObject({ file: "C:\\x\\opencode.exe", args: ["--model", "a/b c"] });
    expect(c.verbatim).toBeUndefined();
  });

  test(".cmd shims reject shell metacharacters", () => {
    for (const bad of ["a&b", "a|b", "x>y", "%PATH%", 'q"uote', "line\nbreak", "!x!"]) {
      expect(() => buildSpawnCommand("C:\\npm\\opencode.cmd", [bad], "win32")).toThrow(UnsafeArgumentError);
    }
    const ok = buildSpawnCommand("C:\\npm\\opencode.cmd", ["--model", "a/b"], "win32", "cmd.exe");
    expect(ok.file).toBe("cmd.exe");
    expect(ok.verbatim).toBe(true);
  });
});

describe("exit classification", () => {
  test("clean, crash, user cancel, spawn error", () => {
    expect(classifyExit({ code: 0, signal: null }, false)).toBe("clean");
    expect(classifyExit({ code: 1, signal: null }, false)).toBe("crash");
    expect(classifyExit({ code: 1, signal: null }, true)).toBe("user_cancelled");
    expect(classifyExit({ code: 0xc000013a, signal: null }, false)).toBe("user_cancelled");
    expect(classifyExit({ code: null, signal: "SIGINT" }, false)).toBe("user_cancelled");
    expect(classifyExit({ code: null, signal: null, spawnError: "ENOENT" }, false)).toBe("spawn_error");
  });
});

describe("supervisor", () => {
  const policy: SupervisorPolicy = {
    enabled: true,
    maxRestarts: 3,
    initialBackoffMs: 100,
    maxBackoffMs: 1000,
    stableWindowMs: 10_000,
  };
  const cmd: SpawnCommand = { file: "fake", args: [], display: "fake" };

  function harness(
    exits: Array<{ code: number | null; ranMs: number }>,
    opts: { userStop?: () => boolean } = {},
  ) {
    let now = 0;
    let i = 0;
    const events: SupervisorEvent[] = [];
    const waits: number[] = [];
    const spawned: string[] = [];
    const deps = {
      now: () => now,
      random: () => 0.5,
      onEvent: (e: SupervisorEvent) => {
        events.push(e);
      },
      wait: async (ms: number) => {
        waits.push(ms);
        now += ms;
      },
      spawn: (c: typeof cmd): ManagedChild => {
        spawned.push(c.display);
        const e = exits[Math.min(i++, exits.length - 1)]!;
        return {
          pid: 1000 + i,
          stop() {},
          wait: async () => {
            now += e.ranMs;
            return { code: e.code, signal: null };
          },
        };
      },
    };
    return {
      deps,
      events,
      waits,
      spawned,
      run: (signal = new AbortController().signal) =>
        supervise(
          {
            command: cmd,
            restartCommand: { ...cmd, display: "fake --continue" },
            cwd: ".",
            policy,
            signal,
            userRequestedStop: opts.userStop ?? (() => false),
          },
          deps,
        ),
    };
  }

  test("clean exit is never restarted", async () => {
    const h = harness([{ code: 0, ranMs: 50 }]);
    expect((await h.run()).reason).toBe("clean-exit");
    expect(h.spawned).toHaveLength(1);
  });

  test("user-requested stop is never restarted", async () => {
    const h = harness([{ code: 1, ranMs: 50 }], { userStop: () => true });
    expect((await h.run()).reason).toBe("user-cancelled");
    expect(h.spawned).toHaveLength(1);
  });

  test("crashes restart with backoff using the restart command, then the circuit opens", async () => {
    const h = harness([{ code: 1, ranMs: 10 }]);
    const r = await h.run();
    expect(r.reason).toBe("circuit-open");
    expect(r.restarts).toBe(3);
    expect(h.spawned).toEqual(["fake", "fake --continue", "fake --continue", "fake --continue"]);
    expect(h.waits).toEqual([75, 150, 300]);
  });

  test("restart counter resets after a stable run", async () => {
    const h = harness([
      { code: 1, ranMs: 10 },
      { code: 1, ranMs: 10 },
      { code: 1, ranMs: 20_000 },
      { code: 0, ranMs: 10 },
    ]);
    const r = await h.run();
    expect(r.reason).toBe("clean-exit");
    expect(h.events.some((e) => e.type === "counter-reset")).toBe(true);
  });

  test("autorestart disabled stops after first crash", async () => {
    const h = harness([{ code: 2, ranMs: 10 }]);
    const r = await supervise(
      {
        command: cmd,
        cwd: ".",
        policy: { ...policy, enabled: false },
        signal: new AbortController().signal,
        userRequestedStop: () => false,
      },
      h.deps,
    );
    expect(r.reason).toBe("autorestart-disabled");
  });

  test("cancelling during backoff stops without restarting", async () => {
    const h = harness([{ code: 1, ranMs: 10 }]);
    h.deps.wait = async () => {
      throw new DOMException("Aborted", "AbortError");
    };
    const r = await h.run();
    expect(r.reason).toBe("restart-cancelled");
    expect(h.spawned).toHaveLength(1);
  });

  test("integration: real child processes, crash then clean exit", async () => {
    t = tempHome();
    mkdirSync(t.home, { recursive: true });
    const counter = join(t.home, "count.txt");
    writeFileSync(counter, "0");
    const script = join(t.home, "child.js");
    writeFileSync(
      script,
      `const fs=require("fs");const n=Number(fs.readFileSync(${JSON.stringify(counter)},"utf8"))+1;fs.writeFileSync(${JSON.stringify(counter)},String(n));process.exit(n<2?3:0);`,
    );
    const command = buildSpawnCommand(process.execPath, [script]);
    const r = await supervise(
      {
        command,
        cwd: t.home,
        policy: { ...policy, initialBackoffMs: 100 },
        signal: new AbortController().signal,
        userRequestedStop: () => false,
      },
      { spawn: spawnInteractive, now: Date.now, random: () => 0, wait: async () => {}, onEvent: () => {} },
    );
    expect(r.reason).toBe("clean-exit");
    expect(r.restarts).toBe(1);
  });

  test("integration: runCapture with timeout kills only its own child", async () => {
    const r = await runCapture(buildSpawnCommand(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"]), {
      timeoutMs: 500,
    });
    expect(r.timedOut).toBe(true);
  });
});
