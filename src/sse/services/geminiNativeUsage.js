import { recordRequiredUsage } from "./requiredUsage.js";
import { saveRequestUsage } from "@/lib/usageDb.js";
import { extractUsage, mergeUsage } from "open-sse/utils/usageTracking.js";

const MAX_METADATA = 16 * 1024;

// Recognize response-level JSON properties. Skip string contents (including
// inline audio) without retaining them; only capture a bounded usage object.
function usageScanner(observe) {
  let depth, root, inString, escaped, key, keyText, expectsKey, wantsValue, capture, captureDepth;
  function reset() {
    depth = 0; root = 0; inString = false; escaped = false;
    key = false; keyText = ""; expectsKey = false; wantsValue = false; capture = null; captureDepth = 0;
  }
  reset();
  function feed(text) {
    for (const c of text) {
      if (capture !== null) {
        capture += c;
        if (capture.length > MAX_METADATA) capture = null;
      }
      if (inString) {
        if (c === '"' && !escaped) {
          inString = false;
          if (key) wantsValue = keyText === "usageMetadata";
        } else if (key && keyText.length <= 13) keyText += c;
        escaped = !escaped && c === "\\";
        continue;
      }
      if (/\s/.test(c) || c === ":") continue;
      if (c === '"') {
        inString = true;
        key = depth === root && expectsKey;
        expectsKey = false;
        keyText = "";
      } else if (c === "{" || c === "[") {
        if (depth === 0) root = c === "[" ? 2 : 1;
        depth++;
        expectsKey = c === "{" && depth === root;
        if (c === "{" && wantsValue && depth === root + 1) {
          capture = "{";
          captureDepth = depth;
        }
      } else if (c === "}" || c === "]") {
        if (capture !== null && depth === captureDepth) {
          try { observe(JSON.parse(capture)); } catch { /* Malformed provider metadata. */ }
          capture = null;
        }
        depth = Math.max(0, depth - 1);
      } else if (c === "," && depth === root) {
        expectsKey = true;
      }
      wantsValue = false;
    }
  }
  return { reset, feed };
}

export function saveGeminiNativeUsage(entry, usage, fallbackTokens, interrupted) {
  const hasCount = [usage?.prompt_tokens, usage?.completion_tokens, usage?.total_tokens].some((count) => count > 0);
  if (!usage && !fallbackTokens) return;
  const estimated = fallbackTokens > 0 && !hasCount;
  const debit = { ...entry, distinctRequest: true, tokens: estimated ? { prompt_tokens: fallbackTokens } : usage,
    status: interrupted ? "interrupted" : entry.status,
    ...(estimated && { meta: { estimatedInputTokens: true } }),
  };
  return fallbackTokens ? recordRequiredUsage(debit) : saveRequestUsage(debit);
}

function observeGeminiUsage(response) {
  let usage = null;
  const scanner = usageScanner((usageMetadata) => {
    usage = mergeUsage(usage, extractUsage({ usageMetadata }));
  });
  const sse = response.headers.get("content-type")?.toLowerCase().includes("text/event-stream");
  const decoder = new TextDecoder();
  let prefix = "", dataLine = false;
  function feed(text) {
    if (!sse) { scanner.feed(text); return; }
    // Track SSE line prefixes without accumulating the line or frame payload.
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf("\n", start);
      const end = newline < 0 ? text.length : newline;
      if (prefix.length < 5) {
        const next = Math.min(end, start + 5 - prefix.length);
        prefix += text.slice(start, next);
        start = next;
        dataLine = prefix === "data:";
      }
      if (dataLine) scanner.feed(text.slice(start, end));
      if (newline < 0) break;
      if (!prefix || prefix === "\r") scanner.reset();
      else if (dataLine) scanner.feed("\n");
      prefix = ""; dataLine = false;
      start = end + 1;
    }
  }
  return {
    push(value) {
      for (let offset = 0; offset < value.length; offset += 16 * 1024) {
        feed(decoder.decode(value.subarray(offset, offset + 16 * 1024), { stream: true }));
      }
    },
    finish() { feed(decoder.decode()); },
    get usage() { return usage; },
  };
}

export function accountGeminiNativeUsage(response, entry) {
  if (!response.body) return null;
  const observer = observeGeminiUsage(response);
  let recording;
  function record(interrupted) {
    recording ??= Promise.resolve(saveGeminiNativeUsage(entry, observer.usage, 0, interrupted));
    return recording;
  }
  const reader = response.body.getReader();
  let cancelled = false;
  return new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (cancelled) return;
        if (done) {
          observer.finish();
          await record(false);
          if (!cancelled) controller.close();
        } else {
          observer.push(value);
          controller.enqueue(value);
        }
      } catch (error) {
        await record(true);
        if (!cancelled) controller.error(error);
      }
    },
    async cancel(reason) {
      cancelled = true;
      await Promise.all([record(true), reader.cancel(reason)]);
    },
  }, { highWaterMark: 0 });
}

const MAX_CAPPED_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_CAPPED_RESPONSE_CHUNKS = 8192;

// Paid TTS responses are withheld until the measured or fallback debit commits.
export async function bufferGeminiNativeUsage(response, entry, fallbackTokens, { signal, timeoutMs }) {
  const observer = observeGeminiUsage(response);
  const reader = response.body?.getReader();
  const chunks = [];
  let bytes = 0;
  let status = 0;
  const stop = (code) => {
    if (status) return;
    status = code;
    void reader?.cancel().catch(() => {});
  };
  const abort = () => stop(499);
  const timeout = setTimeout(() => stop(504), timeoutMs);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    while (reader && !status) {
      const { value, done } = await reader.read();
      if (done || status) break;
      bytes += value.byteLength;
      if (bytes > MAX_CAPPED_RESPONSE_BYTES || chunks.length >= MAX_CAPPED_RESPONSE_CHUNKS) {
        stop(502);
        break;
      }
      observer.push(value);
      chunks.push(value);
    }
    if (!status) observer.finish();
  } catch {
    stop(502);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
  if (!await saveGeminiNativeUsage(entry, observer.usage, fallbackTokens, Boolean(status))) return { status: 503 };
  if (status) return { status };
  return { body: reader ? new Blob(chunks) : null };
}
