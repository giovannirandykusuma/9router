import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => Object.fromEntries([
  "chat", "tts", "stt", "video", "search", "fetch", "credentials",
].map((name) => [name, vi.fn()])));
vi.mock("@/sse/services/auth.js", () => ({
  extractApiKey: (request) => request.headers.get("x-api-key"),
  isValidApiKey: async () => true,
  getProviderCredentials: mocks.credentials,
  clearAccountError: async () => {}, markAccountUnavailable: async () => ({}),
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_provider, credentials) => credentials,
  updateProviderCredentials: async () => {},
}));
vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({}), getCombos: async () => [] }));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async (target) => ({ provider: target.split("/")[0], model: target.split("/").slice(1).join("/") }),
  getComboModels: async () => null,
}));
vi.mock("@/shared/utils/ssrfGuard.js", () => ({ assertPublicUrlResolved: async () => {} }));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.chat }));
vi.mock("open-sse/handlers/ttsCore.js", () => ({ handleTtsCore: mocks.tts }));
vi.mock("open-sse/handlers/sttCore.js", () => ({ handleSttCore: mocks.stt }));
vi.mock("open-sse/handlers/videoCore.js", () => ({ handleVideoProxyCore: mocks.video, getVideoConfig: () => ({}), sanitizeSecrets: (s) => s }));
vi.mock("open-sse/handlers/search/index.js", () => ({ handleSearchCore: mocks.search }));
vi.mock("open-sse/handlers/fetch/index.js", () => ({ handleFetchCore: mocks.fetch }));

let dir, db, adapter;
let handleChat, handleTts, handleStt, handleVideoCreate, handleSearch, handleFetch;
const previousDir = process.env.DATA_DIR;
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-paid-usage-"));
  process.env.DATA_DIR = dir;
  delete globalThis._dbAdapter;
  db = await import("@/lib/db/index.js");
  adapter = await (await import("@/lib/db/driver.js")).getAdapter();
  ({ handleChat } = await import("@/sse/handlers/chat.js"));
  ({ handleTts } = await import("@/sse/handlers/tts.js"));
  ({ handleStt } = await import("@/sse/handlers/stt.js"));
  ({ handleVideoCreate } = await import("@/sse/handlers/videoGeneration.js"));
  ({ handleSearch } = await import("@/sse/handlers/search.js"));
  ({ handleFetch } = await import("@/sse/handlers/fetch.js"));
});
afterAll(() => {
  adapter?.close();
  delete globalThis._dbAdapter;
  if (previousDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDir;
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  vi.resetAllMocks();
  mocks.credentials.mockResolvedValue({ connectionId: "paid-fixture", apiKey: "upstream-fixture" });
});

const routes = {
  tts: ["audio/speech", (request) => handleTts(request), { model: "elevenlabs/voice", input: "fixture" }],
  stt: ["audio/transcriptions", (request) => handleStt(request), () => {
    const form = new FormData();
    form.set("model", "deepgram/nova-3");
    form.set("file", new File(["fixture"], "fixture.wav", { type: "audio/wav" }));
    return form;
  }],
  video: ["videos", (request) => handleVideoCreate(request, "generate"), { model: "xai/grok-imagine-video" }],
  search: ["search", (request) => handleSearch(request), { provider: "tavily", query: "fixture" }],
  fetch: ["web/fetch", (request) => handleFetch(request), { provider: "tavily", url: "https://example.com" }],
};

function send(route, key, overrides) {
  const [endpoint, handler, input] = routes[route];
  const headers = { "x-api-key": key };
  if (typeof input !== "function") headers["Content-Type"] = "application/json";
  return handler(new Request(`https://router.example/v1/${endpoint}`, { method: "POST", headers,
    body: typeof input === "function" ? input() : JSON.stringify({ ...input, ...overrides }) }));
}

it.each([
  ["tts", { providerCredits: 12 }], ["stt", { audioSeconds: 2.4 }], ["video", { jobsAccepted: 1 }],
])("attributes available %s units to the caller and selected account", async (route, units) => {
  const { key, id } = await db.createApiKey(`unit ${route}`, "fixture");
  mocks[route].mockResolvedValue({ success: true, response: Response.json({ ok: true }),
    billableUnits: route === "video" ? undefined : units });
  expect((await send(route, key)).status).toBe(200);
  const row = await vi.waitFor(() => {
    const saved = adapter.get("SELECT apiKeyId, connectionId, endpoint, meta FROM usageHistory WHERE apiKey = ?", [key]);
    expect(saved).toBeDefined();
    return saved;
  });
  expect(row).toMatchObject({ apiKeyId: id, connectionId: "paid-fixture", endpoint: `/v1/${routes[route][0]}` });
  expect(JSON.parse(row.meta)).toEqual(units);
});

it.each(["search", "fetch"])("records flat-rate %s cost and enforces the next USD limit", async (route) => {
  const { key } = await db.createApiKey(`USD ${route}`, "fixture", { limit: { type: "usd", value: 0.008, reset: "daily" } });
  mocks[route].mockResolvedValue({ success: true, response: Response.json({}), data: { usage: { [`${route}_cost_usd`]: 0.008 } } });
  expect((await send(route, key)).status).toBe(200);
  expect((await db.getApiKeyPeriodUsage(key, "daily")).cost).toBeCloseTo(0.008);
  expect((await send(route, key)).status).toBe(429);
  expect(mocks[route]).toHaveBeenCalledTimes(1);
});

it.each([
  ["tts", "usd"], ["stt", "tokens"], ["video", "usd"], ["search", "tokens"], ["fetch", "tokens"],
  ["search", "usd", "tinyfish"], ["fetch", "usd", "jina-reader"],
])("rejects unmeterable %s with a %s limit before upstream work (%s)", async (route, type, provider) => {
  const { key } = await db.createApiKey(`blocked ${route} ${type}`, "fixture", { limit: { type, value: 10, reset: "daily" } });
  const response = await send(route, key, provider ? { provider } : undefined);
  expect(response.status).toBe(403);
  expect((await response.json()).error.code).toBe("usage_metering_unavailable");
  expect(mocks.credentials).not.toHaveBeenCalled();
  expect(mocks[route]).not.toHaveBeenCalled();
});

it.each(["search", "fetch"])("blocks capped %s while its debit cannot be committed and recovers when storage returns", async (route) => {
  const { key } = await db.createApiKey(`Storage failure ${route}`, "fixture", { limit: { type: "usd", value: 0.008, reset: "daily" } });
  const run = adapter.run.bind(adapter);
  const failed = vi.spyOn(adapter, "run").mockImplementation((sql, ...args) => {
    if (sql.startsWith("INSERT INTO usageDaily")) throw new Error("synthetic write failure after history insert");
    return run(sql, ...args);
  });
  try {
    for (let i = 0; i < 2; i++) {
      const denied = await send(route, key);
      expect(denied.status).toBe(503);
      expect((await denied.json()).error.code).toBe("usage_metering_unavailable");
    }
    expect(mocks[route]).not.toHaveBeenCalled();
    expect((await db.getApiKeyPeriodUsage(key, "daily")).cost).toBe(0);
  } finally {
    failed.mockRestore();
  }
  mocks[route].mockImplementation(async () => {
    expect((await db.getApiKeyPeriodUsage(key, "daily")).cost).toBeCloseTo(0.008);
    return { success: true, response: Response.json({}), data: {} };
  });
  expect((await send(route, key)).status).toBe(200);
  expect((await send(route, key)).status).toBe(429);
  expect(mocks[route]).toHaveBeenCalledTimes(1);
  expect(adapter.get("SELECT COUNT(*) AS count FROM usageHistory WHERE apiKey = ?", [key]).count).toBe(1);
});

it("checks the shared USD cap in the debit transaction for overlapping search and fetch", async () => {
  const { key } = await db.createApiKey("Concurrent web cap", "fixture", { limit: { type: "usd", value: 0.008, reset: "daily" } });
  for (const route of ["search", "fetch"]) {
    mocks[route].mockImplementation(async () => ({ success: true, response: Response.json({}), data: {} }));
  }
  const responses = await Promise.all([send("search", key), send("fetch", key)]);
  expect(responses.map((res) => res.status).sort()).toEqual([200, 429]);
  expect(mocks.search.mock.calls.length + mocks.fetch.mock.calls.length).toBe(1);
  expect((await db.getApiKeyPeriodUsage(key, "daily")).cost).toBeCloseTo(0.008);
});


it.each(["search", "fetch", "tts", "stt", "video"])("does not wait for an uncapped %s usage write", async (route) => {
  const { key } = await db.createApiKey(`Best effort ${route}`, "fixture");
  const usageDb = await import("@/lib/usageDb.js");
  const stuck = vi.spyOn(usageDb, "saveRequestUsage").mockReturnValue(new Promise(() => {}));
  try {
    mocks[route].mockResolvedValue({ success: true, response: Response.json({ ok: true }), data: {} });
    expect((await send(route, key)).status).toBe(200);
    expect(stuck).toHaveBeenCalledTimes(1);
  } finally {
    stuck.mockRestore();
  }
}, 1500);

it("keeps failed/missing prices unknown and uses a snapshot without reading pricing after dispatch", async () => {
  const { resolveUsdCapPricing } = await import("@/sse/services/usdCapPricing.js");
  const { queryReport } = await import("@/lib/usage-reports/query.js");
  const { saveUsageStats } = await import("open-sse/handlers/chatCore/requestDetail.js");
  const model = "pricing-contact-fixture";
  await db.updatePricing({ openai: { [model]: { input: 2, output: 4 }, "explicit-free-fixture": { input: 0, output: 0 } } });
  const { pricingSnapshot } = await resolveUsdCapPricing({ limit: { type: "usd" } }, "openai", model);
  const tokens = { prompt_tokens: 5, completion_tokens: 10 };
  const { normalizeFilters } = await import("@/lib/usage-reports/filters.js");
  const today = new Date().toISOString().slice(0, 10);
  const { saveRequestUsage } = await import("@/lib/usageDb.js");
  await saveRequestUsage({ provider: "openai", model: "unpriced-usage-fixture", tokens });
  await saveRequestUsage({ provider: "openai", model: "explicit-free-fixture", tokens });
  const all = adapter.all.bind(adapter);
  const failingPricing = vi.spyOn(adapter, "all").mockImplementation((sql, params) => {
    if (params?.[0] === "pricing") throw new Error("synthetic post-dispatch pricing failure");
    return all(sql, params);
  });
  try {
    await saveRequestUsage({ provider: "openai", model: "failed-pricing-fixture", tokens });
    saveUsageStats({ provider: "openai", model, tokens, pricingSnapshot, silent: true });
    await vi.waitFor(() => expect(adapter.get("SELECT cost FROM usageHistory WHERE model = ?", [model])?.cost).toBeCloseTo(0.00005));
  } finally {
    failingPricing.mockRestore();
  }
  const report = queryReport(adapter, normalizeFilters(new URLSearchParams({ startDate: today, endDate: today, timezone: "UTC" })));
  const costs = new Map(report.byModel.map((row) => [row.model, row.cost]));
  expect(costs.get("unpriced-usage-fixture")).toBeNull();
  expect(costs.get("failed-pricing-fixture")).toBeNull();
  expect(costs.get("explicit-free-fixture")).toBe(0);
  expect(costs.get(model)).toBeCloseTo(0.00005);
});


it.each(["openai-compatible-chat-fixture", "anthropic-compatible-fixture", "legacy-custom-fixture"])(
  "requires exact configured USD pricing for custom node %s but preserves other routing", async (provider) => {
    await db.createProviderNode({ id: provider, type: "openai-compatible", name: provider, prefix: provider,
      baseUrl: "https://example.invalid", apiType: "chat" });
    const model = "gpt-4o";
    const { getPricingForModel } = await import("@/lib/db/repos/pricingRepo.js");
    expect(Number.isFinite((await getPricingForModel(provider, model))?.input)).toBe(true);
    expect(await getPricingForModel(provider, "cline-free/gpt-4o", { exactForNodes: true })).toBeNull();
    await db.updatePricing({ [provider]: { "gpt-4*": { input: 2, output: 3 }, "other-model": { input: 0, output: 0 } } });
    const usd = await db.createApiKey(`${provider} USD`, "fixture", { limit: { type: "usd", value: 1, reset: "daily" } });
    const tokens = await db.createApiKey(`${provider} tokens`, "fixture", { limit: { type: "tokens", value: 20, reset: "daily" } });
    const uncapped = await db.createApiKey(`${provider} uncapped`, "fixture");
    const sendChat = (key) => handleChat(new Request("https://router.example/v1/chat/completions", {
      method: "POST", headers: { "Content-Type": "application/json", "x-api-key": key },
      body: JSON.stringify({ model: `${provider}/${model}`, messages: [{ role: "user", content: "fixture" }] }),
    }));
    mocks.chat.mockImplementation(async () => ({ success: true, response: Response.json({ ok: true }) }));
    const denied = await sendChat(usd.key);
    expect(denied.status).toBe(403);
    expect((await denied.json()).error.code).toBe("model_pricing_unavailable");
    expect(mocks.credentials).not.toHaveBeenCalled();
    expect(mocks.chat).not.toHaveBeenCalled();
    for (const key of [uncapped.key, tokens.key]) expect((await sendChat(key)).status).toBe(200);
    expect(mocks.chat.mock.calls.every(([call]) => call.pricingSnapshot === undefined)).toBe(true);
    await db.updatePricing({ [provider]: { [model]: { input: 0, output: 0 } } });
    expect((await sendChat(usd.key)).status).toBe(200);
    const [{ pricingSnapshot }] = mocks.chat.mock.lastCall;
    expect(pricingSnapshot).toEqual({ input: 0, output: 0 });
    const { saveRequestUsage } = await import("@/lib/usageDb.js");
    await saveRequestUsage({ provider, model, apiKey: usd.key, tokens: { prompt_tokens: 4, completion_tokens: 3 }, pricingSnapshot });
    expect(adapter.get("SELECT cost FROM usageHistory WHERE apiKey = ?", [usd.key]).cost).toBe(0);
  },
);
