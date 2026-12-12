import { saveRequestUsage } from "@/lib/usageDb.js";

// Keep failed debits in this process so a capped key cannot dispatch past a
// failed write. Retrying a debit is single-flight across requests for that key.
const pending = globalThis._requiredUsageDebits ??= new Map();

export function usageWriteUnavailable() {
  return Response.json({ error: {
    type: "server_error", code: "usage_metering_unavailable",
    message: "The usage debit could not be saved. Capped requests are blocked until accounting recovers.",
  } }, { status: 503, headers: { "Access-Control-Allow-Origin": "*", "x-should-retry": "false" } });
}

function write(items, debit) {
  debit.writing ??= (async () => {
    try {
      if (!await saveRequestUsage(debit.entry, { requireDurable: true })) return false;
      items.delete(debit);
      if (!items.size) pending.delete(debit.entry.apiKey);
      return true;
    } finally {
      debit.writing = null;
    }
  })();
  return debit.writing;
}

export async function recordRequiredUsage(entry) {
  const items = pending.get(entry.apiKey) ?? new Set();
  pending.set(entry.apiKey, items);
  const debit = { entry: { distinctRequest: true, ...entry, timestamp: new Date().toISOString() }, writing: null };
  items.add(debit);
  return write(items, debit);
}

export async function recoverRequiredUsage(apiKey) {
  const items = pending.get(apiKey);
  if (!items) return true;
  const results = await Promise.all([...items].map((debit) => write(items, debit)));
  return results.every(Boolean) && !pending.has(apiKey);
}
