import type { AppConfig } from "../core/config.ts";
import type { ProviderHealth } from "./types.ts";

export interface ModelRef {
  provider: string;
  model: string;
}

export function parseModelRef(ref: string): ModelRef | null {
  const i = ref.indexOf("/");
  if (i <= 0 || i === ref.length - 1) return null;
  return { provider: ref.slice(0, i), model: ref.slice(i + 1) };
}

export const formatModelRef = (r: ModelRef) => `${r.provider}/${r.model}`;

export type FallbackPlan =
  | { action: "none"; reason: string }
  | { action: "switch"; target: ModelRef; crossProvider: boolean; warnings: string[] };

const UNUSABLE = new Set(["rate_limited", "authentication_required", "network_error", "unsupported"]);

/**
 * Choose the next user-configured fallback model. Only entries from `providers.fallbackOrder` are considered.
 * Switching to a different provider additionally requires `allowCrossProviderFallback: true`; the caller must
 * still show the warnings and obtain confirmation before acting.
 */
export function planFallback(
  config: AppConfig,
  current: ModelRef | null,
  health: Map<string, ProviderHealth>,
): FallbackPlan {
  const order = config.providers.fallbackOrder.map(parseModelRef).filter((r): r is ModelRef => r !== null);
  if (order.length === 0)
    return {
      action: "none",
      reason: "No fallback models are configured (providers.fallbackOrder is empty).",
    };
  let skippedCross = false;
  for (const candidate of order) {
    if (current && candidate.provider === current.provider && candidate.model === current.model) continue;
    const cross = current !== null && candidate.provider !== current.provider;
    if (cross && !config.providers.allowCrossProviderFallback) {
      skippedCross = true;
      continue;
    }
    const h = health.get(candidate.provider);
    if (h && UNUSABLE.has(h.status)) continue;
    const warnings = [
      "Context window, tool support, pricing and model behaviour may differ from the current model.",
    ];
    if (cross) {
      warnings.unshift(
        `Your prompts and code context will be sent to a different provider (${candidate.provider} instead of ${current?.provider}).`,
      );
    }
    return { action: "switch", target: candidate, crossProvider: cross, warnings };
  }
  return {
    action: "none",
    reason: skippedCross
      ? "Only cross-provider fallbacks are configured, and cross-provider fallback is disabled (providers.allowCrossProviderFallback=false)."
      : "No configured fallback model is currently usable.",
  };
}
