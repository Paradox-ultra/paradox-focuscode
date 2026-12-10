import { describe, expect, test } from "bun:test";
import { redactPaths, redactText, redactValue } from "../src/core/redact.ts";

describe("redaction", () => {
  test("redacts common token formats", () => {
    const input = [
      "key sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "anthropic sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV",
      "google AIzaSyA1234567890abcdefghijklmnopqrstuv",
      "gh ghp_abcdefghijklmnopqrstuvwxyz0123",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    ].join("\n");
    const out = redactText(input);
    expect(out).not.toContain("sk-proj-abc");
    expect(out).not.toContain("sk-ant-api03");
    expect(out).not.toContain("AIzaSy");
    expect(out).not.toContain("ghp_");
    expect(out).not.toContain("eyJhbGci");
  });

  test("redacts headers, bearer tokens, query strings, env assignments and URL userinfo", () => {
    const out = redactText(
      "Authorization: Bearer abc.def.ghi x-api-key: s3cr3t https://x.test/v1?key=SECRET123&ok=1 OPENAI_API_KEY=hunter2 http://user:pass@proxy:8080",
    );
    expect(out).not.toContain("abc.def.ghi");
    expect(out).not.toContain("s3cr3t");
    expect(out).not.toContain("SECRET123");
    expect(out).toContain("ok=1");
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("user:pass");
  });

  test("deep-redacts sensitive keys but keeps harmless ones", () => {
    const out = redactValue({
      apiKey: "x",
      nested: { token: "y", author: "me" },
      headers: { Authorization: "z" },
      list: ["sk-or-v1-aaaaaaaaaaaaaaaaaaaa"],
    });
    expect(out).toEqual({
      apiKey: "[REDACTED]",
      nested: { token: "[REDACTED]", author: "me" },
      headers: { Authorization: "[REDACTED]" },
      list: ["[REDACTED]"],
    });
  });

  test("redaction is idempotent", () => {
    const once = redactText("Authorization: Bearer abcdef123456");
    expect(redactText(once)).toBe(once);
  });

  test("redactPaths replaces home directory and username", () => {
    expect(redactPaths("C:\\Users\\alice\\proj and alice", "C:\\Users\\alice", "alice")).toBe(
      "%USERPROFILE%\\proj and <user>",
    );
  });
});
