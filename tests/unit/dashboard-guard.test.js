import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  nextResponse: Symbol("next"),
  jsonResponse: vi.fn((body, init) => ({
    status: init?.status || 200,
    body,
  })),
  getSettings: vi.fn(),
  validateApiKey: vi.fn(),
  validateGatewayKey: vi.fn(),
  getConsistentMachineId: vi.fn(),
  verifyDashboardAuthToken: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    next: vi.fn(() => mocks.nextResponse),
    json: mocks.jsonResponse,
    redirect: vi.fn((url) => ({ status: 307, url })),
  },
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  validateApiKey: mocks.validateApiKey,
  validateGatewayKey: mocks.validateGatewayKey,
}));

vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: mocks.getConsistentMachineId,
}));

vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardAuthToken: mocks.verifyDashboardAuthToken,
}));

const { proxy, __test__ } = await import("../../src/dashboardGuard.js");

const PEER_TOKEN = "peer-token-fixture";

function request(pathname, headers = {}) {
  const normalizedHeaders = new Headers(headers);
  return {
    nextUrl: { pathname, searchParams: new URL(`http://localhost${pathname}`).searchParams },
    headers: normalizedHeaders,
    cookies: { get: vi.fn(() => undefined) },
    url: `http://localhost${pathname}`,
  };
}

// A request that actually came through custom-server.js: peer IP stamped from the TCP
// socket and proven by the per-process secret.
function localRequest(pathname, headers = {}) {
  return request(pathname, { "x-9r-peer-token": PEER_TOKEN, "x-9r-real-ip": "127.0.0.1", ...headers });
}

describe("dashboard guard public LLM API access", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;
    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    mocks.validateApiKey.mockResolvedValue(false);
    mocks.getConsistentMachineId.mockResolvedValue("cli-token");
    mocks.verifyDashboardAuthToken.mockResolvedValue(false);
  });

  it("keeps custom model PATCH behind dashboard auth even with an LLM API key", async () => {
    const req = {
      ...request("/api/models/custom", { authorization: "Bearer llm-key" }),
      method: "PATCH",
    };
    mocks.validateApiKey.mockResolvedValue(true);
    expect(await proxy(req)).toMatchObject({ status: 401 });
    expect(mocks.validateApiKey).not.toHaveBeenCalled();

    req.cookies.get.mockReturnValue({ value: "dashboard-session" });
    mocks.verifyDashboardAuthToken.mockResolvedValue(true);
    expect(await proxy(req)).toBe(mocks.nextResponse);
  });

  it("allows loopback public LLM API without API key", async () => {
    const response = await proxy(localRequest("/v1/chat/completions", { host: "localhost:20128" }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).not.toHaveBeenCalled();
  });

  it("validates a supplied key on loopback instead of treating it as anonymous", async () => {
    const response = await proxy(localRequest("/v1/chat/completions", { "x-goog-api-key": "invalid-fixture" }));
    expect(response.status).toBe(401);
    expect(mocks.validateApiKey).toHaveBeenCalledExactlyOnceWith("invalid-fixture");
  });

  it("rejects remote Host-spoof when real peer IP is non-loopback", async () => {
    const response = await proxy(localRequest("/v1/chat/completions", {
      host: "localhost",
      "x-9r-real-ip": "10.204.111.34",
    }));

    expect(response.status).toBe(401);
    expect(response.body.error).toBe("API key required for remote API access");
  });

  it("allows loopback peer IP regardless of Host", async () => {
    const response = await proxy(localRequest("/v1/chat/completions", {
      host: "localhost:20128",
      "x-9r-real-ip": "127.0.0.1",
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).not.toHaveBeenCalled();
  });

  it("rejects remote rewritten public LLM API without API key", async () => {
    const response = await proxy(request("/api/v1/chat/completions", { host: "router.example.com" }));

    expect(response.status).toBe(401);
    expect(response.body.error).toBe("API key required for remote API access");
  });

  it("allows loopback rewritten public LLM API without API key", async () => {
    const response = await proxy(localRequest("/api/v1/chat/completions", { host: "localhost:20128" }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).not.toHaveBeenCalled();
  });

  it("rejects remote beta public LLM API without API key", async () => {
    const response = await proxy(request("/v1beta/models", { host: "router.example.com" }));

    expect(response.status).toBe(401);
    expect(response.body.error).toBe("API key required for remote API access");
  });

  it("rejects remote rewritten beta public LLM API without API key", async () => {
    const response = await proxy(request("/api/v1beta/models", { host: "router.example.com" }));

    expect(response.status).toBe(401);
    expect(response.body.error).toBe("API key required for remote API access");
  });

  it("rejects remote codex rewrite without API key", async () => {
    const response = await proxy(request("/codex/x", { host: "router.example.com" }));

    expect(response.status).toBe(401);
    expect(response.body.error).toBe("API key required for remote API access");
  });

  it.each(["/systemone", "/v1/systemone", "/api/v1/systemone"])("guards remote %s and keeps anonymous loopback", async (alias) => {
    const remote = await proxy(request(alias, { host: "router.example.com" }));
    expect(remote.status).toBe(401);
    expect(remote.body.error).toBe("API key required for remote API access");
    expect(await proxy(localRequest(alias))).toBe(mocks.nextResponse);
  });

  it("rejects remote /responses rewrite without API key", async () => {
    const response = await proxy(request("/responses", { host: "router.example.com" }));

    expect(response.status).toBe(401);
    expect(response.body.error).toBe("API key required for remote API access");
  });

  it("allows remote /responses rewrite with a valid API key", async () => {
    mocks.validateApiKey.mockResolvedValue(true);

    const response = await proxy(request("/responses", {
      host: "router.example.com",
      authorization: "Bearer sk-valid",
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-valid");
  });

  it("allows remote codex rewrite with valid API key", async () => {
    mocks.validateApiKey.mockResolvedValue(true);

    const response = await proxy(request("/codex/x", {
      host: "router.example.com",
      authorization: "Bearer sk-valid",
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-valid");
  });

  it("allows remote public LLM API with valid bearer API key", async () => {
    mocks.validateApiKey.mockResolvedValue(true);

    const response = await proxy(request("/api/v1/chat/completions", {
      host: "router.example.com",
      authorization: "Bearer sk-valid",
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-valid");
  });

  it("allows remote public LLM API with valid x-api-key", async () => {
    mocks.validateApiKey.mockResolvedValue(true);

    const response = await proxy(request("/v1/web/fetch", {
      host: "router.example.com",
      "x-api-key": "sk-valid",
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-valid");
  });

  it("allows remote rewritten beta public LLM API with valid API key", async () => {
    mocks.validateApiKey.mockResolvedValue(true);

    const response = await proxy(request("/api/v1beta/models", {
      host: "router.example.com",
      "x-api-key": "sk-valid",
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-valid");
  });

  it("allows remote beta public LLM API with valid Google API key header", async () => {
    mocks.validateApiKey.mockResolvedValue(true);

    const response = await proxy(request("/v1beta/models", {
      host: "router.example.com",
      "x-goog-api-key": "sk-valid",
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-valid");
  });

  it("allows remote beta public LLM API with valid Google key query parameter", async () => {
    mocks.validateApiKey.mockResolvedValue(true);

    const response = await proxy(request("/v1beta/models?key=sk-valid", {
      host: "router.example.com",
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-valid");
  });
});

describe("dashboard guard local-only access", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;
    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    mocks.validateApiKey.mockResolvedValue(false);
    mocks.getConsistentMachineId.mockResolvedValue("cli-token");
    mocks.verifyDashboardAuthToken.mockResolvedValue(false);
  });

  it("keeps CommandCode host credentials local even with login disabled", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false });
    const response = await proxy(request("/api/oauth/commandcode/auto-import", {
      host: "router.example.com",
    }));
    expect(response.status).toBe(403);
  });

  it("requires authentication for CommandCode credentials even on loopback", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false });
    const response = await proxy(localRequest("/api/oauth/commandcode/auto-import"));
    expect(response.status).toBe(401);
  });

  it("allows CommandCode auto-import with the local CLI token", async () => {
    const response = await proxy(localRequest("/api/oauth/commandcode/auto-import", {
      "x-9r-cli-token": "cli-token",
    }));
    expect(response).toBe(mocks.nextResponse);
  });

  it("rejects local-only route from non-loopback host without CLI token", async () => {
    const response = await proxy(request("/api/mcp/filesystem/sse", {
      host: "router.example.com",
    }));

    expect(response.status).toBe(403);
    expect(response.body.error).toBe("Local only: CLI token required");
  });

  it("rejects local-only route on loopback when requireLogin=true and no JWT", async () => {
    const response = await proxy(localRequest("/api/mcp/filesystem/sse", {
      host: "localhost:20128",
      origin: "http://localhost:20128",
    }));

    expect(response.status).toBe(403);
    expect(response.body.error).toBe("Local only: CLI token required");
  });

  it("allows local-only route on loopback when requireLogin=false", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false });

    const response = await proxy(localRequest("/api/cli-tools/antigravity-mitm", {
      host: "localhost:20128",
      origin: "http://localhost:20128",
    }));

    expect(response).toBe(mocks.nextResponse);
  });

  it("rejects local-only route from tunnel host even when requireLogin=false", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false });

    const response = await proxy(request("/api/cli-tools/antigravity-mitm", {
      host: "router.example.com",
    }));

    expect(response.status).toBe(403);
  });

  it("rejects local-only route when Origin is non-loopback (CSRF block)", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false });

    const response = await proxy(localRequest("/api/cli-tools/antigravity-mitm", {
      host: "localhost:20128",
      origin: "http://evil.example.com",
    }));

    expect(response.status).toBe(403);
  });

  it("allows local-only route with valid CLI token", async () => {
    const response = await proxy(request("/api/mcp/filesystem/sse", {
      host: "router.example.com",
      "x-9r-cli-token": "cli-token",
    }));

    expect(response).toBe(mocks.nextResponse);
  });

  it("rejects an arbitrary CLI token on protected API routes", async () => {
    const response = await proxy(request("/api/keys", {
      host: "router.example.com",
      "x-9r-cli-token": "arbitrary-value",
    }));

    expect(response.status).toBe(401);
  });
});

describe("dashboard guard MCP CIMD client-metadata", () => {
  beforeEach(() => {
    mocks.getConsistentMachineId.mockResolvedValue("cli-token");
    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    mocks.verifyDashboardAuthToken.mockResolvedValue(false);
  });

  it("allows client-metadata document publicly (AS fetches it server-side)", async () => {
    const response = await proxy(request("/api/mcp-gateway/oauth/abc-123/client-metadata", {
      host: "router.example.com",
    }));
    expect(response).toBe(mocks.nextResponse);
  });

  it("still protects sibling oauth actions (authorize) without auth", async () => {
    const response = await proxy(request("/api/mcp-gateway/oauth/abc-123/authorize", {
      host: "router.example.com",
    }));
    expect(response.status).toBe(401);
  });
});

describe("dashboard guard MCP gateway protocol surface", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;
    mocks.getConsistentMachineId.mockResolvedValue("cli-token");
    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    mocks.verifyDashboardAuthToken.mockResolvedValue(false);
    mocks.validateApiKey.mockResolvedValue(true);
    mocks.validateGatewayKey.mockImplementation(async (k) => (k === "gw-good" ? { id: "g1" } : null));
  });

  for (const path of ["/api/mcp-gateway", "/api/mcp-gateway/sse", "/api/mcp-gateway/message"]) {
    it(`rejects remote ${path} without a key`, async () => {
      const response = await proxy(request(path, { host: "router.example.com" }));
      expect(response.status).toBe(401);
    });

    it(`accepts remote ${path} with a valid gateway key`, async () => {
      const response = await proxy(request(path, { host: "router.example.com", authorization: "Bearer gw-good" }));
      expect(response).toBe(mocks.nextResponse);
    });

    it(`rejects remote ${path} with an LLM API key that is not a gateway key`, async () => {
      const response = await proxy(request(path, { host: "router.example.com", authorization: "Bearer sk-llm" }));
      expect(response.status).toBe(401);
    });
  }

  it("does not let a gateway key reach gateway CRUD (instances/keys)", async () => {
    for (const path of ["/api/mcp-gateway/instances", "/api/mcp-gateway/keys", "/api/mcp-gateway/oauth/x/authorize"]) {
      const response = await proxy(request(path, { host: "router.example.com", authorization: "Bearer gw-good" }));
      expect(response.status).toBe(401);
    }
  });

  it("keeps the legacy stdio bridge /api/mcp/* local-only", async () => {
    const response = await proxy(request("/api/mcp/browsermcp/sse", { host: "router.example.com", authorization: "Bearer gw-good" }));
    expect(response.status).toBe(403);
  });
});

describe("dashboard guard API key resolution", () => {
  it.each([false, true])("rejects conflicting API keys before authentication (loopback: %s)", async (loopback) => {
    vi.clearAllMocks();
    const make = loopback ? localRequest : request;
    const response = await proxy(make("/v1/chat/completions", {
      authorization: "Bearer bearer-key", "x-api-key": "other-key",
    }));
    expect(response.status).toBe(400);
    expect(mocks.validateApiKey).not.toHaveBeenCalled();
  });

  it("accepts the same credential across all transport forms", () => {
    const apiRequest = request("/v1beta/models?key=one-key&key=one-key", {
      authorization: "Bearer one-key", "x-api-key": "one-key", "x-goog-api-key": "one-key",
    });
    expect(__test__.extractApiKey(apiRequest)).toBe("one-key");
  });

  it("rejects conflicting repeats in a query or combined header", () => {
    expect(__test__.extractApiKey(request("/v1beta/models?key=first&key=second"))).toBeNull();
    expect(__test__.extractApiKey(request("/v1/models", { "x-api-key": "first, second" }))).toBeNull();
  });
});
