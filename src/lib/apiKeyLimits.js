// Single-process sliding-window RPM cap. Usage-based limits are handled by keyAccess.js.
import { getApiKeyByKey } from "@/lib/db/index.js";
import { errorResponse } from "open-sse/utils/error.js";

const RPM_WINDOW_MS = 60_000;
const KEY_CACHE_TTL_MS = 5_000;
const HTTP_TOO_MANY_REQUESTS = 429;
const state = globalThis._apiKeyRpmState ??= { keys: new Map(), hits: new Map() };

export function invalidateApiKeyLimitCache(apiKey) {
  if (apiKey) state.keys.delete(apiKey);
  else state.keys.clear();
}

async function getKeyRecord(apiKey) {
  const cached = state.keys.get(apiKey);
  if (cached && Date.now() - cached.ts < KEY_CACHE_TTL_MS) return cached.record;
  const record = await getApiKeyByKey(apiKey);
  state.keys.set(apiKey, { record, ts: Date.now() });
  return record;
}

function recentHits(apiKey, now = Date.now()) {
  const hits = (state.hits.get(apiKey) || []).filter((t) => now - t < RPM_WINDOW_MS);
  if (hits.length) state.hits.set(apiKey, hits);
  else state.hits.delete(apiKey);
  return hits;
}

export async function checkApiKeyLimits(apiKey) {
  if (!apiKey) return null;
  try {
    const record = await getKeyRecord(apiKey);
    if (!record?.rpmLimit) return null;

    const now = Date.now();
    const hits = recentHits(apiKey, now);
    if (record.rpmLimit && hits.length >= record.rpmLimit) {
      return {
        message: `API key rate limit exceeded (${record.rpmLimit} requests/minute).`,
        retryAfter: Math.max(1, Math.ceil((hits[0] + RPM_WINDOW_MS - now) / 1000)),
      };
    }
    hits.push(now);
    state.hits.set(apiKey, hits);
    return null;
  } catch (error) {
    // Fail-open: a limits bug must never take the gateway down
    console.warn("[apiKeyLimits] check failed:", error?.message);
    return null;
  }
}

/**
 * Handler helper: returns a 429 Response when a limit is hit, otherwise null.
 */
export async function enforceApiKeyLimits(apiKey) {
  const limited = await checkApiKeyLimits(apiKey);
  if (!limited) return null;
  const res = errorResponse(HTTP_TOO_MANY_REQUESTS, limited.message);
  res.headers.set("Retry-After", String(limited.retryAfter));
  return res;
}
