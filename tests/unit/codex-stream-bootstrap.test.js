import { afterEach, expect, it, vi } from "vitest";
import { BaseExecutor } from "../../open-sse/executors/base.js";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { getProviderCredentials } from "../../src/sse/services/auth.js";

const db = vi.hoisted(() => ({ getProviderConnections: vi.fn(), getSettings: vi.fn(async () => ({})) }));
vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/network/connectionProxy", () => ({ pickProxyPoolId: vi.fn(), resolveConnectionProxyConfig: vi.fn(async () => ({})) }));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const encoder = new TextEncoder();
const frame = (type, data = {}) => `event: ${type}\r\ndata: ${JSON.stringify({ type, ...data })}\r\n\r\n`;
const created = frame("response.created", { response: { id: "response-fixture" } });
const inProgress = frame("response.in_progress");
const output = frame("response.output_item.added", { item: { type: "function_call", name: "fixture" } });
const overload = frame("response.failed", { response: { error: {
  type: "service_unavailable_error", code: "server_is_overloaded", message: "Try again later.",
} } });

function upstream(chunks, { status = 200, open = false, contentType = "text/event-stream" } = {}) {
  const cancel = vi.fn();
  let controller;
  const response = new Response(new ReadableStream({
    start(stream) {
      controller = stream;
      for (const chunk of chunks) stream.enqueue(encoder.encode(chunk));
      if (!open) stream.close();
    },
    cancel,
  }), { status, headers: { "Content-Type": contentType, "X-Fixture": "preserved" } });
  const send = vi.spyOn(BaseExecutor.prototype, "execute").mockImplementation(async () => {
    if (send.mock.calls.length > 1) throw new Error("Unexpected repeated upstream send");
    return { response };
  });
  return { send, response, cancel, controller };
}

function execute(credentials = { availableAccountCount: 2 }, signal) {
  const executor = new CodexExecutor();
  executor.config = { ...executor.config, retry: { 503: { attempts: 2, delayMs: 0 } } };
  return executor.execute({ model: "fixture", body: { input: "hello" }, stream: true, credentials, signal });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("returns a fallback status after one send for typed overload after split handshake frames", async () => {
  const { send, cancel, response: original } = upstream([created.slice(0, -1), created.slice(-1) + inProgress, overload], { open: true });
  const { response } = await execute();
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { message: "Try again later." } });
  expect(send).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(original.body.locked).toBe(false);
});

it.each([
  frame("error", { error: { type: "invalid_request_error", code: "invalid_value", message: "Invalid input" } }),
  frame("response.failed", { response: { error: { type: "policy_violation", code: "content_policy_violation", message: "Rejected input containing server_is_overloaded" } } }),
  frame("error", { status: 403, error: { type: "service_unavailable_error", code: "server_is_overloaded" } }),
  frame("error", { error: { type: "usage_limit_reached", code: "rate_limit_exceeded", message: "Quota exhausted" } }),
])("forwards request-scoped failures untouched (%s)", async (failure) => {
  const wire = created + failure;
  const { send } = upstream([wire]);
  const { response } = await execute();
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(wire);
  expect(send).toHaveBeenCalledTimes(1);
});

it("does not reinterpret HTTP 403 as SSE overload", async () => {
  const { send, response: original } = upstream([created + overload], { status: 403 });
  const { response } = await execute();
  expect(response).toBe(original);
  expect(response.status).toBe(403);
  expect(await response.text()).toBe(created + overload);
  expect(send).toHaveBeenCalledTimes(1);
});

it("does not repeat a send when output precedes overload in the same chunk", async () => {
  const wire = created + output + overload;
  const { send } = upstream([wire]);
  const { response } = await execute();
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(wire);
  expect(send).toHaveBeenCalledTimes(1);
});

it("preserves ordinary streaming success byte for byte and releases the reader", async () => {
  const wire = ': keepalive\r\n\r\n' + created + inProgress + output + frame("response.completed");
  const { send, response: original } = upstream([wire.slice(0, 13), wire.slice(13)]);
  const { response } = await execute();
  expect(response.status).toBe(200);
  expect(response.headers.get("X-Fixture")).toBe("preserved");
  expect(await response.text()).toBe(wire);
  expect(original.body.locked).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
});

it("passes compact JSON through without inspecting the body", async () => {
  const wire = '{"type":"error","code":"server_is_overloaded"}';
  const { send, response: original } = upstream([wire], { contentType: "application/json" });
  const { response } = await execute();
  expect(response).toBe(original);
  expect(await response.text()).toBe(wire);
  expect(send).toHaveBeenCalledTimes(1);
});

it("counts only scoped connections eligible for immediate alternate-account fallback", async () => {
  db.getProviderConnections.mockResolvedValue(["chosen", "excluded", "locked", "disabled", "outside"].map(id => ({
    id, providerSpecificData: id === "disabled" ? { enabledModels: ["other-model"] } : {},
    ...(id === "locked" ? { "modelLock_fixture": new Date(Date.now() + 60_000).toISOString() } : {}),
  })));
  const credentials = await getProviderCredentials("codex", new Set(["excluded"]), "fixture", {
    allowedConnectionIds: new Set(["chosen", "excluded", "locked", "disabled"]), requestedModel: "fixture",
  });
  expect(credentials.connectionId).toBe("chosen");
  expect(credentials.availableAccountCount).toBe(1);
});

it.each([
  ["one eligible account", { availableAccountCount: 1 }],
  ["missing eligible count", {}],
])("honors the same-account overload retry limit with %s", async (_scope, credentials) => {
  const send = vi.spyOn(BaseExecutor.prototype, "execute").mockImplementation(async () => ({
    response: new Response(created + inProgress + overload, { headers: { "Content-Type": "text/event-stream" } }),
  }));
  const { response } = await execute(credentials);
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { message: "Try again later." } });
  expect(send).toHaveBeenCalledTimes(3);
  expect(send).toHaveBeenNthCalledWith(1, expect.objectContaining({ credentials }));
  expect(send).toHaveBeenNthCalledWith(3, expect.objectContaining({ credentials }));
});

it.each([
  ["one eligible account", { availableAccountCount: 1 }],
  ["missing eligible count", {}],
])("preserves context overflow after handshake with %s", async (_scope, credentials) => {
  const overflow = frame("response.failed", { response: { error: {
    type: "invalid_request_error", code: "context_length_exceeded", message: "Prompt is too long",
  } } });
  const { send, cancel } = upstream([created, inProgress + overflow], { open: true });
  const { response } = await execute(credentials);
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({ error: { code: "context_length_exceeded" } });
  expect(send).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledTimes(1);
});

it.each([
  ["frame", created.repeat(17)],
  ["byte", `:${"é".repeat(131_072)}\r\n\r\n`],
])("releases the stream unchanged at the %s limit", async (_limit, prefix) => {
  const { send } = upstream([prefix, overload]);
  const { response } = await execute();
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(prefix + overload);
  expect(send).toHaveBeenCalledTimes(1);
});

it("commits a stalled handshake by the deadline and replays the pending read", async () => {
  vi.useFakeTimers();
  const { send, controller } = upstream([created], { open: true });
  const pending = execute();
  await vi.advanceTimersByTimeAsync(1000);
  const { response } = await pending;
  controller.enqueue(encoder.encode(overload));
  controller.close();
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(created + overload);
  expect(send).toHaveBeenCalledTimes(1);
});

it("propagates downstream cancellation after committing a stalled handshake", async () => {
  vi.useFakeTimers();
  const { cancel, response: original } = upstream([created], { open: true });
  const pending = execute();
  await vi.advanceTimersByTimeAsync(1000);
  const { response } = await pending;
  const reader = response.body.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(created);
  await reader.cancel("fixture disconnect");
  expect(cancel).toHaveBeenCalledWith("fixture disconnect");
  expect(original.body.locked).toBe(false);
});

it("cancels and unlocks an in-flight bootstrap on request abort", async () => {
  vi.useFakeTimers();
  const { send, cancel, response: original } = upstream([created], { open: true });
  const abort = new AbortController();
  const pending = execute(undefined, abort.signal);
  const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await vi.advanceTimersByTimeAsync(0);
  abort.abort();
  await vi.advanceTimersByTimeAsync(1000);
  await rejected;
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(original.body.locked).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([
  ["rate_limit_exceeded", { type: "rate_limit_error", code: "rate_limit_exceeded" }],
  ["rate_limit_error type only", { type: "rate_limit_error" }],
])("fails over to another account on a startup 429 (%s)", async (_name, error) => {
  const limited = frame("response.failed", { response: { status: 429, error: { ...error, message: "Slow down." } } });
  upstream([created, inProgress + limited], { open: true });
  vi.spyOn(BaseExecutor.prototype, "execute").mockImplementation(async () => ({
    response: new Response(created + inProgress + limited, { headers: { "Content-Type": "text/event-stream" } }),
  }));
  const { response } = await execute({ availableAccountCount: 2 });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { message: "Slow down." } });
});

it("fails over on a status-less typed rate_limit_error (upstream v0.5.131 fixture)", async () => {
  const limited = frame("response.failed", { response: { error: {
    type: "rate_limit_error", code: "rate_limit_exceeded", message: "Slow down.",
  } } });
  vi.spyOn(BaseExecutor.prototype, "execute").mockImplementation(async () => ({
    response: new Response(created + inProgress + limited, { headers: { "Content-Type": "text/event-stream" } }),
  }));
  const { response } = await execute({ availableAccountCount: 2 });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { message: "Slow down." } });
});
