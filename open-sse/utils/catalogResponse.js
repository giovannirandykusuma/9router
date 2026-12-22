export const MAX_CATALOG_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_NORMALIZED_CATALOG_BYTES = 1024 * 1024;

export class CatalogResponseTooLarge extends RangeError {}

// Fetch exposes decoded chunks, so compressed responses cannot bypass the limit.
export async function readCatalogText(response) {
  if (!response.body) return "";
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

export function fitsCatalogSnapshot({ models, metadata, routable }) {
  const spend = createCatalogBudget();
  return spend(models) && spend(metadata) && spend(routable);
}
