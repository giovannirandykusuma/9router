export const MAX_CATALOG_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_NORMALIZED_CATALOG_BYTES = 1024 * 1024;

export class CatalogResponseTooLarge extends RangeError {}

function checkContentLength(response, maxBytes) {
  if (Number(response.headers?.get?.("content-length")) > maxBytes) {
    void response.body?.cancel?.().catch(() => {});
    throw new CatalogResponseTooLarge("Provider catalog Content-Length exceeds the byte limit");
  }
}

function checkDecodedBytes(text, maxBytes) {
  if (Buffer.byteLength(text) > maxBytes) {
    throw new CatalogResponseTooLarge("Decoded provider catalog exceeds the byte limit");
  }
}

// Read a binary body, stopping (and cancelling the transfer) at the limit.
export async function readResponseBytes(response, maxBytes) {
  checkContentLength(response, maxBytes);
  const chunks = [];
  await readLimited(response, maxBytes, (chunk) => chunks.push(chunk));
  return Buffer.concat(chunks);
}

async function readLimited(response, maxBytes, onChunk) {
  const reader = response.body?.getReader();
  if (!reader) return;
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        // Cancel the decoded stream and its underlying transfer. Don't wait for
        // a potentially stalled transport before returning the failure.
        void reader.cancel().catch(() => {});
        throw new CatalogResponseTooLarge("Decoded provider response exceeds the byte limit");
      }
      onChunk(value);
    }
  } finally {
    reader.releaseLock();
  }
}

// Fetch exposes decoded chunks, so compressed responses cannot bypass the limit.
export async function readCatalogText(response, maxBytes = MAX_CATALOG_RESPONSE_BYTES) {
  checkContentLength(response, maxBytes);
  // Some adapters and mock responses only expose text()/json(). Native HTTP
  // responses use the streaming path, which stops reading at the limit.
  if (!response.body?.getReader) {
    const text = await response.text();
    checkDecodedBytes(text, maxBytes);
    return text;
  }
  const decoder = new TextDecoder();
  let text = "";
  await readLimited(response, maxBytes, (chunk) => { text += decoder.decode(chunk, { stream: true }); });
  return text + decoder.decode();
}

export async function readCatalogJson(response, maxBytes = MAX_CATALOG_RESPONSE_BYTES) {
  // Compatibility responses may expose both methods but no stream.
  if (!response.body?.getReader && typeof response.json === "function") {
    checkContentLength(response, maxBytes);
    const json = await response.json();
    checkDecodedBytes(JSON.stringify(json), maxBytes);
    return json;
  }
  return JSON.parse(await readCatalogText(response, maxBytes));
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

export function serializeCatalogSnapshot(snapshot, maxBytes = MAX_NORMALIZED_CATALOG_BYTES) {
  const serialized = JSON.stringify(snapshot);
  if (Buffer.byteLength(serialized) > maxBytes) {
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
