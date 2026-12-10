import { describe, expect, test } from "bun:test";
import {
  abortableSleep,
  CircuitBreaker,
  computeBackoff,
  parseRetryAfter,
} from "../src/recovery/retry-policy.ts";

const policy = { initialBackoffMs: 1000, maxBackoffMs: 8000 };

describe("backoff", () => {
  test("grows exponentially and is capped", () => {
    const fixed = () => 0.999999;
    expect(computeBackoff(1, policy, fixed)).toBe(1000);
    expect(computeBackoff(2, policy, fixed)).toBe(2000);
    expect(computeBackoff(3, policy, fixed)).toBe(4000);
    expect(computeBackoff(10, policy, fixed)).toBe(8000);
  });

  test("jitter stays within [exp/2, exp]", () => {
    for (let i = 0; i < 200; i++) {
      const d = computeBackoff(3, policy);
      expect(d).toBeGreaterThanOrEqual(2000);
      expect(d).toBeLessThanOrEqual(4000);
    }
    expect(computeBackoff(3, policy, () => 0)).toBe(2000);
  });
});

describe("Retry-After", () => {
  test("parses seconds and HTTP dates", () => {
    expect(parseRetryAfter("30")).toBe(30_000);
    expect(parseRetryAfter("1.5")).toBe(1500);
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:00:10 GMT", now)).toBe(10_000);
    expect(parseRetryAfter("Thu, 01 Jan 2025 00:00:10 GMT", now)).toBe(0);
    expect(parseRetryAfter("garbage")).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });
});

describe("circuit breaker", () => {
  test("opens after threshold failures within window", () => {
    let now = 0;
    const cb = new CircuitBreaker(3, 1000, () => now);
    cb.recordFailure();
    now = 100;
    cb.recordFailure();
    expect(cb.isOpen).toBe(false);
    now = 200;
    cb.recordFailure();
    expect(cb.isOpen).toBe(true);
  });

  test("old failures fall out of the window", () => {
    let now = 0;
    const cb = new CircuitBreaker(2, 1000, () => now);
    cb.recordFailure();
    now = 5000;
    cb.recordFailure();
    expect(cb.isOpen).toBe(false);
  });
});

describe("abortableSleep", () => {
  test("rejects when aborted", async () => {
    const ac = new AbortController();
    const p = abortableSleep(10_000, ac.signal);
    ac.abort();
    await expect(p).rejects.toThrow();
  });
});
