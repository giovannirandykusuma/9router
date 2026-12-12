import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let limits;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-api-key-limits-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  delete global._apiKeyRpmState;
  vi.resetModules();
  const dbIndex = await import("@/lib/db/index.js");
  const { getAdapter } = await import("@/lib/db/driver.js");
  db = { ...dbIndex, getAdapterForTest: getAdapter };
  limits = await import("@/lib/apiKeyLimits.js");
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  delete global._dbAdapter;
  delete global._apiKeyRpmState;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("API key limits", () => {
  it("stores and clears RPM without exposing retired fields", async () => {
    const key = await db.createApiKey("normalize", "machine-1", { rpmLimit: "10.7", dailyTokenLimit: 1 });
    expect(key.rpmLimit).toBe(10);
    expect(await db.getApiKeyByKey(key.key)).not.toHaveProperty("dailyTokenLimit");
    const updated = await db.updateApiKey(key.id, { rpmLimit: null });
    expect(updated.rpmLimit).toBeNull();
  });

  it("allows unknown keys and keys without limits", async () => {
    expect(await limits.checkApiKeyLimits("sk-unknown")).toBeNull();
    expect(await limits.checkApiKeyLimits(null)).toBeNull();
    const key = await db.createApiKey("unlimited", "machine-1");
    for (let i = 0; i < 20; i++) expect(await limits.checkApiKeyLimits(key.key)).toBeNull();
  });

  it("allows 60 requests and returns 429 + Retry-After for request 61", async () => {
    const key = await db.createApiKey("rpm", "machine-1", { rpmLimit: 60 });
    for (let i = 0; i < 60; i++) expect(await limits.enforceApiKeyLimits(key.key)).toBeNull();

    const res = await limits.enforceApiKeyLimits(key.key);
    expect(res.status).toBe(429);
    const retryAfter = Number(res.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect((await res.json()).error.message).toMatch(/60 requests\/minute/);
  });

  it("picks up limit changes after cache invalidation", async () => {
    const key = await db.createApiKey("change", "machine-1", { rpmLimit: 1 });
    expect(await limits.checkApiKeyLimits(key.key)).toBeNull();
    expect(await limits.checkApiKeyLimits(key.key)).not.toBeNull();

    await db.updateApiKey(key.id, { rpmLimit: null });
    limits.invalidateApiKeyLimitCache(key.key);
    expect(await limits.checkApiKeyLimits(key.key)).toBeNull();
  });

  it("retains RPM beside upstream limit fields through backup/restore", async () => {
    const limit = { type: "tokens", value: 100, reset: "weekly" };
    const expiresAt = "2099-01-01T00:00:00.000Z";
    const key = await db.createApiKey("combined", "machine-1", { rpmLimit: 60, limit, expiresAt });
    await db.updateApiKey(key.id, { note: "fixture" });
    await db.importDb(await db.exportDb());
    expect(await db.getApiKeyById(key.id)).toMatchObject({ rpmLimit: 60, limit, expiresAt, note: "fixture" });
  });
});
