import { homedir } from "node:os";

const REDACTED = "[REDACTED]";

const VALUE_PATTERNS: Array<[RegExp, string]> = [
  // Authorization-style headers / key=value pairs
  [/\b(authorization|proxy-authorization)\s*[:=]\s*(bearer|basic|token)?\s*[^\s,;"']+/gi, `$1: ${REDACTED}`],
  [/\b(x-api-key|x-goog-api-key|api-key|cookie|set-cookie)\s*[:=]\s*[^\s,;"']+/gi, `$1: ${REDACTED}`],
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/g, `Bearer ${REDACTED}`],
  // Query-string secrets
  [
    /([?&](?:key|api_key|apikey|api-key|token|access_token|refresh_token|secret|client_secret|password|sig|signature)=)[^&\s#"']+/gi,
    `$1${REDACTED}`,
  ],
  // Env-style assignments of sensitive variables
  [
    /\b([A-Z0-9_]*(?:API_KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|CREDENTIALS?)[A-Z0-9_]*)=("[^"]*"|'[^']*'|\S+)/g,
    `$1=${REDACTED}`,
  ],
  // URL userinfo (proxy credentials)
  [/(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, `$1${REDACTED}@`],
  // Well-known token formats
  [/\bsk-(?:ant-|or-|proj-)?[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, REDACTED],
];

const SENSITIVE_KEY =
  /^(api[-_]?key|apikey|token|access[-_]?token|refresh[-_]?token|id[-_]?token|secret|client[-_]?secret|password|passwd|cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-goog-api-key|credentials?|private[-_]?key)$/i;
const SENSITIVE_KEY_SUFFIX = /(_key|_token|_secret|_password|apikey|ApiKey|Token|Secret|Password)$/;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key) || SENSITIVE_KEY_SUFFIX.test(key);
}

/** Redact secrets from free text. Idempotent. */
export function redactText(input: string): string {
  let out = input;
  for (const [re, replacement] of VALUE_PATTERNS) out = out.replace(re, replacement);
  return out;
}

/** Deep-redact an arbitrary value: sensitive keys are replaced and strings are scrubbed. */
export function redactValue<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === "string") return redactText(value) as T;
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value as object)) return "[Circular]" as T;
  seen.add(value as object);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, seen)) as T;
  if (value instanceof Error) {
    return { name: value.name, message: redactText(value.message) } as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(k) && v !== null && v !== undefined && v !== "") out[k] = REDACTED;
    else out[k] = redactValue(v, seen);
  }
  return out as T;
}

/** Replace the user's home directory and username with placeholders for exported reports. */
export function redactPaths(
  input: string,
  home = homedir(),
  username = process.env.USERNAME ?? process.env.USER,
): string {
  let out = input;
  if (home) {
    const variants = new Set([home, home.replace(/\\/g, "/"), home.replace(/\\/g, "\\\\")]);
    for (const v of variants) out = out.split(v).join("%USERPROFILE%");
  }
  if (username && username.length >= 3) {
    out = out.replace(new RegExp(`\\b${escapeRegExp(username)}\\b`, "gi"), "<user>");
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
