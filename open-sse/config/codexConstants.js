// Bound the pre-output window for detecting a startup failure in a 200 SSE response.
export const CODEX_SSE_PEEK_BYTES = 256 * 1024;
export const CODEX_SSE_BOOTSTRAP_MAX_EVENTS = 16;
export const CODEX_SSE_BOOTSTRAP_TIMEOUT_MS = 1000;
export const CODEX_SSE_HANDSHAKE_EVENT_TYPES = new Set([
  "response.created", "response.in_progress", "codex.rate_limits", "codex.response.metadata",
]);
