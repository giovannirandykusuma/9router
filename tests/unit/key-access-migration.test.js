// Per-API-key access control: a DB written by the previous schema (apiKeys
// without the access columns, schemaVersion 1) upgrades in place; every existing
// key stays unrestricted. Backup export/import carries access, and older backups restore
// as unrestricted.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;

function writeLegacyDb(dir) {
  // The apiKeys DDL as it was before the access columns + a stamped v1 _meta.
  fs.mkdirSync(path.join(dir, "db"), { recursive: true });
  const db = new DatabaseSync(path.join(dir, "db", "data.sqlite"));
  db.exec(`CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  db.exec(`INSERT INTO _meta(key, value) VALUES ('schemaVersion', '1'), ('backupSchemaVersion', '1')`);
  db.exec(`CREATE TABLE apiKeys (id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, name TEXT, machineId TEXT, isActive INTEGER DEFAULT 1, createdAt TEXT NOT NULL)`);
  const ins = db.prepare(`INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt) VALUES (?, ?, ?, ?, ?, ?)`);
  ins.run("k1", "sk-legacy-one", "Default Key", "m", 1, "2026-09-01T00:00:00.000Z");
  ins.run("k2", "sk-legacy-two", "paused", "m", 0, "2026-09-02T00:00:00.000Z");
  db.close();
}

async function boot() {
  delete global._dbAdapter;
  vi.resetModules();
  const db = await import("@/lib/db/index.js");
  const { getAdapter } = await import("@/lib/db/driver.js");
  return { db, adapter: await getAdapter() };
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-key-access-"));
  process.env.DATA_DIR = tempDir;
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("apiKeys access columns: upgrade from the previous schema", () => {
  it("adds the columns, keeps every row, and reads every existing key as unrestricted", async () => {
    writeLegacyDb(tempDir);
    const { db, adapter } = await boot();

    const cols = adapter.all(`PRAGMA table_info(apiKeys)`).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["accessRestricted", "accessAllow", "note"]));

    const keys = await db.getApiKeys();
    expect(keys.map((k) => [k.id, k.name, k.isActive, k.access])).toEqual([
      ["k1", "Default Key", true, { restricted: false, allow: [] }],
      ["k2", "paused", false, { restricted: false, allow: [] }],
    ]);
    expect(await db.validateApiKey("sk-legacy-one")).toBe(true);
    expect((await db.getApiKeyByKey("sk-legacy-one")).access.restricted).toBe(false);

    // The schema bump took the pre-change safety backup.
    const backups = fs.readdirSync(path.join(tempDir, "db", "backups"));
    // Target version moves with later schema bumps (e.g. MCP gateway → 3).
    expect(backups.some((d) => d.startsWith("schema-1-to-"))).toBe(true);
  });

  it("persists access through update, new keys default to unrestricted", async () => {
    writeLegacyDb(tempDir);
    const { db } = await boot();
    const updated = await db.updateApiKey("k1", { access: { restricted: true, allow: ["Main", "cx/gpt-5"] } });
    expect(updated.access).toEqual({ restricted: true, allow: ["Main", "cx/gpt-5"] });
    expect((await db.getApiKeyById("k1")).access).toEqual({ restricted: true, allow: ["Main", "cx/gpt-5"] });
    // Unrelated updates (pause/resume) keep the access.
    await db.updateApiKey("k1", { isActive: false });
    expect((await db.getApiKeyById("k1")).access.restricted).toBe(true);

    const created = await db.createApiKey("fresh", "machine-1");
    expect(created.access).toEqual({ restricted: false, allow: [] });
    expect((await db.getApiKeyById(created.id)).access).toEqual({ restricted: false, allow: [] });
  });

  it("preserves provider/account scopes across DB updates and backup restore", async () => {
    writeLegacyDb(tempDir);
    const { db } = await boot();
    const access = { restricted: true, allow: ["cx/gpt-5"], allowedProviders: ["codex"], allowedConnections: ["king"] };
    await db.updateApiKey("k1", { access });
    expect((await db.getApiKeyById("k1")).access).toEqual(access);
    await db.updateApiKey("k1", { name: "kenny", rpmLimit: 15 });
    expect((await db.getApiKeyById("k1")).access).toEqual(access);
    const dump = await db.exportDb();
    await db.importDb(dump);
    expect((await db.getApiKeyById("k1")).access).toEqual(access);
  });

  it("export/import round-trips access; a backup without access restores unrestricted; malformed access is refused", async () => {
    writeLegacyDb(tempDir);
    const { db } = await boot();
    await db.updateApiKey("k1", { access: { restricted: true, allow: ["Main"] } });
    const dump = await db.exportDb();
    expect(dump.apiKeys.find((k) => k.id === "k1").access).toEqual({ restricted: true, allow: ["Main"] });

    await db.importDb(dump);
    expect((await db.getApiKeyById("k1")).access).toEqual({ restricted: true, allow: ["Main"] });

    const legacy = { ...dump, apiKeys: dump.apiKeys.map(({ access, ...rest }) => rest) };
    await db.importDb(legacy);
    expect((await db.getApiKeyById("k1")).access).toEqual({ restricted: false, allow: [] });

    const bad = { ...dump, apiKeys: [{ ...dump.apiKeys[0], access: { restricted: "yes", allow: [] } }] };
    await expect(db.importDb(bad)).rejects.toThrow(/access/);
    // The failed import rolled back: the previous rows are still there.
    expect((await db.getApiKeys()).length).toBe(2);
  });
});

it("migrates a v4 fork database without changing keys, policies, or MCP rows", async () => {
  const { SCHEMA_VERSION, TABLES, buildCreateTableSql } = await import("@/lib/db/schema.js");
  fs.mkdirSync(path.join(tempDir, "db"), { recursive: true });
  const sqlite = new DatabaseSync(path.join(tempDir, "db", "data.sqlite"));
  const newColumns = ["note", "limitType", "limitValue", "limitReset", "expiresAt"];
  const columns = Object.fromEntries(Object.entries(TABLES.apiKeys.columns)
    .filter(([name]) => !newColumns.includes(name)));
  const mcpTables = ["mcpInstances", "mcpGatewayKeys", "mcpKeyGrants"];
  sqlite.exec(buildCreateTableSql("_meta", TABLES._meta));
  sqlite.exec("INSERT INTO _meta VALUES ('schemaVersion','4'),('backupSchemaVersion','4')");
  sqlite.exec(buildCreateTableSql("apiKeys", { ...TABLES.apiKeys, columns }));
  for (const table of mcpTables) sqlite.exec(buildCreateTableSql(table, TABLES[table]));
  const policy = { restricted: true, allow: ["Main", "cx/gpt-5"], allowedProviders: ["codex"], allowedConnections: ["codex-1"] };
  const { restricted, ...allow } = policy;
  const keys = sqlite.prepare(`INSERT INTO apiKeys (id, key, createdAt, isActive, accessRestricted, accessAllow, rpmLimit, monthlyBudget)
    VALUES (?, ?, '2026-10-15T00:00:00.000Z', ?, ?, ?, ?, ?)`);
  keys.run("scoped", "sk-fixture-scoped", 1, Number(restricted), JSON.stringify(allow), 60, 10);
  keys.run("legacy", "sk-fixture-legacy", 0, 1, '["Main"]', null, null);
  keys.run("plain", "sk-fixture-plain", 1, 0, null, null, null);
  keys.run("corrupt", "sk-fixture-corrupt", 1, 1, '{"allow":[],"allowedConnections":true}', null, null);
  sqlite.exec(`INSERT INTO mcpInstances(id, slug, kind, transport, url, createdAt) VALUES ('i1','fixture','remote','streamable-http','https://example.test/mcp','2026-10-15');
    INSERT INTO mcpGatewayKeys(id, name, key, createdAt) VALUES ('m1','fixture-key','mcp-fixture','2026-10-15');
    INSERT INTO mcpKeyGrants VALUES ('m1','i1','["fixture-tool"]');`);
  const tables = ["apiKeys", ...mcpTables];
  const rows = Object.fromEntries(tables.map((table) => [table, sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row }))]));
  sqlite.close();

  const { db, adapter } = await boot();
  expect(adapter.get("SELECT value FROM _meta WHERE key = 'schemaVersion'").value).toBe(String(SCHEMA_VERSION));
  expect(adapter.get("SELECT COUNT(*) AS count FROM thinkingCache").count).toBe(0);
  const newFields = Object.fromEntries(newColumns.map((name) => [name, null]));
  for (const table of tables) {
    const expected = table === "apiKeys" ? rows[table].map((row) => ({ ...row, ...newFields })) : rows[table];
    expect(adapter.all(`SELECT * FROM ${table} ORDER BY rowid`)).toEqual(expected);
  }
  expect(await db.getApiKeyById("scoped")).toMatchObject({ access: policy, rpmLimit: 60, limit: null, expiresAt: null });
  expect((await db.getApiKeyById("legacy")).access).toEqual({ restricted: true, allow: ["Main"] });
  expect((await db.getApiKeyById("plain")).access).toEqual({ restricted: false, allow: [] });
  expect((await db.getApiKeyById("corrupt")).access).toEqual({ restricted: true, allow: [] });
  expect(await db.validateApiKey("sk-fixture-legacy")).toBe(false);
});


it("round-trips all retired limit values without exposing them on runtime keys", async () => {
  writeLegacyDb(tempDir);
  const { db, adapter } = await boot();
  const legacy = {
    dailyTokenLimit: 0, dailyInputTokenLimit: 11, dailyOutputTokenLimit: 12,
    monthlyTokenLimit: 20, monthlyInputTokenLimit: 21, monthlyOutputTokenLimit: 22,
    monthlyRequestLimit: 30, monthlyBudget: 4.75,
  };
  adapter.run(`UPDATE apiKeys SET ${Object.keys(legacy).map((name) => `${name} = ?`).join(", ")} WHERE id = 'k1'`, Object.values(legacy));
  const access = { restricted: true, allow: ["Main"], allowedProviders: ["codex"], allowedConnections: ["a"] };
  const current = { access, limit: { type: "tokens", value: 1500, reset: "weekly" }, rpmLimit: 60, note: "fixture", expiresAt: "2099-01-01T00:00:00.000Z" };
  await db.updateApiKey("k1", current);
  const backup = JSON.parse(JSON.stringify(await db.exportDb()));
  expect(backup.apiKeys.find(({ id }) => id === "k1")).toMatchObject({ ...legacy, ...current });
  await db.importDb(backup);
  expect(adapter.get("SELECT * FROM apiKeys WHERE id = 'k1'")).toMatchObject(legacy);
  const key = await db.getApiKeyById("k1");
  expect(key).toMatchObject(current);
  for (const field of Object.keys(legacy)) expect(key).not.toHaveProperty(field);
});
