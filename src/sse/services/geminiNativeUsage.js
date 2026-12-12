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

export function accountGeminiNativeUsage(response, entry, fallbackTokens = 0) {
  if (!response.body) return null;
  let usage = null;
  let recording;
  function record(interrupted) {
    recording ??= Promise.resolve(saveGeminiNativeUsage(entry, usage, fallbackTokens, interrupted));
    return recording;
  }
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
  const reader = response.body.getReader();
  let cancelled = false;
  return new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (cancelled) return;
        if (done) {
          feed(decoder.decode());
          if (await record(false) === false && fallbackTokens) throw new Error("Gemini usage debit could not be saved");
          if (!cancelled) controller.close();
        } else {
          for (let offset = 0; offset < value.length; offset += 16 * 1024) {
            feed(decoder.decode(value.subarray(offset, offset + 16 * 1024), { stream: true }));
          }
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
