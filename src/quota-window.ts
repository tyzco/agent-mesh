import { isInCooldown } from "./router.js";
import { getQuotaForAgent } from "./store.js";
import type { GlobalConfig, WindowPrediction } from "./types.js";

/**
 * Predicts 5-hour rolling subscription window usage for every enabled agent
 * (since vendor subscriptions rarely expose remaining-quota APIs) and recommends
 * the healthiest fallback agent whenever an agent crosses 80% or enters cooldown.
 */
export function computeWindowPredictions(
  config: GlobalConfig,
  nowMs = Date.now(),
): WindowPrediction[] {
  const fiveHoursAgo = nowMs - 5 * 60 * 60_000;

  const raw = config.agents
    .filter((a) => a.enabled)
    .map((agent) => {
      const quota = getQuotaForAgent(config, agent.id);
      const windowCount = (quota.recentTimestamps ?? []).filter((ts) => {
        const parsed = Date.parse(ts);
        return Number.isFinite(parsed) && parsed >= fiveHoursAgo;
      }).length;
      const windowLimit = Math.max(1, quota.windowLimit ?? 25);
      const coolingDown = isInCooldown(quota.cooldownUntil, nowMs);
      const usagePct = coolingDown
        ? 100
        : Math.min(100, Math.round((windowCount / windowLimit) * 100));

      const status: WindowPrediction["status"] =
        coolingDown || usagePct >= 95
          ? "exhausted"
          : usagePct >= 80
            ? "approaching"
            : "ok";

      return {
        agentId: agent.id,
        windowCount,
        windowLimit,
        usagePct,
        status,
      };
    });

  // Pick the healthiest lowest-usage candidate for proactive handoff suggestions
  const healthySorted = raw
    .filter((r) => r.status === "ok")
    .sort((a, b) => a.usagePct - b.usagePct || a.windowCount - b.windowCount);

  return raw.map((item) => {
    if (item.status === "ok") return item;
    const fallback = healthySorted.find((c) => c.agentId !== item.agentId);
    return {
      ...item,
      recommendedFallback: fallback?.agentId,
    };
  });
}
