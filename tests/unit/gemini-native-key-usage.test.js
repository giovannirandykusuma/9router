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

it.each([false, true])("records successful native TTS once and enforces the next spend cap (stream: %s)", async (stream) => {
  const { key } = await db.createApiKey(`Spend ${stream}`, "fixture", { limit: { type: "tokens", value: 5, reset: "daily" } });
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
  const denied = await send(key, "x-goog-api-key", stream);
  expect(denied.status).toBe(429);
  expect((await denied.json()).error.code).toBe("quota_exceeded");
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
});

it("rejects conflicting credentials before validating, metering, or looking up a provider", async () => {
  const { key } = await db.createApiKey("conflict", "fixture", { rpmLimit: 1 });
  expect((await send(key, "query", false, { "x-api-key": "fixture-conflicting" })).status).toBe(400);
  expect(mocks.validate).not.toHaveBeenCalled();
  expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  expect((await send(key, "query")).status).toBe(200);
});


it("uses recorded Gemini TTS tokens for USD limits when model pricing is configured", async () => {
  await db.updatePricing({ gemini: { [model]: { input: 1, output: 2 } } });
  const { key } = await db.createApiKey("USD", "fixture", { limit: { type: "usd", value: 0.000006, reset: "daily" } });
  const first = await send(key, "x-goog-api-key");
  expect(first.status).toBe(200);
  await first.json();
  expect((await db.getApiKeyPeriodUsage(key, "daily")).cost).toBeCloseTo(0.000007, 12);
  expect((await send(key, "x-goog-api-key")).status).toBe(429);
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
});
