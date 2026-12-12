import { saveRequestUsage } from "@/lib/usageDb.js";
import { checkKeyLimits } from "./keyAccess.js";

export function unmeteredLimitResponse(access, service, { usd = false } = {}) {
  if (access?.denied) return access.denied;
  if (!access?.limit || (access.limit.type === "usd" && usd)) return null;
  return Response.json({ error: {
    type: "permission_error", code: "usage_metering_unavailable",
    message: `This API key has a ${access.limit.type === "tokens" ? "token" : "USD"} limit, but ${service} cannot meter that limit.`,
  } }, { status: 403, headers: { "Access-Control-Allow-Origin": "*", "x-should-retry": "false" } });
}

// A zero in the catalog may be a free tier or a placeholder for variable billing.
export function hasFlatWebPrice(config) {
  return Number.isFinite(config?.costPerQuery) && config.costPerQuery > 0;
}

export function recordPaidUsage(access, entry) {
  if (!access?.apiKey || access.limit) return;
  void Promise.resolve().then(() => saveRequestUsage({
    apiKey: access.apiKey, status: "success", distinctRequest: true, ...entry,
  })).catch((error) => console.error("Failed to save paid usage:", error));
}

// A capped flat-rate query needs a durable, acknowledged debit before the
// provider can bill it. A failed attempt may still be billable; don't refund it.
export async function reserveWebUsage(access, { provider, model, endpoint, connectionId, cost }) {
  if (!access?.limit) return null;
  try {
    const saved = await saveRequestUsage({
      apiKey: access.apiKey, provider, model, endpoint, connectionId, measuredCostUsd: cost,
      status: "attempt", distinctRequest: true, meta: { queries: 1 },
    }, { usdLimit: access.limit });
    if (saved === true) return null;
    if (saved === "quota_exceeded") {
      return await checkKeyLimits({ key: access.apiKey, name: access.keyName, limit: access.limit })
        ?? Response.json({ error: { code: "quota_exceeded", message: "This API key reached its USD limit." } }, { status: 429 });
    }
  } catch (err) {
    console.error("Could not check paid web usage:", err?.message);
  }
  return Response.json({ error: {
    type: "server_error", code: "usage_metering_unavailable",
    message: "The usage debit could not be saved. No upstream request was sent.",
  } }, { status: 503, headers: { "Access-Control-Allow-Origin": "*", "x-should-retry": "false" } });
}
