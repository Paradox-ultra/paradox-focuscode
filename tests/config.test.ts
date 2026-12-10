import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ConfigError,
  defaultConfig,
  diffObjects,
  loadConfig,
  migrateConfig,
  parseConfig,
  saveConfig,
  setPath,
} from "../src/core/config.ts";
import { ensureDir, stripJsonComments } from "../src/core/fs.ts";
import { tempHome } from "./helpers.ts";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

describe("config", () => {
  test("defaults are safe", () => {
    const c = defaultConfig();
    expect(c.version).toBe(1);
    expect(c.providers.allowCrossProviderFallback).toBe(false);
    expect(c.privacy.telemetryEnabled).toBe(false);
    expect(c.privacy.storePromptContent).toBe(false);
    expect(c.supervisor.maxRestarts).toBe(3);
  });

  test("rejects unknown keys and invalid values", () => {
    expect(() => parseConfig({ version: 1, bogus: true })).toThrow(ConfigError);
    expect(() => parseConfig({ version: 1, supervisor: { maxRestarts: -1 } })).toThrow(ConfigError);
    expect(() => parseConfig({ version: 1, providers: { fallbackOrder: ["no-slash"] } })).toThrow(
      ConfigError,
    );
    expect(() => parseConfig({ version: 1, privacy: { telemetryEnabled: true } })).toThrow(ConfigError);
    expect(() =>
      parseConfig({ version: 1, supervisor: { initialBackoffMs: 5000, maxBackoffMs: 1000 } }),
    ).toThrow(ConfigError);
  });

  test("custom providers must use https except localhost", () => {
    const base = { id: "local", displayName: "Local" };
    expect(() =>
      parseConfig({ version: 1, providers: { custom: [{ ...base, baseUrl: "http://example.com/v1" }] } }),
    ).toThrow();
    expect(
      parseConfig({ version: 1, providers: { custom: [{ ...base, baseUrl: "http://localhost:11434/v1" }] } })
        .providers.custom,
    ).toHaveLength(1);
  });

  test("migrates unversioned v0 config", () => {
    const m = migrateConfig({ executablePath: "C:\\oc.exe" }) as Record<string, unknown>;
    expect(m.version).toBe(1);
    expect(parseConfig(m).opencode.executablePath).toBe("C:\\oc.exe");
  });

  test("refuses newer config versions", () => {
    expect(() => parseConfig({ version: 99 })).toThrow(/newer/);
  });

  test("load returns defaults when missing; save is atomic and backs up", () => {
    t = tempHome();
    expect(loadConfig(t.paths)).toEqual(defaultConfig());
    expect(saveConfig(t.paths, defaultConfig())).toBeNull();
    const next = parseConfig(setPath(defaultConfig(), "supervisor.maxRestarts", 5));
    const backup = saveConfig(t.paths, next);
    expect(backup).not.toBeNull();
    expect(existsSync(backup!)).toBe(true);
    expect(loadConfig(t.paths).supervisor.maxRestarts).toBe(5);
    expect(readdirSync(t.paths.configDir).some((f) => f.includes(".tmp-"))).toBe(false);
  });

  test("setPath rejects unknown keys and prototype pollution", () => {
    expect(() => setPath(defaultConfig(), "nope.x", 1)).toThrow();
    expect(() => setPath(defaultConfig(), "__proto__.polluted", 1)).toThrow();
  });

  test("diffObjects shows changed leaves", () => {
    const d = diffObjects({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 3 } });
    expect(d).toEqual(["- b.c: 2", "+ b.c: 3"]);
  });

  test("invalid JSON produces a clear error", () => {
    t = tempHome();
    ensureDir(t.paths.configDir);
    writeFileSync(join(t.paths.configDir, "config.json"), "{ not json");
    expect(() => loadConfig(t.paths)).toThrow(/Invalid JSON/);
  });

  test("stripJsonComments keeps strings intact", () => {
    const text = '{ // c\n "url": "https://x//y", /* b */ "a": [1,2,], }';
    expect(JSON.parse(stripJsonComments(text))).toEqual({ url: "https://x//y", a: [1, 2] });
  });
});
