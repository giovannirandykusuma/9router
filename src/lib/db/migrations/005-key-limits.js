import { TABLES, buildCreateTableSql } from "../schema.js";

const migration = {
  version: 5,
  name: "upstream API key limits, notes and expiry",
  up(db) {
    db.exec(buildCreateTableSql("apiKeys", TABLES.apiKeys));
    const existing = new Set(db.all("PRAGMA table_info(apiKeys)").map((col) => col.name));
    for (const name of ["note", "limitType", "limitValue", "limitReset", "expiresAt"]) {
      if (!existing.has(name)) db.exec(`ALTER TABLE apiKeys ADD COLUMN ${name} ${TABLES.apiKeys.columns[name]}`);
    }
  },
};

export default migration;
