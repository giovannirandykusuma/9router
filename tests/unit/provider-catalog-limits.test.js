import { afterEach, expect, it, vi } from "vitest";
import { MAX_CATALOG_RESPONSE_BYTES, MAX_NORMALIZED_CATALOG_BYTES } from "open-sse/utils/catalogResponse.js";

const compatible = vi.hoisted(() => ({ provider: "openai-compatible-test", id: "test", apiKey: "test", isActive: true,
  providerSpecificData: { baseUrl: "https://example.invalid/v1", prefix: "compat" } }));
vi.mock("@/models", () => ({ getProviderConnectionById: async () => compatible }));
vi.mock("@/lib/localDb", () => ({ getProviderConnections: async () => [compatible], getCombos: async () => [],
  getCustomModels: async () => [], getModelAliases: async () => ({}) }));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({ opencode: ["*"] }) }));
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { GET as dashboardModels } from "@/app/api/providers/[id]/models/route.js";

const mocks = vi.hoisted(() => ({
  previous: { provider: "ollama-local", models: [{ id: "known-good" }], syncedAt: 1 },
  save: vi.fn(),
}));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({
  getProviderConnections: vi.fn(async () => [{ id: "test", provider: "ollama-local" }]),
  readProviderCatalogs: vi.fn(async () => new Map([["ollama-local", mocks.previous]])),
  saveProviderCatalog: mocks.save,
}));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: vi.fn(async () => null) }));
// Load discovery (and its fetch patch) before installing per-test mocks.
import "@/lib/modelCatalog/discovery.js";
import { getProviderCatalog } from "@/lib/modelCatalog/sync.js";

afterEach(() => vi.unstubAllGlobals());

it("cancels a decoded body over the limit and preserves the saved snapshot", async () => {
  const cancel = vi.fn();
  // No trustworthy Content-Length (e.g. chunked or compressed upstream).
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(MAX_CATALOG_RESPONSE_BYTES));
      controller.enqueue(new Uint8Array(1));
    },
    cancel,
  });
  const fetch = vi.fn(async () => new Response(stream));
  vi.stubGlobal("fetch", fetch);
  const result = await getProviderCatalog("ollama-local", true);
  expect(fetch).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ ...mocks.previous, warning: expect.stringContaining("last saved") });
  expect(mocks.save).not.toHaveBeenCalled();
});

it("preserves the saved snapshot when a decoded response expands during normalization", async () => {
  const name = "é".repeat(MAX_NORMALIZED_CATALOG_BYTES / 3);
  const payload = JSON.stringify({ models: [{ name }] });
  expect(Buffer.byteLength(payload)).toBeLessThan(MAX_CATALOG_RESPONSE_BYTES);
  const fetch = vi.fn(async () => new Response(payload));
  vi.stubGlobal("fetch", fetch);
  const result = await getProviderCatalog("ollama-local", true);
  expect(fetch).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ ...mocks.previous, warning: expect.stringContaining("last saved") });
  expect(mocks.save).not.toHaveBeenCalled();
});

it("does not publish a partial MiniMax catalog if one endpoint overflows", async () => {
  const { resolveMiniMaxModels } = await import("open-sse/services/minimaxModels.js");
  const connection = { apiKey: "synthetic-minimax-key" };
  const first = await resolveMiniMaxModels(connection, async () => Response.json({ data: [{ id: "known-good" }] }));
  expect(first.models).toContainEqual(expect.objectContaining({ id: "known-good" }));
  const refresh = await resolveMiniMaxModels(connection, async url => url.includes("/anthropic/")
    ? new Response(" ".repeat(MAX_CATALOG_RESPONSE_BYTES + 1))
    : Response.json({ data: [{ id: "partial" }] }), true);
  expect(refresh).toBeNull();
  expect(await resolveMiniMaxModels(connection)).toBe(first);
});


it.each(["openai", "anthropic"])("bounds compatible %s dashboard bodies on success and error", async provider => {
  compatible.provider = `${provider}-compatible-test`;
  for (const status of [200, 503]) {
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify({ data: [{ id: "untrusted", ignored: "x".repeat(MAX_CATALOG_RESPONSE_BYTES) }] }))); },
      pull(controller) { controller.close(); },
      cancel,
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status, headers: { "content-length": String(MAX_CATALOG_RESPONSE_BYTES + 100) } })));
    const result = await dashboardModels(new Request("http://localhost/api/providers/test/models"), { params: { id: "test" } });
    expect(result.ok).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
  }
});

it("rejects normalized gateway compatible model IDs over the snapshot budget", async () => {
  compatible.provider = "openai-compatible-test";
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [{ id: "known" }] })));
  expect((await buildModelsList(["llm"])).some(model => model.id === "compat/known")).toBe(true);
  const id = "x".repeat(MAX_NORMALIZED_CATALOG_BYTES);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [{ id }] })));
  expect((await buildModelsList(["llm"])).some(model => model.id === `compat/${id}`)).toBe(false);
});

it("keeps the MiniMax cache when its normalized list exceeds the size limit", async () => {
  const { resolveMiniMaxModels } = await import("open-sse/services/minimaxModels.js");
  const connection = { apiKey: "minimax-normalized-limit" };
  const first = await resolveMiniMaxModels(connection, async () => Response.json({ data: [{ id: "known-good" }] }));
  const refresh = await resolveMiniMaxModels(connection, async () => Response.json({ data: [{ id: "x".repeat(575_000) }] }), true);
  expect(refresh).toBeNull();
  expect(await resolveMiniMaxModels(connection)).toBe(first);
});


it("does not replace Kilo's last free-model list with oversized normalized output", async () => {
  const { GET } = await import("@/app/api/providers/kilo/free-models/route.js");
  const t0 = Date.now();
  const now = vi.spyOn(Date, "now").mockReturnValue(t0);
  const model = { id: "known", name: "Known", isFree: true, context_length: 0 };
  vi.stubGlobal("fetch", vi.fn()
    .mockImplementationOnce(async () => Response.json({ data: [model] }))
    .mockImplementationOnce(async () => Response.json({ data: [{ ...model, id: "x".repeat(MAX_NORMALIZED_CATALOG_BYTES) }] })));
  try {
    expect(await (await GET()).json()).toMatchObject({ models: [model], cached: false });
    now.mockReturnValue(t0 + 61 * 60_000);
    expect(await (await GET()).json()).toMatchObject({ models: [model], cached: true });
  } finally {
    now.mockRestore();
  }
});
