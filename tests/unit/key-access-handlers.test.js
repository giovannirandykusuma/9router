// Per-API-key access control: every /v1 handler type is wired to the gate, the
// gate runs before any credential lookup, and a restricted key calling an allowed
// combo keeps combo failover (real combo.js).
import { describe, it, expect, vi, beforeEach } from "vitest";

const fx = vi.hoisted(() => ({
  combos: [
    { id: "c1", name: "Main", models: ["openai/model-a", "openai/model-b"] },
  ],
  keys: {},
  settings: {},
}));
const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  handleChatCore: vi.fn(),
  handleSystemoneCore: vi.fn(),
  pricing: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback", ...fx.settings }),
  getModelAliases: async () => ({}),
  getComboByName: async (name) => fx.combos.find((c) => c.name === name) || null,
  getProviderNodes: async () => [],
  getCombos: async () => fx.combos,
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => fx.combos }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async (k) => fx.keys[k] || null, getApiKeyPeriodUsage: async () => ({ cost: 0, tokens: 0 }) }));
vi.mock("@/lib/db/repos/pricingRepo.js", async (original) => ({ ...(await original()), getPricingForModel: mocks.pricing }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", async () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(),
  extractApiKey: (await import("@/shared/utils/clientApiKey.js")).extractClientApiKey,
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_p, c) => c,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));
vi.mock("open-sse/handlers/systemoneCore.js", async (importOriginal) => ({ ...(await importOriginal()), handleSystemoneCore: mocks.handleSystemoneCore }));

const { POST: responses } = await import("../../src/app/api/v1/responses/route.js");
const { handleChat } = await import("../../src/sse/handlers/chat.js");
const { handleEmbeddings } = await import("../../src/sse/handlers/embeddings.js");
const { handleImageGeneration } = await import("../../src/sse/handlers/imageGeneration.js");
const { handleImageEdit } = await import("../../src/sse/handlers/imageEdit.js");
const { handleTts } = await import("../../src/sse/handlers/tts.js");
const { handleStt } = await import("../../src/sse/handlers/stt.js");
const { handleVideoCreate, handleVideoGet } = await import("../../src/sse/handlers/videoGeneration.js");
const { handleSearch } = await import("../../src/sse/handlers/search.js");
const { handleFetch } = await import("../../src/sse/handlers/fetch.js");
const { handleSystemone } = await import("../../src/sse/handlers/systemone.js");
const geminiRoute = await import("../../src/app/api/v1beta/models/[...path]/route.js");
const modelsRoute = await import("../../src/app/api/v1/models/route.js");
const modelsKindRoute = await import("../../src/app/api/v1/models/[...model]/route.js");

const enc = new TextEncoder();
const sse = (frames) => new Response(new ReadableStream({
  start(c) { for (const f of frames) c.enqueue(enc.encode(f)); c.close(); },
}), { status: 200, headers: { "Content-Type": "text/event-stream" } });
const ROLE = `data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n`;
const CONTENT = (t) => `data: {"id":"x","choices":[{"index":0,"delta":{"content":"${t}"},"finish_reason":null}]}\n\n`;
const DONE = `data: [DONE]\n\n`;

const auth = (k) => (k ? { Authorization: `Bearer ${k}` } : {});
const post = (path, body, k, extra = {}) => new Request(`http://localhost${path}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...auth(k), ...extra },
  body: JSON.stringify(body),
});

beforeEach(() => {
  vi.clearAllMocks();
  fx.settings = {};
  fx.combos = [{ id: "c1", name: "Main", models: ["openai/model-a", "openai/model-b"] }];
  fx.keys = {
    "sk-open": { id: "o", name: "open", isActive: true, access: { restricted: false, allow: [] } },
    "sk-combo": { id: "c", name: "combo", isActive: true, access: { restricted: true, allow: ["Main"] } },
    "sk-b": { id: "b", name: "b", isActive: true, access: { restricted: true, allow: ["openai/model-b"] } },
    "sk-empty": { id: "e", name: "empty", isActive: true, access: { restricted: true, allow: [] } },
    "sk-media": {
      id: "m", name: "media", isActive: true,
      access: {
        restricted: true,
        allow: ["openai/text-embedding-3-small", "openai/dall-e-3", "openai/tts-1", "openai/whisper-1",
          "xai/grok-imagine-video", "tavily", "openai/gpt-4o", "gemini/gemini-2.5-flash-preview-tts"],
      },
    },
  };
  mocks.getProviderCredentials.mockResolvedValue(null);
  // model-a always fails upstream (500), so a combo of [model-a, model-b] only
  // succeeds by failing over to model-b.
  mocks.handleChatCore.mockImplementation(async ({ modelInfo }) => (modelInfo.model === "model-a"
    ? {
      success: false, status: 500, error: "upstream error",
      response: new Response(JSON.stringify({ error: { message: "upstream error" } }), { status: 500, headers: { "Content-Type": "application/json" } }),
    }
    : { success: true, response: sse([ROLE, CONTENT(`from-${modelInfo.model}`), DONE]) }));
});

const chat = (model, k) => handleChat(post("/v1/chat/completions", { model, stream: true, messages: [{ role: "user", content: "hi" }] }, k));

describe("chat (/v1/chat/completions, /v1/messages, /v1/responses all use handleChat)", () => {
  beforeEach(() => mocks.getProviderCredentials.mockResolvedValue({ connectionId: "conn", connectionName: "mock" }));

  it("unrestricted key reaches the provider for the combo and models", async () => {
    for (const m of ["Main", "openai/model-b"]) {
      expect((await chat(m, "sk-open")).status).toBe(200);
    }
    expect((await chat("openai/model-a", "sk-open")).status).toBe(500); // provider error, not a 403
  });
  it("restricted-to-combo key: combo 200, direct member and unlisted model 403 before any credential lookup", async () => {
    expect((await chat("Main", "sk-combo")).status).toBe(200);
    vi.clearAllMocks();
    for (const m of ["openai/model-a", "openai/model-b", "openai/gpt-4o"]) {
      const r = await chat(m, "sk-combo");
      expect(r.status).toBe(403);
    }
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
  it("restricted-to-model-B key: B 200; the combo containing B and model A are 403", async () => {
    expect((await chat("openai/model-b", "sk-b")).status).toBe(200);
    vi.clearAllMocks();
    // Bypass check: a per-member check would skip the failing model-a and serve
    // the combo from model-b. The combo itself is not listed, so it is a 403.
    expect((await chat("Main", "sk-b")).status).toBe(403);
    expect((await chat("openai/model-a", "sk-b")).status).toBe(403);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
  it("empty-list key: 403 on everything", async () => {
    for (const m of ["Main", "openai/model-a", "openai/model-b"]) expect((await chat(m, "sk-empty")).status).toBe(403);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
  it("carries key scope into nested smart-combo classifier calls", async () => {
    fx.combos = [
      { id: "outer", name: "Outer", models: ["Inner"] },
      { id: "inner", name: "Inner", models: ["codex/model-a", "codex/model-b"] },
    ];
    fx.settings = { comboStrategies: { Inner: { fallbackStrategy: "smart", routerModel: "openai/router", sessionSticky: false } } };
    fx.keys["sk-combo"].access = { restricted: true, allow: ["Outer"], allowedProviders: ["codex"], allowedConnections: ["king"] };
    await chat("Outer", "sk-combo");
    expect(mocks.getProviderCredentials).toHaveBeenCalled();
    expect(mocks.getProviderCredentials.mock.calls.every(([provider, _excluded, _model, options]) => provider === "codex" && options.allowedConnectionIds?.has("king"))).toBe(true);
    expect(mocks.handleSystemoneCore).not.toHaveBeenCalled();
  });
  it("preserves the account scope through combo failover", async () => {
    fx.keys["sk-combo"].access.allowedProviders = ["openai"];
    fx.keys["sk-combo"].access.allowedConnections = ["king"];
    expect((await chat("Main", "sk-combo")).status).toBe(200);
    expect(mocks.getProviderCredentials.mock.calls.length).toBeGreaterThan(1);
    for (const args of mocks.getProviderCredentials.mock.calls) expect(args[3]?.allowedConnectionIds).toEqual(new Set(["king"]));
  });
  it("restricted key on an allowed combo still fails over from an erroring member to the next", async () => {
    const r = await chat("Main", "sk-combo");
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).toContain("from-model-b");
    const tried = mocks.handleChatCore.mock.calls.map(([a]) => a.modelInfo.model);
    expect(tried).toEqual(["model-a", "model-b"]);
  });
  it("bypass check: a restricted key sent as x-goog-api-key on the Gemini-compatible route is still restricted", async () => {
    const res = await geminiRoute.POST(
      new Request("http://localhost/v1beta/models/openai/model-a:generateContent", {
        method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": "sk-b" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      }),
      { params: Promise.resolve({ path: ["openai", "model-a:generateContent"] }) },
    );
    expect(res.status).toBe(403);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
});

// Each non-chat handler: [name, call(model, key), allowedModel, deniedModel]
const handlers = [
  ["embeddings", (m, k) => handleEmbeddings(post("/v1/embeddings", { model: m, input: "x" }, k)), "openai/text-embedding-3-small", "openai/text-embedding-3-large"],
  ["image", (m, k) => handleImageGeneration(post("/v1/images/generations", { model: m, prompt: "x" }, k)), "openai/dall-e-3", "openai/gpt-image-1"],
  ["image-edit", (m, k) => {
    const fd = new FormData();
    fd.set("model", m);
    fd.set("prompt", "x");
    fd.set("image", new Blob([new Uint8Array(8)], { type: "image/png" }), "a.png");
    return handleImageEdit(new Request("http://localhost/v1/images/edits", { method: "POST", headers: auth(k), body: fd }));
  }, "openai/dall-e-3", "openai/gpt-image-1"],
  ["tts", (m, k) => handleTts(post("/v1/audio/speech", { model: m, input: "x" }, k)), "openai/tts-1", "openai/tts-1-hd"],
  ["stt", (m, k) => {
    const fd = new FormData();
    fd.set("model", m);
    fd.set("file", new Blob([new Uint8Array(4)], { type: "audio/wav" }), "a.wav");
    return handleStt(new Request("http://localhost/v1/audio/transcriptions", { method: "POST", headers: auth(k), body: fd }));
  }, "openai/whisper-1", "groq/whisper-large-v3"],
  ["video", (m, k) => handleVideoCreate(post("/v1/videos/generations", { model: m, prompt: "x" }, k), "generations"), "xai/grok-imagine-video", "xai/grok-imagine-video-pro"],
  ["search", (m, k) => handleSearch(post("/v1/search", { model: m, query: "x" }, k)), "tavily", "exa"],
  ["fetch", (m, k) => handleFetch(post("/v1/web/fetch", { model: m, url: "https://example.com" }, k)), "tavily", "firecrawl"],
  ["systemone", (m, k) => handleSystemone(post("/v1/systemone", { model: m, state: {}, questions: { q: "?" } }, k)), "openai/gpt-4o", "openai/gpt-4.1"],
  ["gemini-native-tts", (m, k) => geminiRoute.POST(
    new Request(`http://localhost/v1beta/models/${m}:generateContent`, {
      method: "POST", headers: { "Content-Type": "application/json", ...auth(k) },
      body: JSON.stringify({ contents: [{ parts: [{ text: "x" }] }], generationConfig: { responseModalities: ["AUDIO"] } }),
    }),
    { params: Promise.resolve({ path: [`${m}:generateContent`] }) },
  ), "gemini-2.5-flash-preview-tts", "gemini-2.5-pro-preview-tts"],
];

describe.each(handlers)("%s handler is wired", (_name, call, allowed, denied) => {
  it("denies an unlisted model with 403 before any credential lookup", async () => {
    const r = await call(denied, "sk-media");
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toContain(denied);
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });
  it("passes the exact account allowlist to credential selection", async () => {
    fx.keys["sk-media"].access.allowedConnections = ["king"];
    const r = await call(allowed, "sk-media");
    expect(r.status).not.toBe(403);
    expect(mocks.getProviderCredentials).toHaveBeenCalled();
    for (const args of mocks.getProviderCredentials.mock.calls) {
      expect(args[3]?.allowedConnectionIds).toEqual(new Set(["king"]));
    }
  });
  it("lets a listed model through to the credential lookup", async () => {
    const r = await call(allowed, "sk-media");
    expect(r.status).not.toBe(403);
    expect(mocks.getProviderCredentials).toHaveBeenCalled();
  });
  it("leaves an unrestricted key alone", async () => {
    const r = await call(denied, "sk-open");
    expect(r.status).not.toBe(403);
  });
  it("denies everything for the empty-list key", async () => {
    expect((await call(allowed, "sk-empty")).status).toBe(403);
  });
});

describe("account scopes on credentialless paths", () => {
  it("does not let a missing Ollama account fall back to localhost TTS", async () => {
    fx.keys["sk-media"].access = { restricted: true, allow: [], allowedProviders: ["ollama-local"], allowedConnections: ["deleted-account"] };
    const response = await handleTts(post("/v1/audio/speech", { model: "ollama-local/tts", input: "test" }, "sk-media"));
    expect(response.status).not.toBe(200);
    expect(mocks.getProviderCredentials).toHaveBeenCalledWith("ollama-local", expect.any(Set), "tts", { allowedConnectionIds: new Set(["deleted-account"]) });
  });
  it.each([
    ["tts", () => handleTts(post("/v1/audio/speech", { model: "edge-tts/en-US-AriaNeural", input: "test" }, "sk-media"))],
    ["image", () => handleImageGeneration(post("/v1/images/generations", { model: "sdwebui/test", prompt: "test" }, "sk-media"))],
    ["video", () => handleVideoCreate(post("/v1/videos/generations", { model: "veoaifree-web/test", prompt: "test" }, "sk-media"), "generations")],
  ])("does not bypass account scope for credentialless %s", async (_name, call) => {
    fx.keys["sk-media"].access = { restricted: true, allow: [], allowedProviders: [], allowedConnections: ["king"] };
    expect((await call()).status).toBe(403);
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });
});

describe("video polls fail closed without a verifiable model", () => {
  it.each(["sk-empty", "sk-b", "sk-media"])("denies %s before credentials", async (key) => {
    const response = await handleVideoGet(new Request("http://localhost/v1/videos/job?provider=xai", { headers: auth(key) }), "job");
    expect(response.status).toBe(403);
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });
  it("retains account scope for provider/account-only policies", async () => {
    fx.keys["sk-media"].access = { restricted: true, allow: [], allowedProviders: ["xai"], allowedConnections: ["king"] };
    await handleVideoGet(new Request("http://localhost/v1/videos/job?provider=xai", { headers: auth("sk-media") }), "job");
    expect(mocks.getProviderCredentials).toHaveBeenCalledWith("xai", null, null, { preferredConnectionId: null, allowedConnectionIds: new Set(["king"]) });
  });
});

describe("video: a body without a readable model is denied for restricted keys", () => {
  it("multipart / no model -> 403 for restricted, untouched for unrestricted", async () => {
    const noModel = (k) => handleVideoCreate(post("/v1/videos/generations", { prompt: "x" }, k), "generations");
    expect((await noModel("sk-media")).status).toBe(403);
    expect((await noModel("sk-open")).status).not.toBe(403);
  });
});

describe("/v1/models routes filter by key", () => {
  const list = async (k) => (await (await modelsRoute.GET(new Request("http://localhost/v1/models", { headers: auth(k) }))).json()).data.map((m) => m.id);

  it("unrestricted sees the full catalog; restricted keys see only their entries", async () => {
    const all = await list("sk-open");
    expect(all).toContain("Main");
    const someModel = all.find((id) => id.startsWith("openai/"));
    expect(someModel).toBeTruthy();
    fx.keys["sk-mix"] = { id: "x", name: "mix", isActive: true, access: { restricted: true, allow: ["Main", someModel.toUpperCase()] } };
    expect(await list("sk-mix")).toEqual(["Main", someModel]);
    expect(await list("sk-combo")).toEqual(["Main"]);
    expect(await list("sk-empty")).toEqual([]);
    expect(await list(null)).toEqual(all); // no key: unchanged (middleware governs remote access)
  });
  it("/v1/models/{kind} and single-model lookup are filtered too", async () => {
    const kind = async (k, path) => modelsKindRoute.GET(new Request(`http://localhost/v1/models/${path.join("/")}`, { headers: auth(k) }), { params: Promise.resolve({ model: path }) });
    const emb = await (await kind("sk-open", ["embedding"])).json();
    expect(emb.data.length).toBeGreaterThan(0);
    expect((await (await kind("sk-empty", ["embedding"])).json()).data).toEqual([]);
    const all = (await (await modelsRoute.GET(new Request("http://localhost/v1/models"))).json()).data;
    const one = all.find((m) => m.owned_by !== "combo").id;
    expect((await kind("sk-open", one.split("/"))).status).toBe(200);
    expect((await kind("sk-empty", one.split("/"))).status).toBe(404);
  });
});


it.each(["Bearer", "x-api-key", "x-goog-api-key", "query"])("meters chat and passes the same %s key to usage attribution", async (form) => {
  fx.settings.requireApiKey = true;
  const apiKey = `fixture-chat-rpm-${form}`;
  fx.keys[apiKey] = { ...fx.keys["sk-b"], rpmLimit: 1 };
  mocks.getProviderCredentials.mockResolvedValue({ connectionId: "conn" });
  const body = { model: "openai/model-b", messages: [{ role: "user", content: "fixture" }], stream: true };
  const send = () => handleChat(post(
    form === "query" ? `/v1/chat/completions?key=${apiKey}` : "/v1/chat/completions",
    body, form === "Bearer" ? apiKey : undefined,
    form !== "query" && form !== "Bearer" ? { [form]: apiKey } : {},
  ));
  const first = await send();
  expect(first.status).toBe(200);
  await first.text();
  const limited = await send();
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(mocks.handleChatCore).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ apiKey }));
});


it.each(["chat", "responses", "embeddings"])("denies an unpriced USD-capped %s model before using credentials", async (route) => {
  fx.keys["sk-open"] = { ...fx.keys["sk-open"], key: "sk-open", limit: { type: "usd", value: 1, reset: "daily" } };
  mocks.pricing.mockResolvedValueOnce(null);
  const model = "openai/unpriced-fixture";
  const result = route === "chat" ? await chat(model, "sk-open")
    : route === "responses" ? await responses(post("/v1/responses", { model, input: "hi" }, "sk-open"))
    : await handleEmbeddings(post("/v1/embeddings", { model, input: "hi" }, "sk-open"));
  expect(result.status).toBe(403);
  expect((await result.json()).error.code).toBe("model_pricing_unavailable");
  expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
});

it("fails closed on pricing lookup failure, then snapshots a known zero price", async () => {
  fx.keys["sk-open"] = { ...fx.keys["sk-open"], key: "sk-open", limit: { type: "usd", value: 1, reset: "daily" } };
  const prices = { input: 0, output: 0 };
  mocks.pricing.mockRejectedValueOnce(new Error("synthetic pricing read failure")).mockResolvedValueOnce(prices);
  mocks.getProviderCredentials.mockResolvedValue({ connectionId: "conn" });
  expect((await chat("openai/model-b", "sk-open")).status).toBe(503);
  expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  expect((await chat("openai/model-b", "sk-open")).status).toBe(200);
  expect(mocks.handleChatCore.mock.calls[0][0].pricingSnapshot).toEqual(prices);
  expect(mocks.handleChatCore.mock.calls[0][0].pricingSnapshot).not.toBe(prices);
});

it.each([null, { type: "tokens", value: 100, reset: "daily" }])("does not require pricing for chat with this limit: %j", async (limit) => {
  fx.keys["sk-open"] = { ...fx.keys["sk-open"], key: "sk-open", limit };
  mocks.getProviderCredentials.mockResolvedValue({ connectionId: "conn" });
  expect((await chat("openai/model-b", "sk-open")).status).toBe(200);
  expect(mocks.pricing).not.toHaveBeenCalled();
});
