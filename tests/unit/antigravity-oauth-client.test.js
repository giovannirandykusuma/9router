// Guards the deduped Antigravity OAuth client: same values across all 3 sources after refactor.
import { describe, it, expect, vi } from "vitest";

const EXPECTED = {
  clientId: "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
  clientSecret: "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",
};
const GOOGLE = {
  clientId: "681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com",
  clientSecret: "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",
};

describe("antigravity oauth client (deduped)", () => {
  it("shared source holds the canonical credentials", async () => {
    const { ANTIGRAVITY_OAUTH_CLIENT } = await import("../../open-sse/providers/shared.js");
    expect(ANTIGRAVITY_OAUTH_CLIENT).toEqual(EXPECTED);
  });

  it("registry transport keeps clientId/clientSecret", async () => {
    const ag = (await import("../../open-sse/providers/registry/antigravity.js")).default;
    expect(ag.transport.clientId).toBe(EXPECTED.clientId);
    expect(ag.transport.clientSecret).toBe(EXPECTED.clientSecret);
  });

  it("google client shared by gemini + gemini-cli", async () => {
    const { GOOGLE_OAUTH_CLIENT } = await import("../../open-sse/providers/shared.js");
    expect(GOOGLE_OAUTH_CLIENT).toEqual(GOOGLE);
    const gemini = (await import("../../open-sse/providers/registry/gemini.js")).default;
    const gc = (await import("../../open-sse/providers/registry/gemini-cli.js")).default;
    expect(gemini.transport.clientSecret).toBe(GOOGLE.clientSecret);
    expect(gc.transport.clientSecret).toBe(GOOGLE.clientSecret);
  });

  // Guard: oauth.js must spread shared clients + derive from registry (PROVIDER_OAUTH).
  it("src oauth.js imports shared client + keeps full shape", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const { dirname, join } = await import("node:path");
    const here = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(here, "../../src/lib/oauth/constants/oauth.js"), "utf8");
    expect(src).toContain('import { ANTIGRAVITY_OAUTH_CLIENT, GOOGLE_OAUTH_CLIENT } from "open-sse/providers/shared.js"');
    expect(src).toContain("...ANTIGRAVITY_OAUTH_CLIENT");
    expect(src).toContain("...GOOGLE_OAUTH_CLIENT");
    // authorizeUrl now lives in registry; oauth.js derives via PROVIDER_OAUTH spread
    expect(src).toContain('PROVIDER_OAUTH["antigravity"]');
    expect(src).toContain('PROVIDER_OAUTH["gemini-cli"]');
    expect(src).not.toContain(EXPECTED.clientSecret); // antigravity secret no longer hardcoded here
    expect(src).not.toContain(GOOGLE.clientSecret);   // gemini secret no longer hardcoded here
  });
});

it("binds a single Antigravity exchange to its PKCE verifier, state and redirect", async () => {
  const [{ default: provider }, { generateCodeChallenge }] = await Promise.all([
    import("../../src/lib/oauth/providers/antigravity.js"),
    import("../../src/lib/oauth/utils/pkce.js"),
  ]);
  const redirect = "http://localhost:20128/callback";
  const state = "fixture-state";
  const verifier = "a".repeat(43);
  const challenge = generateCodeChallenge(verifier);
  const url = new URL(provider.buildAuthUrl(provider.config, redirect, state, challenge));
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("code_challenge")).toBe(challenge);
  const tokens = { access_token: "fixture-access", refresh_token: "fixture-refresh", expires_in: 3600 };
  const fetchMock = vi.fn().mockResolvedValue(Response.json(tokens));
  vi.stubGlobal("fetch", fetchMock);
  const exchange = (callbackUri, proof, callbackState) =>
    provider.exchangeToken(provider.config, "fixture-code", callbackUri, proof, callbackState);
  try {
    await expect(exchange(redirect, verifier, "wrong-state")).rejects.toThrow(/invalid or expired/i);
    await expect(exchange(redirect + "/wrong", verifier, state)).rejects.toThrow(/invalid or expired/i);
    await expect(exchange(redirect, "b".repeat(43), state)).rejects.toThrow(/invalid or expired/i);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(exchange(redirect, verifier, state)).resolves.toEqual(tokens);
    expect(fetchMock.mock.calls[0][1].body.get("code_verifier")).toBe(verifier);
    await expect(exchange(redirect, verifier, state)).rejects.toThrow(/invalid or expired/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
