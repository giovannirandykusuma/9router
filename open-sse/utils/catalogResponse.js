export const MAX_CATALOG_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_NORMALIZED_CATALOG_BYTES = 1024 * 1024;

export class CatalogResponseTooLarge extends RangeError {}

function checkContentLength(response) {
  if (Number(response.headers?.get?.("content-length")) > MAX_CATALOG_RESPONSE_BYTES) {
    void response.body?.cancel?.().catch(() => {});
    throw new CatalogResponseTooLarge("Provider catalog Content-Length exceeds the byte limit");
  }
}

function checkDecodedBytes(text) {
  if (Buffer.byteLength(text) > MAX_CATALOG_RESPONSE_BYTES) {
    throw new CatalogResponseTooLarge("Decoded provider catalog exceeds the byte limit");
  }
}

// Fetch exposes decoded chunks, so compressed responses cannot bypass the limit.
export async function readCatalogText(response) {
  checkContentLength(response);
  // Some adapters and mock responses only expose text()/json(). Native HTTP
  // responses use the streaming path, which stops reading at the limit.
  if (!response.body?.getReader) {
    const text = await response.text();
    checkDecodedBytes(text);
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_CATALOG_RESPONSE_BYTES) {
        // Cancel the decoded stream and its underlying transfer. Don't wait for
        // a potentially stalled transport before returning the failure.
        void reader.cancel().catch(() => {});
        throw new CatalogResponseTooLarge("Decoded provider catalog exceeds the byte limit");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function readCatalogJson(response) {
  // Compatibility responses may expose both methods but no stream.
  if (!response.body?.getReader && typeof response.json === "function") {
    checkContentLength(response);
    const json = await response.json();
    checkDecodedBytes(JSON.stringify(json));
    return json;
  }
  return JSON.parse(await readCatalogText(response));
}

export function createCatalogBudget() {
  let remaining = MAX_NORMALIZED_CATALOG_BYTES;
  return (entries) => {
    for (const entry of Array.isArray(entries) ? entries : entries == null ? [] : [entries]) {
      remaining -= Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (remaining < 0) return false;
    }
    return true;
  };
}

export function serializeCatalogSnapshot(snapshot) {
  const serialized = JSON.stringify(snapshot);
  if (Buffer.byteLength(serialized) > MAX_NORMALIZED_CATALOG_BYTES) {
    throw new CatalogResponseTooLarge("Normalized catalog exceeds the byte limit");
  }
  return serialized;
}

export function fitsCatalogSnapshot(snapshot) {
  try {
    serializeCatalogSnapshot(snapshot);
    return true;
  } catch (error) {
    if (error instanceof CatalogResponseTooLarge) return false;
    throw error;
  }
}
