import { lookup } from "node:dns/promises";
import type { FetchLike } from "../providers/adapters.ts";
import { classifyProviderError } from "../providers/errors.ts";

/**
 * Connectivity diagnostics: DNS resolution and an unauthenticated HTTPS request per provider host.
 * No credentials, prompts, code or personal data are sent. Never changes network configuration.
 */

export interface HostCheck {
  host: string;
  dns: { ok: boolean; ms: number; addresses: string[]; error: string | null };
  https: { ok: boolean; ms: number | null; status: number | null; error: string | null };
  verdict: "reachable" | "dns_failure" | "connection_failure" | "timeout" | "skipped";
}

export interface ConnectivityReport {
  checkedAt: string;
  hosts: HostCheck[];
  /** local_network: nothing resolves/connects; provider_side: some reachable, some not; ok: all reachable. */
  assessment: "ok" | "local_network" | "provider_side" | "partial";
  proxy: ProxyInfo;
}

export interface ProxyInfo {
  env: Record<string, string>;
  winhttp: string | null;
}

export interface ConnectivityDeps {
  resolve: (host: string) => Promise<string[]>;
  fetch: FetchLike;
  now: () => number;
  timeoutMs: number;
}

export const defaultConnectivityDeps = (): ConnectivityDeps => ({
  resolve: async (host) => (await lookup(host, { all: true })).map((a) => a.address),
  fetch: (u, i) => fetch(u, i),
  now: () => performance.now(),
  timeoutMs: 10_000,
});

export async function checkHost(host: string, deps: ConnectivityDeps): Promise<HostCheck> {
  const t0 = deps.now();
  let addresses: string[] = [];
  try {
    addresses = await deps.resolve(host);
  } catch (err) {
    return {
      host,
      dns: { ok: false, ms: Math.round(deps.now() - t0), addresses: [], error: (err as Error).message },
      https: { ok: false, ms: null, status: null, error: "skipped (DNS failed)" },
      verdict: "dns_failure",
    };
  }
  const dnsMs = Math.round(deps.now() - t0);
  const t1 = deps.now();
  try {
    const res = await deps.fetch(`https://${host}/`, {
      method: "HEAD",
      signal: AbortSignal.timeout(deps.timeoutMs),
      redirect: "manual",
    });
    return {
      host,
      dns: { ok: true, ms: dnsMs, addresses, error: null },
      // Any HTTP response (even 404/401) proves DNS, TCP and TLS work end-to-end.
      https: { ok: true, ms: Math.round(deps.now() - t1), status: res.status, error: null },
      verdict: "reachable",
    };
  } catch (err) {
    const e = classifyProviderError(err);
    return {
      host,
      dns: { ok: true, ms: dnsMs, addresses, error: null },
      https: { ok: false, ms: Math.round(deps.now() - t1), status: null, error: e.message },
      verdict: e.kind === "timeout" ? "timeout" : "connection_failure",
    };
  }
}

export function assess(hosts: HostCheck[]): ConnectivityReport["assessment"] {
  const checked = hosts.filter((h) => h.verdict !== "skipped");
  if (checked.length === 0) return "partial";
  const ok = checked.filter((h) => h.verdict === "reachable").length;
  if (ok === checked.length) return "ok";
  if (ok === 0) return "local_network";
  return checked.length - ok === 1 ? "provider_side" : "partial";
}

export function readProxyEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "NO_PROXY",
    "no_proxy",
  ]) {
    const v = env[k];
    // Strip any credentials from proxy URLs before display.
    if (v) out[k] = v.replace(/\/\/[^/@\s]+@/, "//[REDACTED]@");
  }
  return out;
}

export async function runConnectivity(
  hosts: string[],
  deps: ConnectivityDeps,
  proxy: ProxyInfo,
): Promise<ConnectivityReport> {
  const results = await Promise.all([...new Set(hosts)].map((h) => checkHost(h, deps)));
  return { checkedAt: new Date().toISOString(), hosts: results, assessment: assess(results), proxy };
}
