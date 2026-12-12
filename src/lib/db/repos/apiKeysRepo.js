import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { sealKeyHistory } from "../../usage-reports/attribution.js";
import { keyAccessFromColumns, keyAccessToColumns } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import { isKeyExpired, limitPeriodBounds } from "@/shared/utils/keyLimits.js";

// Compatibility fields for JSON backup/restore only. Never expose on runtime
// key records or feed them into enforcement.
const RETIRED_LIMIT_COLUMNS = [
  "dailyTokenLimit", "dailyInputTokenLimit", "dailyOutputTokenLimit",
  "monthlyTokenLimit", "monthlyInputTokenLimit", "monthlyOutputTokenLimit",
  "monthlyRequestLimit", "monthlyBudget",
];

function limitFromColumns(row) {
  if (!row.limitType || !(row.limitValue > 0)) return null;
  return { type: row.limitType, value: row.limitValue, reset: row.limitReset || "never" };
}

function limitToColumns(limit) {
  return limit ? [limit.type, limit.value, limit.reset] : [null, null, null];
}

function rowToKey(row) {
  if (!row) return null;
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    note: row.note || null,
    rpmLimit: row.rpmLimit ?? null,
    machineId: row.machineId,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    access: keyAccessFromColumns(row.accessRestricted, row.accessAllow),
    limit: limitFromColumns(row),
    expiresAt: row.expiresAt || null,
  };
}

export function normalizeRpmLimit(value) {
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// INSERT OR REPLACE a full key row (used by DB import)
// `access` must already be validated by the caller; absent → unrestricted.
export function insertApiKeyRow(db, k, access = KEY_ACCESS_UNRESTRICTED) {
  const cols = keyAccessToColumns(access);
  db.run(
    `INSERT OR REPLACE INTO apiKeys(id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow, rpmLimit, note, limitType, limitValue, limitReset, expiresAt, ${RETIRED_LIMIT_COLUMNS.join(", ")}) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${RETIRED_LIMIT_COLUMNS.map(() => "?").join(", ")})`,
    [k.id, k.key, k.name || null, k.machineId || null, k.isActive === false ? 0 : 1, k.createdAt || new Date().toISOString(), cols.accessRestricted, cols.accessAllow, normalizeRpmLimit(k.rpmLimit), k.note || null, ...limitToColumns(k.limit), k.expiresAt || null, ...RETIRED_LIMIT_COLUMNS.map((name) => k[name] ?? null)]
  );
}

export function serializeApiKeyForBackup(row) {
  return { ...rowToKey(row), ...Object.fromEntries(RETIRED_LIMIT_COLUMNS.map((name) => [name, row[name] ?? null])) };
}

export async function getApiKeyByKey(key) {
  if (!key) return null;
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE key = ?`, [key]);
  return rowToKey(row);
}

export async function getApiKeys() {
  const db = await getAdapter();
  const rows = db.all(`SELECT * FROM apiKeys ORDER BY createdAt ASC`);
  return rows.map(rowToKey);
}

export async function getApiKeyById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
  return rowToKey(row);
}

export async function createApiKey(name, machineId, limits = {}) {
  if (!machineId) throw new Error("machineId is required");
  const db = await getAdapter();
  const { generateApiKeyWithMachine } = await import("@/shared/utils/apiKey");
  const result = generateApiKeyWithMachine(machineId);
  const apiKey = {
    id: uuidv4(),
    name,
    note: null,
    rpmLimit: normalizeRpmLimit(limits.rpmLimit),
    key: result.key,
    machineId,
    isActive: true,
    createdAt: new Date().toISOString(),
    access: { restricted: false, allow: [] },
    limit: limits.limit || null,
    expiresAt: limits.expiresAt || null,
  };
  const cols = keyAccessToColumns(KEY_ACCESS_UNRESTRICTED);
  db.run(
    `INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow, rpmLimit, note, limitType, limitValue, limitReset, expiresAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [apiKey.id, apiKey.key, apiKey.name, apiKey.machineId, 1, apiKey.createdAt, cols.accessRestricted, cols.accessAllow, apiKey.rpmLimit, apiKey.note,
      ...limitToColumns(apiKey.limit), apiKey.expiresAt]
  );
  return apiKey;
}

export async function updateApiKey(id, data) {
  const db = await getAdapter();
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
    if (!row) return;
    sealKeyHistory(db, row.key);
    const merged = { ...rowToKey(row), ...data };
    const cols = keyAccessToColumns(merged.access);
    db.run(
      `UPDATE apiKeys SET key = ?, name = ?, machineId = ?, isActive = ?, accessRestricted = ?, accessAllow = ?, rpmLimit = ?, note = ?, limitType = ?, limitValue = ?, limitReset = ?, expiresAt = ? WHERE id = ?`,
      [merged.key, merged.name, merged.machineId, merged.isActive ? 1 : 0, cols.accessRestricted, cols.accessAllow, normalizeRpmLimit(merged.rpmLimit), merged.note || null,
        ...limitToColumns(merged.limit), merged.expiresAt || null, id]
    );
    result = rowToKey(db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]));
  });
  return result;
}

export async function deleteApiKey(id) {
  const db = await getAdapter();
  let deleted = false;
  db.transaction(() => {
    const row = db.get(`SELECT key FROM apiKeys WHERE id = ?`, [id]);
    if (!row) return;
    sealKeyHistory(db, row.key);
    const res = db.run(`DELETE FROM apiKeys WHERE id = ?`, [id]);
    deleted = (res?.changes ?? 0) > 0;
  });
  return deleted;
}

export async function validateApiKey(key) {
  const db = await getAdapter();
  const row = db.get(`SELECT isActive, expiresAt FROM apiKeys WHERE key = ?`, [key]);
  if (!row || isKeyExpired(row)) return false;
  return row.isActive === 1 || row.isActive === true;
}

/** Spend of `key` in its limit's current reset period: { cost, tokens }. */
export async function getApiKeyPeriodUsage(key, reset, now = new Date()) {
  return readApiKeyPeriodUsage(await getAdapter(), key, reset, now);
}

export function readApiKeyPeriodUsage(db, key, reset, now = new Date()) {
  const { start } = limitPeriodBounds(reset, now);
  const row = db.get(
    `SELECT COALESCE(SUM(cost), 0) AS cost, COALESCE(SUM(MAX(promptTokens + completionTokens,
       CASE WHEN endpoint = '/v1beta/models' AND json_valid(tokens)
         THEN COALESCE(CAST(json_extract(tokens, '$.total_tokens') AS INTEGER), 0)
         ELSE 0 END)), 0) AS tokens
     FROM usageHistory WHERE apiKey = ?${start ? " AND timestamp >= ?" : ""}`,
    start ? [key, start.toISOString()] : [key]
  );
  return { cost: row?.cost || 0, tokens: row?.tokens || 0 };
}
