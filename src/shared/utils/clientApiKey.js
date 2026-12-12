// Shared by middleware and inference handlers. A request can advertise its
// key more than once, but must not authorize as one key and meter as another.
const resolved = new WeakMap();

export function resolveClientApiKey(request) {
  if (!request?.headers?.get) return { apiKey: null, conflict: false };
  if (resolved.has(request)) return resolved.get(request);

  const auth = (request.headers.get("authorization") || "").split(",")
    .map((value) => value.trim().match(/^Bearer\s+(.+)$/i)?.[1]);
  const apiKeyHeader = (request.headers.get("x-api-key") || "").split(",");
  const googleHeader = (request.headers.get("x-goog-api-key") || "").split(",");
  let query = [];
  try {
    query = (request.nextUrl?.searchParams || new URL(request.url).searchParams).getAll("key");
  } catch { /* Request fixtures without a URL cannot have a query key. */ }

  const keys = new Set([...auth, ...apiKeyHeader, ...googleHeader, ...query].map((value) => value?.trim()).filter(Boolean));
  const result = { apiKey: keys.size === 1 ? keys.values().next().value : null, conflict: keys.size > 1 };
  resolved.set(request, result);
  return result;
}

export function extractClientApiKey(request) {
  return resolveClientApiKey(request).apiKey;
}

export function conflictingClientApiKeysResponse() {
  return Response.json({ error: { message: "Conflicting API key credentials", code: "conflicting_api_keys" } }, {
    status: 400, headers: { "Access-Control-Allow-Origin": "*" },
  });
}
