import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), validate: vi.fn(), getProviderCredentials: vi.fn() }));
vi.mock("@/sse/handlers/chat.js", () => ({ handleChat: vi.fn() }));
vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({ requireApiKey: true }) }));
vi.mock("@/sse/services/auth.js", () => ({
  isValidApiKey: mocks.validate, getProviderCredentials: mocks.getProviderCredentials,
  clearAccountError: vi.fn(), markAccountUnavailable: vi.fn(),
}));

const model = "gemini-2.5-flash-preview-tts";
const usage = { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 };
const data = { candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/pcm", data: "AAAA" } }] } }], usageMetadata: usage };
let db, post, adapter, dir;
const initialDataDir = process.env.DATA_DIR;
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-native-tts-"));
  process.env.DATA_DIR = dir;
  delete globalThis._dbAdapter;
  db = await import("@/lib/db/index.js");
  adapter = await (await import("@/lib/db/driver.js")).getAdapter();
  ({ POST: post } = await import("@/app/api/v1beta/models/[...path]/route.js"));
});
afterAll(() => {
  adapter?.close();
  delete globalThis._dbAdapter;
  if (initialDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = initialDataDir;
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.validate.mockImplementation((key) => db.validateApiKey(key));
  mocks.getProviderCredentials.mockResolvedValue({ connectionId: "fixture-gemini", apiKey: "upstream-fixture" });
  mocks.fetch.mockImplementation(async () => Response.json(data));
  vi.stubGlobal("fetch", mocks.fetch);
});
afterEach(() => vi.unstubAllGlobals());

function send(key, form, stream = false, extra = {}) {
  const action = stream ? "streamGenerateContent" : "generateContent";
  const url = new URL(`http://router.test/v1beta/models/${model}:${action}`);
  const headers = { "Content-Type": "application/json", ...extra };
  if (stream) url.searchParams.set("alt", "sse");
  if (form === "Bearer") headers.Authorization = `Bearer ${key}`;
  else if (form === "query") url.searchParams.set("key", key);
  else headers[form] = key;
  return post(new Request(url, { method: "POST", headers, body: JSON.stringify({
    contents: [{ parts: [{ text: "fixture" }] }], generationConfig: { responseModalities: ["AUDIO"] },
  }) }), { params: { path: [`${model}:${action}`] } });
}

it.each(["Bearer", "x-api-key", "x-goog-api-key", "query"])("validates, attributes and rate-limits a native TTS request authenticated by %s", async (form) => {
  const { key, id } = await db.createApiKey(`RPM ${form}`, "fixture", { rpmLimit: 1 });
  const first = await send(key, form);
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual(data);
  expect((await send(key, form)).status).toBe(429);
  expect(mocks.validate.mock.calls).toEqual([[key], [key]]);
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  expect(new URL(mocks.fetch.mock.calls[0][0]).searchParams.has("key")).toBe(false);
  expect(new Headers(mocks.fetch.mock.calls[0][1].headers).get("x-goog-api-key")).toBe("upstream-fixture");
  expect(adapter.all("SELECT apiKeyId, promptTokens, completionTokens FROM usageHistory WHERE apiKey = ?", [key]))
    .toEqual([{ apiKeyId: id, promptTokens: 3, completionTokens: 2 }]);
});

it.each([false, true])("records successful native TTS once (stream: %s)", async (stream) => {
  const { key } = await db.createApiKey(`Usage ${stream}`, "fixture");
  let wire;
  if (stream) {
    wire = `: keepalive\r\n\r\ndata: ${JSON.stringify({ usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 } })}\r\n\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
    const bytes = new TextEncoder().encode(wire);
    mocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) {
      for (let i = 0; i < bytes.length; i += 13) controller.enqueue(bytes.slice(i, i + 13));
      controller.close();
    } }), { headers: { "Content-Type": "text/event-stream" } }));
  }
  const response = await send(key, "query", stream);
  expect(response.status).toBe(200);
  if (stream) expect(await response.text()).toBe(wire);
  else expect(await response.json()).toEqual(data);
  expect(await db.getApiKeyPeriodUsage(key, "daily")).toMatchObject({ tokens: 5 });
  expect(adapter.get("SELECT COUNT(*) AS count FROM usageHistory WHERE apiKey = ?", [key]).count).toBe(1);
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
});

it("rejects conflicting credentials before validating, metering, or looking up a provider", async () => {
  const { key } = await db.createApiKey("conflict", "fixture", { rpmLimit: 1 });
  expect((await send(key, "query", false, { "x-api-key": "fixture-conflicting" })).status).toBe(400);
  expect(mocks.validate).not.toHaveBeenCalled();
  expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  expect((await send(key, "query")).status).toBe(200);
});


it("prices observed Gemini TTS tokens when model pricing is configured", async () => {
  await db.updatePricing({ gemini: { [model]: { input: 1, output: 2 } } });
  const { key } = await db.createApiKey("USD usage", "fixture");
  const first = await send(key, "x-goog-api-key");
  expect(first.status).toBe(200);
  await first.json();
  expect((await db.getApiKeyPeriodUsage(key, "daily")).cost).toBeCloseTo(0.000007, 12);
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
});

it.each([false, true])("extracts metadata after large inline audio without changing bytes (SSE: %s)", async (stream) => {
  const { key } = await db.createApiKey(`Large ${stream}`, "fixture");
  const start = `${stream ? "data: " : ""}{"candidates":[{"inlineData":{"data":"`;
  const audioChunk = "A".repeat(64 * 1024);
  const end = `"}}],"usageMetadata":${JSON.stringify(usage)}}${stream ? "\r\n\r\n" : ""}`;
  let chunk = -1;
  const encoder = new TextEncoder();
  mocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream({ pull(controller) {
    if (chunk === -1) controller.enqueue(encoder.encode(start));
    else if (chunk < 257) controller.enqueue(encoder.encode(audioChunk));
    else if (chunk === 257) controller.enqueue(encoder.encode(end));
    else controller.close();
    chunk++;
  } }), { headers: { "Content-Type": stream ? "text/event-stream" : "application/json" } }));
  const response = await send(key, "Bearer", stream);
  expect(response.status).toBe(200);
  let size = 0;
  for await (const bytes of response.body) size += bytes.length;
  expect(size).toBe(start.length + audioChunk.length * 257 + end.length);
  expect((await db.getApiKeyPeriodUsage(key, "daily")).tokens).toBe(5);
});

it.each(["cancel", "upstream error"])("persists observed usage exactly once on %s", async (interruption) => {
  const { key } = await db.createApiKey(interruption, "fixture");
  let source;
  const cancelled = vi.fn();
  mocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) {
    source = controller;
    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`));
  }, cancel: cancelled }), { headers: { "Content-Type": "text/event-stream" } }));
  const response = await send(key, "Bearer", true);
  const reader = response.body.getReader();
  expect((await reader.read()).done).toBe(false);
  if (interruption === "cancel") {
    await reader.cancel();
    expect(cancelled).toHaveBeenCalledTimes(1);
  } else {
    source.error(new Error("fixture interrupted"));
    await expect(reader.read()).rejects.toThrow("fixture interrupted");
  }
  expect(adapter.all("SELECT status, promptTokens, completionTokens FROM usageHistory WHERE apiKey = ?", [key]))
    .toEqual([{ status: "interrupted", promptTokens: 3, completionTokens: 2 }]);
});


it("stores a provider-reported total larger than input plus output without inventing a split", async () => {
  const { key } = await db.createApiKey("Gemini total", "fixture");
  mocks.fetch.mockResolvedValueOnce(Response.json({ ...data, usageMetadata: { ...usage, totalTokenCount: 7 } }));
  const res = await send(key, "Bearer");
  expect(res.status).toBe(200);
  await res.text();
  expect((await db.getApiKeyPeriodUsage(key, "daily")).tokens).toBe(7);
  expect(adapter.get("SELECT promptTokens, completionTokens FROM usageHistory WHERE apiKey = ?", [key]))
    .toEqual({ promptTokens: 3, completionTokens: 2 });
});


it.each([false, true])("debits estimated input when no metadata arrives (interrupted: %s)", async (interrupted) => {
  const { key } = await db.createApiKey(`No Gemini metadata ${interrupted}`, "fixture", { limit: { type: "tokens", value: 5, reset: "daily" } });
  let controller;
  if (interrupted) {
    mocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream({ start(stream) {
      controller = stream;
      stream.enqueue(new TextEncoder().encode('data: {"candidates":[]}\n\n'));
    } }), { headers: { "Content-Type": "text/event-stream" } }));
  } else {
    mocks.fetch.mockResolvedValueOnce(Response.json({ candidates: data.candidates }));
  }
  const pending = send(key, "Bearer", interrupted);
  if (interrupted) {
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    controller.error(new Error("stopped before metadata"));
  }
  const response = await pending;
  if (interrupted) {
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: { message: "Gemini speech response did not complete" } });
  } else {
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ candidates: data.candidates });
  }
  const row = adapter.get("SELECT promptTokens, completionTokens, status, meta FROM usageHistory WHERE apiKey = ?", [key]);
  expect(row.promptTokens).toBeGreaterThanOrEqual(5);
  expect(row.completionTokens).toBe(0);
  expect(row.status).toBe(interrupted ? "interrupted" : "success");
  expect(JSON.parse(row.meta)).toMatchObject({ estimatedInputTokens: true });
  expect((await send(key, "Bearer", interrupted)).status).toBe(429);
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
});

it("denies an unexhausted USD cap even with pricing because usage may report only a total", async () => {
  await db.updatePricing({ gemini: { [model]: { input: 1, output: 2 } } });
  mocks.fetch.mockResolvedValueOnce(Response.json({ candidates: data.candidates, usageMetadata: { totalTokenCount: 5 } }));
  const { key } = await db.createApiKey("Gemini USD", "fixture", { limit: { type: "usd", value: 10, reset: "daily" } });
  const response = await send(key, "Bearer");
  expect(response.status).toBe(403);
  expect((await response.json()).error.code).toBe("usage_metering_unavailable");
  expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
  mocks.fetch.mockReset();
});

it("blocks a capped key after a failed native debit and replays it before checking the cap", async () => {
  const { key } = await db.createApiKey("Gemini storage failure", "fixture", { limit: { type: "tokens", value: 5, reset: "daily" } });
  const run = adapter.run.bind(adapter);
  const failed = vi.spyOn(adapter, "run").mockImplementation((sql, ...args) => {
    if (sql.startsWith("INSERT INTO usageDaily")) throw new Error("synthetic usage write failure");
    return run(sql, ...args);
  });
  try {
    const response = await send(key, "Bearer");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "usage_metering_unavailable" } });
    expect((await send(key, "Bearer")).status).toBe(503);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(await db.getApiKeyPeriodUsage(key, "daily")).toEqual({ cost: 0, tokens: 0 });
  } finally {
    failed.mockRestore();
  }
  expect((await send(key, "Bearer")).status).toBe(429);
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  expect((await db.getApiKeyPeriodUsage(key, "daily")).tokens).toBe(5);
  expect(adapter.get("SELECT COUNT(*) AS count FROM usageHistory WHERE apiKey = ?", [key]).count).toBe(1);
});


it.each([false, true])("withholds the complete %s response until its capped debit commits", async (stream) => {
  const { key } = await db.createApiKey(`Withhold ${stream}`, "fixture", { limit: { type: "tokens", value: 5, reset: "daily" } });
  const wire = stream ? `data: ${JSON.stringify(data)}\n\n` : JSON.stringify(data);
  mocks.fetch.mockResolvedValueOnce(new Response(wire, { headers: { "Content-Type": stream ? "text/event-stream" : "application/json" } }));
  const usageDb = await import("@/lib/usageDb.js");
  const save = usageDb.saveRequestUsage;
  let release;
  const latch = new Promise((resolve) => { release = resolve; });
  const write = vi.spyOn(usageDb, "saveRequestUsage").mockImplementation(async (...args) => {
    await latch;
    return save(...args);
  });
  try {
    let returned = false;
    const pending = send(key, "Bearer", stream).then((res) => { returned = true; return res; });
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    expect(returned).toBe(false);
    expect((await db.getApiKeyPeriodUsage(key, "daily")).tokens).toBe(0);
    release();
    const response = await pending;
    expect(response.status).toBe(200);
    expect((await db.getApiKeyPeriodUsage(key, "daily")).tokens).toBe(5);
    expect(await response.text()).toBe(wire);
  } finally {
    release();
    write.mockRestore();
  }
});

it("still releases uncapped SSE audio before the upstream body completes", async () => {
  const { key } = await db.createApiKey("Uncapped immediate audio", "fixture");
  const first = `data: ${JSON.stringify({ candidates: data.candidates })}\n\n`;
  let source;
  const encoder = new TextEncoder();
  mocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) {
    source = controller;
    controller.enqueue(encoder.encode(first));
  } }), { headers: { "Content-Type": "text/event-stream" } }));
  const response = await send(key, "Bearer", true);
  const reader = response.body.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(first);
  source.enqueue(encoder.encode(`data: ${JSON.stringify({ usageMetadata: usage })}\n\n`));
  source.close();
  await reader.read();
  expect((await reader.read()).done).toBe(true);
  expect((await db.getApiKeyPeriodUsage(key, "daily")).tokens).toBe(5);
}, 1500);

it("rejects a capped response beyond the buffer limit without releasing audio", async () => {
  const { key } = await db.createApiKey("Oversize capped TTS", "fixture", { limit: { type: "tokens", value: 5, reset: "daily" } });
  const chunk = new Uint8Array(1024 * 1024).fill(65);
  const cancel = vi.fn();
  mocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream({ pull(controller) { controller.enqueue(chunk); }, cancel })));
  const response = await send(key, "Bearer");
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: { message: "Gemini speech response did not complete" } });
  expect(cancel).toHaveBeenCalledTimes(1);
  expect((await db.getApiKeyPeriodUsage(key, "daily")).tokens).toBeGreaterThanOrEqual(5);
});
