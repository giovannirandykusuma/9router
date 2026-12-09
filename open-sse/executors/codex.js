import { setTimeout as delay } from "node:timers/promises";
import { BaseExecutor } from "./base.js";
import { CODEX_DEFAULT_INSTRUCTIONS } from "../config/codexInstructions.js";
import { PROVIDERS } from "../config/providers.js";
import {
  refreshProviderCredentials,
  shouldRefreshCredentials,
} from "../services/oauthCredentialManager.js";
import { normalizeResponsesInput } from "../translator/formats/responsesApi.js";
import { fetchImageAsBase64 } from "../translator/concerns/image.js";
import { getModelUpstreamId, getProviderModels } from "../config/providerModels.js";
import { getThinkingLevels } from "../providers/thinkingLevels.js";
import { DEFAULT_RETRY_CONFIG, HTTP_STATUS, resolveRetryEntry } from "../config/runtimeConfig.js";
import { dbg } from "../utils/debugLog.js";
import { resolveSessionId } from "../utils/sessionManager.js";
import { stripCodexUnsupportedPatterns } from "../utils/codexToolSchema.js";

import {
  CODEX_SSE_PEEK_BYTES,
  CODEX_SSE_BOOTSTRAP_MAX_EVENTS,
  CODEX_SSE_BOOTSTRAP_TIMEOUT_MS,
  CODEX_SSE_HANDSHAKE_EVENT_TYPES,
} from "../config/codexConstants.js";
import { RESPONSES_EVENT } from "../translator/schema/streamEvents.js";

const CODEX_SSE_RETRY_PATTERNS = ["server_is_overloaded", "service_unavailable_error"];
const CODEX_SSE_ACCOUNT_FALLBACK_PATTERNS = ["selected model is at capacity", "model_at_capacity"];
const CODEX_SSE_CONTEXT_OVERFLOW_PATTERNS = [
  "exceeds the context window",
  "maximum context length",
  "context_length_exceeded",
];
const CODEX_MODEL_CAPACITY_MESSAGE = "Selected model is at capacity. Please try a different model.";
function isCodexResponsesLiteModel(model) {
  const baseId = String(model || "").replace(/\([^()]+\)\s*$/, "");
  return getProviderModels("cx").some((entry) => entry.id === baseId && entry.responsesLite === true);
}

// Server-generated item id prefixes that Codex /responses cannot resolve when store=false
const SERVER_ID_PATTERN = /^(rs|fc|resp|msg)_/;

// Hosted tool types that Codex/OpenAI Responses executes server-side
const CODEX_HOSTED_TOOL_TYPES = new Set([
  "image_generation", "web_search", "web_search_preview", "file_search",
  "computer", "computer_use_preview", "code_interpreter", "mcp", "local_shell",
  "tool_search"
]);

// Responses-native freeform tools carry a name plus format payload and must pass through intact.
const CODEX_PASSTHROUGH_TOOL_TYPES = new Set(["custom"]);

// Allowlist of fields accepted by Codex Responses API — anything else is stripped
const RESPONSES_API_ALLOWLIST = new Set([
  "model", "input", "instructions", "tools", "tool_choice", "stream", "store",
  "reasoning", "service_tier", "include", "prompt_cache_key", "client_metadata",
  "text", "parallel_tool_calls"
]);

// Convert role=system → role=developer in body.input (keeps content in cacheable prefix)
function convertSystemToDeveloperRole(body) {
  if (!Array.isArray(body.input)) return;
  for (const item of body.input) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const isSystemMsg = item.role === "system" && (!item.type || item.type === "message");
    if (isSystemMsg) item.role = "developer";
  }
}

// Strip server-generated item IDs (rs_/fc_/resp_/msg_) from input — avoids 404 with store=false
function stripStoredItemReferences(body, preserveLitePrefix = false) {
  if (!Array.isArray(body.input)) return;
  body.input = body.input.filter((item) => {
    if (typeof item === "string" && SERVER_ID_PATTERN.test(item)) return false;
    if (item && typeof item === "object" && !Array.isArray(item)) {
      if (item.type === "item_reference") return false;
      if (typeof item.id === "string" && SERVER_ID_PATTERN.test(item.id)
        && !(preserveLitePrefix && item.role === "developer" && item.id.startsWith("msg_"))) delete item.id;
    }
    return true;
  });
}

// Flatten Chat-Completions tool shape into Responses flat format + filter unsupported tools
function normalizeCodexTools(body) {
  if (!Array.isArray(body.tools)) return;
  const validNames = new Set();
  // Codex's schema validator has no Unicode property escapes; a `pattern`
  // carrying `\p{...}` 400s the whole request on every account (#3922).
  const patternStats = { removed: 0 };
  body.tools = body.tools.filter((tool) => {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) return false;
    const type = typeof tool.type === "string" ? tool.type : "";
    if (type === "namespace") {
      if (Array.isArray(tool.tools)) {
        for (const st of tool.tools) {
          const n = typeof st?.name === "string" ? st.name.trim().slice(0, 128) : "";
          if (n) validNames.add(n);
          if (st?.parameters && typeof st.parameters === "object") {
            st.parameters = stripCodexUnsupportedPatterns(st.parameters, patternStats);
          }
        }
      }
      return true;
    }
    if (type !== "function") {
      if (CODEX_PASSTHROUGH_TOOL_TYPES.has(type)) return true;
      if (!type || tool.function || typeof tool.name === "string") return false;
      return CODEX_HOSTED_TOOL_TYPES.has(type);
    }
    const fn = tool.function && typeof tool.function === "object" && !Array.isArray(tool.function) ? tool.function : null;
    const rawName = typeof tool.name === "string" ? tool.name : (typeof fn?.name === "string" ? fn.name : "");
    const name = rawName.trim();
    if (!name) return false;
    const description = typeof tool.description === "string" ? tool.description : (typeof fn?.description === "string" ? fn.description : "");
    const parameters = (tool.parameters && typeof tool.parameters === "object" && !Array.isArray(tool.parameters))
      ? tool.parameters
      : (fn?.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters) ? fn.parameters : { type: "object", properties: {} });
    // Preserve strict before rebuilding the declaration. Nested Chat tools
    // default to non-strict; native Responses tools keep their own default.
    const strict = tool.strict !== undefined ? tool.strict : (fn ? (fn.strict ?? false) : undefined);
    for (const k of Object.keys(tool)) delete tool[k];
    tool.type = "function";
    tool.name = name.slice(0, 128);
    if (description) tool.description = description;
    tool.parameters = stripCodexUnsupportedPatterns(parameters, patternStats);
    if (strict !== undefined) tool.strict = strict;
    validNames.add(name);
    return true;
  });
  if (patternStats.removed > 0) {
    dbg("CODEX", `stripped ${patternStats.removed} unsupported tool schema pattern(s)`);
  }
  // Drop tool_choice if it references an unknown function name
  if (body.tool_choice && typeof body.tool_choice === "object" && !Array.isArray(body.tool_choice)) {
    if (body.tool_choice.type === "function") {
      const n = typeof body.tool_choice.name === "string" ? body.tool_choice.name.trim() : "";
      if (!n || !validNames.has(n)) delete body.tool_choice;
    }
  }
}

// Resolve prompt-cache session id: client session → assistant-text-hash → workspaceId → connection
function resolveCacheSessionId(body, credentials) {
  return resolveSessionId({
    headers: credentials?.rawHeaders,
    body,
    connectionId: credentials?.connectionId,
    workspaceId: credentials?.providerSpecificData?.workspaceId,
    scope: "codex"
  });
}

function normalizeReasoningEffort(model, value) {
  const supportedLevels = getThinkingLevels("codex", model);
  if (supportedLevels?.includes(value)) return value;
  if (isCodexResponsesLiteModel(model) && (value === "none" || value === "minimal")) return "low";
  if (value === "ultra" && supportedLevels?.includes("max")) return "max";
  if (value === "max" || value === "ultra") return "xhigh";
  return value;
}

// Carry an unfinished frame (including a split CRLF) across upstream chunks.
function splitSseFrames(state, decoded, done) {
  const text = state.pending + decoded;
  const tailCr = !done && text.endsWith("\r") ? "\r" : "";
  const body = tailCr ? text.slice(0, -1) : text;
  const frames = body.replace(/\r\n?/g, "\n").split("\n\n");
  state.pending = done ? "" : frames.pop() + tailCr;
  return frames;
}

function overloadMatch(marker) {
  if (CODEX_SSE_ACCOUNT_FALLBACK_PATTERNS.includes(marker)) return { matched: marker, accountFallback: true };
  return CODEX_SSE_RETRY_PATTERNS.includes(marker) ? { matched: marker } : null;
}

// Return a handshake (keep reading), a recognized failure, or null (release the stream).
function classifyCodexSseFrame(frame) {
  let eventType;
  const dataLines = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith("event:")) eventType = line.slice(6).trim();
    if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
  }
  if (!dataLines.length) return { handshake: true, comment: true };
  const data = dataLines.join("\n").trim();
  let payload;
  try {
    payload = JSON.parse(data);
  } catch {
    // Preserve legacy plain-data capacity and retry markers, never substrings of output.
    const marker = data.toLowerCase();
    if (eventType && eventType !== "error") return null;
    if (marker === "selected model is at capacity" || marker === CODEX_MODEL_CAPACITY_MESSAGE.toLowerCase()) {
      return { matched: "selected model is at capacity", accountFallback: true, message: data };
    }
    const match = overloadMatch(marker);
    return match && { ...match, message: data };
  }

  const type = payload?.type || eventType || payload?.response?.status;
  if (eventType && payload?.type && eventType !== payload.type) return null;
  const error = payload?.response?.error ?? payload?.error ?? (type === "error" ? payload : null);
  if (!error) return CODEX_SSE_HANDSHAKE_EVENT_TYPES.has(type) ? { handshake: true } : null;
  if (!["error", RESPONSES_EVENT.FAILED, "failed"].includes(type)) return null;

  const message = typeof error.message === "string" ? error.message.trim() : "";
  const code = typeof error.code === "string" ? error.code.toLowerCase() : "";
  const errorType = typeof error.type === "string" ? error.type.toLowerCase() : "";
  const statuses = [payload.status, payload.status_code, payload.response?.status, payload.response?.status_code, error.status, error.status_code]
    .filter(status => /^\d{3}$/.test(String(status))).map(Number);
  const contextOverflow = ["", "invalid_request_error", "context_length_exceeded"].includes(errorType) &&
    (code === "context_length_exceeded" || (!code &&
      CODEX_SSE_CONTEXT_OVERFLOW_PATTERNS.some(pattern => message.toLowerCase().includes(pattern))));
  if (contextOverflow && statuses.every(status => status === 400 || status === 413)) {
    return { matched: "context_length_exceeded", message, contextOverflow: true };
  }
  // A startup rate limit (upstream 6677f5ab) rotates accounts like a capacity rejection.
  // Typed rate_limit_error needs no status; a bare rate_limit_exceeded code needs an explicit 429, so
  // status-less usage_limit_reached errors keep being forwarded to the client.
  const only429 = statuses.every(status => status === 429);
  const typedRateLimit = errorType === "rate_limit_error" && ["", "rate_limit_exceeded"].includes(code);
  const codedRateLimit = !errorType && code === "rate_limit_exceeded" && statuses.length > 0;
  if (only429 && (typedRateLimit || codedRateLimit)) {
    return { matched: code || errorType, message: message || code || errorType, accountFallback: true, typed: true };
  }
  if (statuses.some(status => status !== 503)) return null;

  // Do not mistake refusal text or a conflicting typed error for server overload.
  const codeMatch = overloadMatch(code);
  const typeMatch = overloadMatch(errorType);
  const match = codeMatch || typeMatch;
  if (match && (!code || codeMatch) && (!errorType || typeMatch || ["error", "server_error"].includes(errorType))) {
    return { ...match, message: message || match.matched, typed: true };
  }
  if (!code && !errorType && ["selected model is at capacity", CODEX_MODEL_CAPACITY_MESSAGE.toLowerCase()].includes(message.toLowerCase())) {
    return { matched: "selected model is at capacity", message, accountFallback: true };
  }
  return null;
}

function codexSseErrorResponse(status, message, code = null) {
  return new Response(JSON.stringify({
    error: {
      message,
      type: status >= 500 ? "server_error" : "invalid_request_error",
      code: code || (status === HTTP_STATUS.SERVICE_UNAVAILABLE ? "service_unavailable" : "upstream_error"),
    }
  }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function isInvalidEncryptedContentResponse(response) {
  if (response?.status !== HTTP_STATUS.BAD_REQUEST || typeof response.clone !== "function") return false;
  try {
    const payload = JSON.parse(await response.clone().text());
    const error = payload?.error || payload;
    if (error?.code === "invalid_encrypted_content") return true;
    const message = typeof error?.message === "string" ? error.message.toLowerCase() : "";
    return message.includes("encrypted content") &&
      (message.includes("could not be verified") || message.includes("could not be decrypted or parsed"));
  } catch {
    return false;
  }
}

function removeInvalidEncryptedReasoning(body) {
  if (!Array.isArray(body?.input)) return 0;
  let removed = 0;
  body.input = body.input.filter((item) => {
    if (!item || item.type !== "reasoning" || !Object.hasOwn(item, "encrypted_content")) return true;
    delete item.encrypted_content;
    removed++;
    const hasSummary = Array.isArray(item.summary) ? item.summary.length > 0 : Boolean(item.summary);
    const hasContent = Array.isArray(item.content) ? item.content.length > 0 : Boolean(item.content);
    return hasSummary || hasContent;
  });
  return removed;
}

/**
 * Codex Executor - handles OpenAI Codex API (Responses API format)
 * Automatically injects default instructions if missing
 */
export class CodexExecutor extends BaseExecutor {
  constructor() {
    super("codex", PROVIDERS.codex);
    this._currentSessionId = null;
  }

  /**
   * Override headers to add codex-specific identity headers.
   * transformRequest runs BEFORE buildHeaders, sets this._currentSessionId.
   */
  buildHeaders(credentials, stream = true, _url = null, model = null, body = null) {
    const headers = super.buildHeaders(credentials, stream);
    if (isCodexResponsesLiteModel(model && getModelUpstreamId("cx", model)) && !body?.tools?.some?.(tool => tool?.type === "web_search")) {
      headers["x-openai-internal-codex-responses-lite"] = "true";
    }
    headers["session_id"] = this._currentSessionId || credentials?.connectionId || "default";
    // Identify client type to Codex backend (matches official codex CLI)
    if (!headers["originator"]) headers["originator"] = "codex_cli_rs";
    // Account/workspace binding header — required when multiple Codex accounts
    // are configured. OAuth import stores ChatGPT account ID as chatgptAccountId;
    // older/custom rows may use workspaceId/accountId. Prefer explicit workspaceId
    // but fall back to chatgptAccountId so requests don't cross-bind to the wrong
    // OpenAI account and surface as token_invalid after adding another account.
    const accountId =
      credentials?.providerSpecificData?.workspaceId ||
      credentials?.providerSpecificData?.chatgptAccountId ||
      credentials?.providerSpecificData?.accountId;
    if (typeof accountId === "string" && accountId && !headers["ChatGPT-Account-ID"]) {
      headers["ChatGPT-Account-ID"] = accountId;
    }
    return headers;
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    const base = super.buildUrl(model, stream, urlIndex, credentials);
    return this._isCompact ? `${base}/compact` : base;
  }

  async refreshCredentials(credentials, log) {
    if (!credentials?.refreshToken) return null;
    return refreshProviderCredentials("codex", credentials, log);
  }

  needsRefresh(credentials) {
    return shouldRefreshCredentials("codex", credentials);
  }

  /**
   * Prefetch remote image URLs and inline them as base64 data URIs.
   * Runs before execute() because Codex backend cannot fetch remote images.
   * Mutates body.input in place.
   */
  async prefetchImages(body) {
    if (!Array.isArray(body?.input)) return;
    for (const item of body.input) {
      if (!Array.isArray(item.content)) continue;
      const pending = item.content.map(async (c) => {
        if (c.type !== "image_url") return c;
        const url = typeof c.image_url === "string" ? c.image_url : c.image_url?.url;
        const detail = c.image_url?.detail || "auto";
        if (!url) return c;
        if (url.startsWith("data:")) return { type: "input_image", image_url: url, detail };
        const fetched = await fetchImageAsBase64(url, { timeoutMs: 15000 });
        return { type: "input_image", image_url: fetched?.url || url, detail };
      });
      item.content = await Promise.all(pending);
    }
  }

  async execute(args) {
    const imgCount = Array.isArray(args.body?.input) ? args.body.input.reduce((n, it) => n + (Array.isArray(it.content) ? it.content.filter(c => c.type === "image_url").length : 0), 0) : 0;
    const inputLen = Array.isArray(args.body?.input) ? args.body.input.length : 0;
    dbg("CODEX", `execute start | inputItems=${inputLen} | images=${imgCount} | sessionId=${this._currentSessionId || "pending"}`);
    if (imgCount > 0) {
      const t0 = Date.now();
      await this.prefetchImages(args.body);
      dbg("CODEX", `prefetchImages done | ${Date.now() - t0}ms`);
    } else {
      await this.prefetchImages(args.body);
    }

    // Retry loop for SSE-level overloaded errors (200 OK body contains event: error)
    // Reuses 503 retry config — same semantic: upstream temporarily unavailable
    const retryConfig = { ...DEFAULT_RETRY_CONFIG, ...this.config.retry };
    const { attempts, delayMs } = resolveRetryEntry(retryConfig[503]);
    let attempt = 0;
    let encryptedRecoveryAttempted = false;
    let requestArgs = args;
    while (true) {
      const result = await super.execute(requestArgs);
      if (!encryptedRecoveryAttempted && await isInvalidEncryptedContentResponse(result.response)) {
        const recoveryBody = structuredClone(requestArgs.body);
        const removed = removeInvalidEncryptedReasoning(recoveryBody);
        if (removed > 0) {
          encryptedRecoveryAttempted = true;
          requestArgs = { ...requestArgs, body: recoveryBody };
          args.log?.warn?.("RETRY", `CODEX | invalid encrypted reasoning; retrying same account without ${removed} encrypted item(s)`);
          continue;
        }
      }
      const peek = await this._peekSseTransientError(result.response, { signal: args.signal });
      if (!peek.matched) {
        // Replace body with re-assembled stream (prefix bytes already read + rest)
        if (peek.replacementBody) {
          result.response = new Response(peek.replacementBody, {
            status: result.response.status,
            statusText: result.response.statusText,
            headers: result.response.headers,
          });
        }
        return result;
      }
      if (peek.contextOverflow) {
        args.log?.warn?.("CODEX", `SSE context overflow "${peek.message}"`);
        result.response = codexSseErrorResponse(HTTP_STATUS.PAYLOAD_TOO_LARGE, peek.message || peek.matched, "context_length_exceeded");
        return result;
      }
      // Confirmed startup overload with an eligible alternate intentionally enters
      // normal account fallback (including cooldown) without a same-account resend.
      if (peek.accountFallback || (peek.typed && args.credentials?.availableAccountCount > 1)) {
        args.log?.warn?.("RETRY", `CODEX | SSE account fallback "${peek.message}"`);
        result.response = codexSseErrorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, peek.message || CODEX_MODEL_CAPACITY_MESSAGE);
        return result;
      }
      if (attempt >= attempts) {
        args.log?.warn?.("RETRY", `CODEX | SSE overloaded "${peek.matched}" — retries exhausted (${attempt}/${attempts})`);
        result.response = codexSseErrorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, peek.message || peek.matched);
        return result;
      }
      attempt++;
      args.log?.debug?.("RETRY", `CODEX | SSE "${peek.matched}" retry ${attempt}/${attempts} after ${delayMs / 1000}s`);
      dbg("CODEX", `SSE overloaded "${peek.matched}" → retry ${attempt}/${attempts} in ${delayMs}ms`);
      await delay(delayMs, undefined, { signal: args.signal });
    }
  }

  // Release on output or at the first limit. On timeout, replay the still-pending
  // read through the downstream stream instead of dropping it or issuing a second read.
  async _peekSseTransientError(response, { signal } = {}) {
    const passthrough = { matched: null, message: null, accountFallback: false, contextOverflow: false, replacementBody: null };
    const contentType = response?.headers.get("content-type");
    if (!response?.ok || !response.body || (contentType && !contentType.toLowerCase().includes("text/event-stream"))) {
      return passthrough;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const state = { pending: "" };
    const chunks = [];
    let bytes = 0;
    let frames = 0;
    let sawHandshake = false;
    let pendingRead;
    let readError;
    let timer;
    let aborted;
    const deadline = Date.now() + CODEX_SSE_BOOTSTRAP_TIMEOUT_MS;
    const stop = new Promise(resolve => {
      timer = setTimeout(() => resolve(null), CODEX_SSE_BOOTSTRAP_TIMEOUT_MS);
      aborted = () => resolve(null);
      signal?.addEventListener("abort", aborted, { once: true });
    });
    let canceled = false;
    const cancel = reason => {
      canceled = true;
      // Do not hold up fallback on the upstream's asynchronous cancel hook.
      reader.cancel(reason).catch(() => {});
      reader.releaseLock();
    };

    try {
      signal?.throwIfAborted();
      let release = false;
      while (!release && bytes < CODEX_SSE_PEEK_BYTES && Date.now() < deadline) {
        pendingRead = reader.read();
        const result = await Promise.race([pendingRead, stop]);
        signal?.throwIfAborted();
        if (!result) break;
        pendingRead = null;
        const { done, value } = result;
        if (!done && value.byteLength) {
          chunks.push(value);
          bytes += value.byteLength;
        }
        if (bytes > CODEX_SSE_PEEK_BYTES) break;
        const decoded = done ? decoder.decode() : decoder.decode(value, { stream: true });
        for (const frame of splitSseFrames(state, decoded, done)) {
          if (!frame) continue;
          const classified = classifyCodexSseFrame(frame);
          if (classified?.matched) {
            // Only typed overload can extend the existing pre-handshake behavior.
            if (!sawHandshake || classified.typed || classified.contextOverflow) {
              cancel();
              return { ...passthrough, ...classified };
            }
          }
          if (!classified?.handshake || ++frames >= CODEX_SSE_BOOTSTRAP_MAX_EVENTS) {
            release = true;
            break;
          }
          if (!classified.comment) sawHandshake = true;
        }
        if (done) break;
      }
    } catch (error) {
      if (signal?.aborted) {
        cancel(signal.reason);
        throw signal.reason;
      }
      readError = error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
    }

    const replacementBody = new ReadableStream({
      async pull(controller) {
        if (chunks.length) {
          controller.enqueue(chunks.shift());
          return;
        }
        try {
          if (readError) throw readError;
          const { done, value } = await (pendingRead || reader.read());
          pendingRead = null;
          if (canceled) return;
          if (done) {
            reader.releaseLock();
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          if (canceled) return;
          reader.releaseLock();
          controller.error(error);
        }
      },
      cancel,
    });
    return { ...passthrough, replacementBody };
  }

  // Parse Codex usage_limit_reached to extract precise resetsAtMs; fallback to default otherwise
  parseError(response, bodyText) {
    if (response.status === 429 && bodyText) {
      try {
        const json = JSON.parse(bodyText);
        const err = json?.error;
        if (err?.type === "usage_limit_reached") {
          const now = Date.now();
          let resetsAtMs = null;
          if (typeof err.resets_at === "number" && err.resets_at > 0) {
            const ms = err.resets_at * 1000;
            if (ms > now) resetsAtMs = ms;
          }
          if (!resetsAtMs && typeof err.resets_in_seconds === "number" && err.resets_in_seconds > 0) {
            resetsAtMs = now + err.resets_in_seconds * 1000;
          }
          if (resetsAtMs) {
            return { status: 429, message: err.message || bodyText, resetsAtMs };
          }
        }
      } catch { /* fall through to default */ }
    }
    return super.parseError(response, bodyText);
  }

  /**
   * Transform request before sending - inject default instructions if missing.
   * Image fetching is handled separately in prefetchImages() so this stays sync.
   */
  transformRequest(model, body, stream, credentials) {
    this._isCompact = !!body._compact;
    delete body._compact;
    // Resolve conversation-stable session_id (priority: body → assistant-text → workspace → machine)
    this._currentSessionId = resolveCacheSessionId(body, credentials);
    // Convert string input to array format (Codex API requires input as array)
    const normalized = normalizeResponsesInput(body.input);
    if (normalized) body.input = normalized;
    const upstreamModel = getModelUpstreamId("cx", body.model || model);
    // Register hosted search before choosing transport; Lite cannot execute it.
    const autoWebSearch = body._autoCodexWebSearch === true;
    delete body._autoCodexWebSearch;
    if (autoWebSearch && !body.tools?.some?.(tool => tool?.type === "web_search")) {
      body.tools = [...(Array.isArray(body.tools) ? body.tools : []), { type: "web_search" }];
    }
    // Hosted search cannot run from a Lite input prefix. When switching to
    // regular Responses, move all prefixed tools without duplicating definitions.
    let convertedLitePrefix = false;
    if (isCodexResponsesLiteModel(upstreamModel) && Array.isArray(body.input)
      && (body.tools?.some?.(tool => tool?.type === "web_search")
        || body.input.some(item => item?.type === "additional_tools" && item.tools?.some?.(tool => tool?.type === "web_search")))) {
      const tools = Array.isArray(body.tools) ? [...body.tools] : [];
      const seen = new Set(tools.map(tool => `${tool?.type}:${tool?.name || tool?.function?.name || ""}`));
      for (const item of body.input) {
        if (item?.type !== "additional_tools" || !Array.isArray(item.tools)) continue;
        for (const tool of item.tools) {
          const name = `${tool?.type}:${tool?.name || tool?.function?.name || ""}`;
          if (!seen.has(name)) { tools.push(tool); seen.add(name); }
        }
      }
      body.tools = tools;
      convertedLitePrefix = body.input.some(item => item?.type === "additional_tools");
      body.input = body.input.filter(item => item?.type !== "additional_tools");
    }
    const responsesLite = isCodexResponsesLiteModel(upstreamModel)
      && !body.tools?.some?.(tool => tool?.type === "web_search");

    // Ensure input is present and non-empty (Codex API rejects empty input)
    if (!body.input || (Array.isArray(body.input) && body.input.length === 0)) {
      body.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "..." }] }];
    }

    // Keep system prompts in body.input as role=developer so they stay in the cacheable prefix
    convertSystemToDeveloperRole(body);
    // Strip server-generated item IDs (rs_/fc_/resp_/msg_) — Codex /responses can't resolve when store=false
    stripStoredItemReferences(body, responsesLite);
    // Flatten function tools + drop unsupported types
    normalizeCodexTools(body);

    // Ensure streaming is enabled (Codex API requires it)
    body.stream = true;

    // If no instructions provided, inject default Codex instructions
    if (!responsesLite && !convertedLitePrefix && (!body.instructions || body.instructions.trim() === "")) {
      body.instructions = CODEX_DEFAULT_INSTRUCTIONS;
    }

    // Ensure store is false (Codex requirement)
    body.store = false;

    // Inject prompt_cache_key for stable Codex prompt caching
    if (!body.prompt_cache_key && this._currentSessionId) {
      body.prompt_cache_key = this._currentSessionId;
    }

    // Map virtual Codex review models to the upstream Codex model before suffix parsing.
    body.model = upstreamModel;

    if (responsesLite) {
      // Codex 0.155 carries tools and instructions as input prefix items.
      const input = Array.isArray(body.input) ? body.input : [body.input];
      const hasLitePrefix = input.some((item) => item?.type === "additional_tools");
      if (!hasLitePrefix) {
        const instructions = typeof body.instructions === "string" && body.instructions.trim()
          ? body.instructions : CODEX_DEFAULT_INSTRUCTIONS;
        const prefix = [{ type: "additional_tools", role: "developer", tools: Array.isArray(body.tools) ? body.tools : [] }];
        if (instructions) {
          prefix.push({ type: "message", role: "developer", content: [{ type: "input_text", text: instructions }] });
        }
        input.unshift(...prefix);
      }
      body.input = input;
      body.instructions = "";
      body.tools = null;
      body.tool_choice ||= "auto";
      body.parallel_tool_calls = false;
    } else {
      delete body.parallel_tool_calls;
    }

    // Extract thinking level from model name suffix
    // e.g., gpt-5.3-codex-high → high, gpt-5.3-codex → medium (default)
    const effortLevels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
    let modelEffort = null;
    for (const level of effortLevels) {
      if (body.model.endsWith(`-${level}`)) {
        modelEffort = level;
        // Strip suffix from model name for actual API call
        body.model = body.model.replace(`-${level}`, '');
        break;
      }
    }

    // Priority: explicit reasoning.effort > reasoning_effort param > model suffix > default (medium)
    if (!body.reasoning) {
      const effort = normalizeReasoningEffort(body.model, body.reasoning_effort || modelEffort || (responsesLite ? 'medium' : 'low'));
      body.reasoning = responsesLite ? { effort } : { effort, summary: "auto" };
    } else {
      body.reasoning.effort = normalizeReasoningEffort(body.model, body.reasoning.effort);
      if (!responsesLite && !body.reasoning.summary) body.reasoning.summary = "auto";
    }
    if (responsesLite) body.reasoning.context = "all_turns";
    delete body.reasoning_effort;

    // Include reasoning encrypted content (required by Codex backend for reasoning models)
    if (body.reasoning && body.reasoning.effort && body.reasoning.effort !== 'none') {
      body.include = ["reasoning.encrypted_content"];
    }

    // Remove unsupported parameters for Codex API
    delete body.temperature;
    delete body.top_p;
    delete body.frequency_penalty;
    delete body.presence_penalty;
    delete body.logprobs;
    delete body.top_logprobs;
    delete body.n;
    delete body.seed;
    delete body.max_tokens;
    delete body.max_completion_tokens;
    delete body.max_output_tokens; // Responses API clients send this but Codex rejects it
    delete body.user; // Cursor sends this but Codex doesn't support it
    delete body.prompt_cache_retention; // Cursor sends this but Codex doesn't support it
    delete body.metadata; // Cursor sends this but Codex doesn't support it
    delete body.stream_options; // Cursor sends this but Codex doesn't support it
    delete body.safety_identifier; // Droid CLI sends this but Codex doesn't support it
    delete body.previous_response_id; // store=false → backend can't resolve previous resp; avoid 404

    if (body.service_tier === "fast") body.service_tier = "priority";
    if (body.service_tier && body.service_tier !== "priority") delete body.service_tier;

    // Final allowlist filter — strip any unknown field that could trigger upstream "routing_unsupported"
    for (const k of Object.keys(body)) {
      if (!RESPONSES_API_ALLOWLIST.has(k)) delete body[k];
    }

    return body;
  }
}
