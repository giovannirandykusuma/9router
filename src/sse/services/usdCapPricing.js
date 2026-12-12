import { getPricingForModel, hasKnownTokenPricing } from "@/lib/db/repos/pricingRepo.js";
import { usageWriteUnavailable } from "./requiredUsage.js";

export async function resolveUsdCapPricing(access, provider, model) {
  if (access?.limit?.type !== "usd") return {};
  let pricing;
  try {
    pricing = await getPricingForModel(provider, model, { exactForNodes: true });
  } catch (error) {
    console.error("Could not resolve pricing for a USD-capped request:", error);
    return { denied: usageWriteUnavailable() };
  }
  if (!hasKnownTokenPricing(pricing)) {
    return { denied: Response.json({ error: {
      type: "permission_error", code: "model_pricing_unavailable",
      message: "This model has no known pricing; the API key's USD limit cannot be enforced.",
    } }, { status: 403, headers: { "Access-Control-Allow-Origin": "*", "x-should-retry": "false" } }) };
  }
  // Use the dispatch-time quote for the debit even if the price is edited or
  // pricing storage is temporarily unavailable when the provider responds.
  return { pricingSnapshot: structuredClone(pricing) };
}
