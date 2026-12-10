export interface BackoffPolicy {
  initialBackoffMs: number;
  maxBackoffMs: number;
}

/**
 * Exponential backoff with "equal jitter": half the delay is fixed, half is random.
 * attempt is 1-based. `random` returns a value in [0, 1).
 */
export function computeBackoff(
  attempt: number,
  policy: BackoffPolicy,
  random: () => number = Math.random,
): number {
  const n = Math.max(1, Math.floor(attempt));
  const exp = Math.min(policy.maxBackoffMs, policy.initialBackoffMs * 2 ** (n - 1));
  const half = exp / 2;
  return Math.round(half + half * Math.min(Math.max(random(), 0), 0.999999));
}

/**
 * Parse an HTTP Retry-After header (delta-seconds or HTTP-date) into milliseconds.
 * Returns null when absent or unparseable.
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - now);
}

/** Opens after `threshold` failures inside `windowMs`; stays open until reset. */
export class CircuitBreaker {
  private failures: number[] = [];
  private opened = false;

  constructor(
    private readonly threshold: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  recordFailure(): void {
    const t = this.now();
    this.failures = this.failures.filter((f) => t - f <= this.windowMs);
    this.failures.push(t);
    if (this.failures.length >= this.threshold) this.opened = true;
  }

  recordSuccess(): void {
    this.failures = [];
  }

  get isOpen(): boolean {
    return this.opened;
  }

  get recentFailures(): number {
    return this.failures.length;
  }

  reset(): void {
    this.failures = [];
    this.opened = false;
  }
}

/** Sleep that rejects with an AbortError when the signal fires. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
