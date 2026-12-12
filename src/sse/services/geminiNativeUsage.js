import { saveRequestUsage } from "@/lib/usageDb.js";
import { extractUsage, mergeUsage } from "open-sse/utils/usageTracking.js";

// Buffer at most one bounded SSE frame for accounting; audio bytes are passed
// through unchanged, without a tee that could outpace a slow client.
const MAX_FRAME_CHARS = 16 * 1024 * 1024;

export function accountGeminiNativeUsage(response, entry) {
  if (!response.body) return null;
  let usage = null;
  let failed = false;
  function observe(event) {
    if (event?.error) failed = true;
    usage = mergeUsage(usage, extractUsage(event));
  }
  async function record() {
    if (!failed) await saveRequestUsage({ ...entry, tokens: usage });
  }

  const sse = response.headers.get("content-type")?.toLowerCase().includes("text/event-stream");
  const decoder = new TextDecoder();
  let pending = "";
  let oversized = false;
  function feedSse(text) {
    // Only rescan the final three characters of the previous chunk: they may
    // be the beginning of a CRLF-delimited frame boundary.
    const delimiter = /(?:\r?\n){2}/g;
    delimiter.lastIndex = Math.max(0, pending.length - 3);
    pending += text;
    let start = 0;
    for (const boundary of pending.matchAll(delimiter)) {
      if (!oversized && boundary.index - start <= MAX_FRAME_CHARS) readFrame(pending.slice(start, boundary.index));
      start = boundary.index + boundary[0].length;
      oversized = false;
    }
    pending = pending.slice(start);
    if (pending.length > MAX_FRAME_CHARS) {
      oversized = true;
      pending = pending.slice(-3); // retain a possible split CRLF delimiter
    }
  }
  function readFrame(frame) {
    const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") return;
    try { observe(JSON.parse(data)); } catch { /* Forward malformed frames unchanged. */ }
  }
  function feedJson(text) {
    if (oversized) return;
    if (pending.length + text.length > MAX_FRAME_CHARS) {
      pending = "";
      oversized = true;
    } else {
      pending += text;
    }
  }
  const feed = sse ? feedSse : feedJson;
  return response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      feed(decoder.decode(chunk, { stream: true }));
      controller.enqueue(chunk);
    },
    async flush() {
      feed(decoder.decode());
      if (!oversized) {
        if (sse) readFrame(pending);
        else {
          try {
            const body = JSON.parse(pending);
            for (const event of Array.isArray(body) ? body : [body]) observe(event);
          } catch { /* Forward malformed JSON unchanged; do not invent usage. */ }
        }
      }
      await record();
    },
  }));
}
