import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ connections: vi.fn(), key: vi.fn(), fetch: vi.fn() }));
vi.mock("@/lib/localDb", () => ({ getProviderConnections: mocks.connections }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: mocks.key }));
import { GET } from "@/app/api/v1/audio/voices/route.js";

const request = () => new Request("https://router.example/v1/audio/voices?provider=deepgram&lang=en", {
  headers: { Authorization: "Bearer fixture" },
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.connections.mockResolvedValue([
    { provider: "deepgram", id: "excluded", apiKey: "never-use" },
    { provider: "deepgram", id: "included", apiKey: "permitted" },
  ]);
  mocks.fetch.mockImplementation(async () => Response.json({ tts: [{ canonical_name: "aura-test-en", languages: ["en"] }] }));
});
afterEach(() => vi.unstubAllGlobals());

it("uses only the caller's permitted active account and the fixed provider URL", async () => {
  mocks.key.mockResolvedValue({ id: "key", access: { restricted: true, allowedConnections: ["included"] } });
  const response = await GET(request());
  expect(response.status).toBe(200);
  expect((await response.json()).data[0].id).toBe("aura-test-en");
  expect(mocks.fetch.mock.calls).toEqual([["https://api.deepgram.com/v1/models", { headers: { Authorization: "Token permitted" } }]]);
});

it.each([{ allowedConnections: ["missing"] }, { allowedProviders: ["elevenlabs"] }])("rejects excluded scope before a network call: %j", async (scope) => {
  mocks.key.mockResolvedValue({ id: "key", access: { restricted: true, ...scope } });
  expect((await GET(request())).status).toBe(403);
  expect(mocks.fetch).not.toHaveBeenCalled();
});
