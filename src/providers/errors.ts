import { redactText } from "../core/redact.ts";
import { parseRetryAfter } from "../recovery/retry-policy.ts";
import type { ProviderError, ProviderErrorKind, ProviderStatus } from "./types.ts";

export class ProviderHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly headers: Headers,
    public readonly body: string,
    public readonly url: string,
  ) {
    super(`HTTP ${status} from ${redactText(url)}`);
    this.name = "ProviderHttpError";
  }
}

const POLICY_HINT = /content.?policy|safety|moderation|flagged/i;
const BILLING_HINT = /billing|insufficient.?(credit|funds|quota)|payment|credit balance/i;

export function classifyProviderError(error: unknown, now: number = Date.now()): ProviderError {
  if (error instanceof ProviderHttpError) {
    const s = error.status;
    const retryAfterMs = parseRetryAfter(error.headers.get("retry-after"), now);
    const body = redactText(error.body.slice(0, 300));
    const make = (kind: ProviderErrorKind, retryable: boolean, msg: string): ProviderError => ({
      kind,
      retryable,
      status: s,
      retryAfterMs: retryable ? retryAfterMs : null,
      message: msg,
    });
    if (s === 429) {
      // Some providers return 429 for exhausted credit; that is not transient.
      if (BILLING_HINT.test(body)) return make("billing", false, "Quota or credit exhausted (HTTP 429)");
      return make("rate_limited", true, "Rate limited by provider (HTTP 429)");
    }
    if (s === 401) return make("authentication", false, "Authentication failed or expired (HTTP 401)");
    if (s === 402) return make("billing", false, "Payment or credit required (HTTP 402)");
    if (s === 403) {
      if (POLICY_HINT.test(body))
        return make("policy", false, "Request refused by provider policy (HTTP 403)");
      return make("permission", false, "Permission denied (HTTP 403)");
    }
    if (s === 404) return make("not_found", false, "Endpoint or model not found (HTTP 404)");
    if (s === 400 || s === 422) {
      if (POLICY_HINT.test(body))
        return make("policy", false, `Request refused by provider policy (HTTP ${s})`);
      return make("bad_request", false, `Bad request (HTTP ${s})`);
    }
    if (s === 408) return make("timeout", true, "Provider request timeout (HTTP 408)");
    if (s === 529 || s === 503) return make("server", true, `Provider overloaded or unavailable (HTTP ${s})`);
    if (s >= 500) return make("server", true, `Provider server error (HTTP ${s})`);
    return make("unknown", false, `Unexpected HTTP ${s}`);
  }

  const err = error as { name?: string; code?: string; message?: string } | null;
  const name = err?.name ?? "";
  const code = String(err?.code ?? "");
  const msg = redactText(String(err?.message ?? error));
  const base = { status: null, retryAfterMs: null };
  if (name === "TimeoutError" || name === "AbortError" || /timed? ?out/i.test(msg) || code === "ETIMEDOUT") {
    return { ...base, kind: "timeout", retryable: true, message: "Request timed out" };
  }
  if (
    ["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME"].includes(code) ||
    /getaddrinfo|dns|could not resolve/i.test(msg)
  ) {
    return { ...base, kind: "dns", retryable: true, message: `DNS lookup failed: ${msg}` };
  }
  if (
    [
      "ECONNREFUSED",
      "ECONNRESET",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "EPIPE",
      "ConnectionRefused",
      "ConnectionClosed",
      "FailedToOpenSocket",
    ].includes(code) ||
    /socket|network|connect|certificate|tls|ssl/i.test(msg)
  ) {
    return { ...base, kind: "network", retryable: true, message: `Network error: ${msg}` };
  }
  return { ...base, kind: "unknown", retryable: false, message: msg || "Unknown error" };
}

export function statusFromError(e: ProviderError): ProviderStatus {
  switch (e.kind) {
    case "rate_limited":
      return "rate_limited";
    case "authentication":
    case "permission":
      return "authentication_required";
    case "network":
    case "dns":
    case "timeout":
      return "network_error";
    default:
      return "unknown";
  }
}
