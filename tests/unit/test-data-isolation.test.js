import { homedir } from "node:os";
import { join } from "node:path";
import { expect, inject, it } from "vitest";
import { DATA_DIR } from "@/lib/dataDir.js";

it("resolves app data inside the per-file sandbox even during static imports", () => {
  const home = homedir();
  expect(home).toMatch(`${inject("sandboxRoot")}${process.platform === "win32" ? "\\" : "/"}suite-`);
  expect(DATA_DIR).toBe(join(home, "data"));
});
