import type { FetchLike } from "../providers/adapters.ts";
import { RELEASE_REPO, VERSION } from "../shared/constants.ts";

/**
 * Read-only update check against GitHub Releases. Never downloads or executes anything.
 * `verifyFile` compares a file the user downloaded themselves against the release's SHA256SUMS.txt.
 */

export interface ReleaseInfo {
  tag: string;
  version: string;
  url: string;
  publishedAt: string | null;
  assets: Array<{ name: string; url: string; size: number }>;
  checksums: Record<string, string>;
}

export interface UpdateCheckResult {
  current: string;
  latest: ReleaseInfo | null;
  updateAvailable: boolean;
  error: string | null;
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = "", pre] = v.replace(/^v/, "").split("-", 2);
    const nums = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
    return { nums: [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0], pre: pre ?? null };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = x.nums[i]! - y.nums[i]!;
    if (d !== 0) return Math.sign(d);
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
}

export function parseChecksums(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m) out[m[2]!.trim()] = m[1]!.toLowerCase();
  }
  return out;
}

export async function checkForUpdate(
  fetchFn: FetchLike,
  repo = RELEASE_REPO,
  current = VERSION,
): Promise<UpdateCheckResult> {
  try {
    const res = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "paradox-focuscode" },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404)
      return { current, latest: null, updateAvailable: false, error: "No published releases found." };
    if (!res.ok)
      return {
        current,
        latest: null,
        updateAvailable: false,
        error: `GitHub API returned HTTP ${res.status}`,
      };
    const json = (await res.json()) as {
      tag_name: string;
      html_url: string;
      published_at?: string;
      assets?: Array<{ name: string; browser_download_url: string; size: number }>;
    };
    const assets = (json.assets ?? []).map((a) => ({
      name: a.name,
      url: a.browser_download_url,
      size: a.size,
    }));
    let checksums: Record<string, string> = {};
    const sums = assets.find((a) => a.name === "SHA256SUMS.txt");
    if (sums?.url.startsWith(`https://github.com/${repo}/releases/download/`)) {
      const r = await fetchFn(sums!.url, {
        signal: AbortSignal.timeout(15_000),
        headers: { "User-Agent": "paradox-focuscode" },
      });
      if (r.ok) checksums = parseChecksums(await r.text());
    }
    const latest: ReleaseInfo = {
      tag: json.tag_name,
      version: json.tag_name.replace(/^v/, ""),
      url: json.html_url,
      publishedAt: json.published_at ?? null,
      assets,
      checksums,
    };
    return { current, latest, updateAvailable: compareSemver(latest.version, current) > 0, error: null };
  } catch (err) {
    return { current, latest: null, updateAvailable: false, error: (err as Error).message };
  }
}
