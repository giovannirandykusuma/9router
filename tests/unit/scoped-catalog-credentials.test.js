import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getApiKeyByKey: vi.fn(), getProviderConnections: vi.fn(),
  resolveCopilot: vi.fn(), updateProviderCredentials: vi.fn(), fetch: vi.fn() }));
vi.mock("@/lib/localDb", () => ({ getProviderConnections: mocks.getProviderConnections, getCombos: async () => [],
  getCustomModels: async () => [], getModelAliases: async () => ({}) }));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: mocks.getApiKeyByKey }));
vi.mock("@/sse/services/tokenRefresh", () => ({ updateProviderCredentials: mocks.updateProviderCredentials }));
vi.mock("open-sse/services/copilotModels.js", () => ({ resolveCopilotModels: mocks.resolveCopilot }));

import { GET } from "@/app/api/v1/models/route.js";
import { GET as GET_DETAIL } from "@/app/api/v1/models/[...model]/route.js";

const request = (suffix = "") => new Request(`http://router.test/v1/models${suffix}`, { headers: { "x-goog-api-key": "fixture-key" } });
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.fetch.mockImplementation(async () => Response.json({ data: [{ id: "MiniMax-M4" }] }));
  mocks.getProviderConnections.mockResolvedValue([
    { id: "excluded-minimax", provider: "minimax", apiKey: "fixture-private", isActive: true },
    { id: "excluded-github", provider: "github", accessToken: "fixture-private", refreshToken: "fixture-refresh", isActive: true },
    { id: "allowed-minimax", provider: "minimax", apiKey: "fixture-allowed", isActive: true },
  ]);
  mocks.resolveCopilot.mockImplementation(async (_credentials, options) => {
    await options.onCredentialsRefreshed({ copilotToken: "fixture-refreshed" });
    return { models: [{ id: "copilot-fixture" }] };
  });
});
afterEach(() => vi.unstubAllGlobals());

it.each([false, true])("only uses the allowed account before any live lookup (detail: %s)", async (detail) => {
  if (detail) {
    const connections = await mocks.getProviderConnections();
    connections[2].apiKey = "fixture-allowed-detail";
    mocks.getProviderConnections.mockResolvedValue(connections);
  }
  mocks.getApiKeyByKey.mockResolvedValue({ id: "key", access: { restricted: true, allow: [], allowedProviders: ["minimax"], allowedConnections: ["allowed-minimax"] } });
  const res = detail ? await GET_DETAIL(request("/minimax/MiniMax-M4"), { params: { model: ["minimax", "MiniMax-M4"] } }) : await GET(request());
  expect(res.status).toBe(200);
  expect(mocks.fetch).toHaveBeenCalled();
  for (const [url, init] of mocks.fetch.mock.calls) {
    expect(url).toMatch(/^https:\/\/api\.minimax\.io\//);
    const headers = new Headers(init.headers);
    expect(headers.get("authorization") || headers.get("x-api-key")).toMatch(/^(Bearer )?fixture-allowed(?:-detail)?$/);
  }
  expect(mocks.resolveCopilot).not.toHaveBeenCalled();
  expect(mocks.updateProviderCredentials).not.toHaveBeenCalled();
});

it("returns a key denial before reading provider credentials", async () => {
  mocks.getApiKeyByKey.mockResolvedValue({ id: "expired", expiresAt: "2000-01-01T00:00:00Z", access: { restricted: false } });
  expect((await GET(request())).status).toBe(401);
  expect(mocks.getProviderConnections).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.updateProviderCredentials).not.toHaveBeenCalled();
});


it("does not contact the network or refresh tokens when every account is excluded", async () => {
  mocks.getApiKeyByKey.mockResolvedValue({ id: "key", access: { restricted: true, allow: [], allowedConnections: ["unknown-account"] } });
  const response = await GET(request());
  expect(response.status).toBe(200);
  expect((await response.json()).data).toEqual([]);
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.resolveCopilot).not.toHaveBeenCalled();
  expect(mocks.updateProviderCredentials).not.toHaveBeenCalled();
});
