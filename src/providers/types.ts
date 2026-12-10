export type ProviderStatus =
  | "available"
  | "rate_limited"
  | "authentication_required"
  | "network_error"
  | "unknown"
  | "unsupported";

export type ProviderErrorKind =
  | "rate_limited"
  | "authentication"
  | "permission"
  | "billing"
  | "policy"
  | "network"
  | "dns"
  | "timeout"
  | "server"
  | "not_found"
  | "bad_request"
  | "unknown";

export interface ProviderError {
  kind: ProviderErrorKind;
  /** Safe to retry automatically (with backoff / Retry-After). */
  retryable: boolean;
  status: number | null;
  retryAfterMs: number | null;
  message: string;
}

export interface ModelInfo {
  providerId: string;
  modelId: string;
  displayName: string;
  contextWindow: number | null;
  capabilities: string[];
  /** Where the metadata came from, e.g. "openrouter:/api/v1/models". */
  source: string;
}

export interface ProviderHealth {
  providerId: string;
  status: ProviderStatus;
  checkedAt: string;
  latencyMs: number | null;
  detail: string;
  retryAfterMs: number | null;
  hasCredential: boolean;
}

export interface UsageSnapshot {
  providerId: string;
  source: string;
  fetchedAt: string;
  unit: string;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  /** Only set when the provider reports it; never inferred. */
  resetAt: string | null;
  note: string | null;
}

export interface ProviderAdapter {
  id: string;
  displayName: string;
  hostnames: string[];
  credentialEnvVars: string[];
  hasCredential(): boolean;
  listModels(): Promise<ModelInfo[]>;
  checkConnectivity(): Promise<ProviderHealth>;
  getUsage?(): Promise<UsageSnapshot | null>;
  classifyError(error: unknown): ProviderError;
}
