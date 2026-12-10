import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppPaths, resolveAppPaths } from "../src/core/paths.ts";

export function tempHome(): { home: string; paths: AppPaths; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "pfc-test-"));
  const paths = resolveAppPaths({ PARADOX_FOCUSCODE_HOME: home });
  return { home, paths, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}
