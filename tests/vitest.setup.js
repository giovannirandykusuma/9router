import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { inject } from "vitest";

// Run before any test file is imported: dataDir.js resolves its path at import
// time, so a hook in the test file itself may already be too late.
const home = mkdtempSync(join(inject("sandboxRoot"), "suite-"));
const temp = join(home, "tmp");
mkdirSync(temp);
Object.assign(process.env, {
  DATA_DIR: join(home, "data"),
  HOME: home,
  USERPROFILE: home,
  APPDATA: home,
  TMPDIR: temp,
  TEMP: temp,
  TMP: temp,
});
