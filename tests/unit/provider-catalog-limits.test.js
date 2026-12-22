import { afterEach, expect, it, vi } from "vitest";
import { MAX_CATALOG_RESPONSE_BYTES, MAX_NORMALIZED_CATALOG_BYTES } from "open-sse/utils/catalogResponse.js";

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
