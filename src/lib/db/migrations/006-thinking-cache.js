import { TABLES, buildCreateTableSql } from "../schema.js";

export default {
  version: 6,
  name: "encrypted thinking replay cache",
  up(db) {
    // This table has no foreign keys or dependencies on existing application rows.
    db.exec(buildCreateTableSql("thinkingCache", TABLES.thinkingCache));
    for (const sql of TABLES.thinkingCache.indexes) db.exec(sql);
  },
};
