import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default function setup(project) {
  const root = mkdtempSync(join(tmpdir(), "9router-vitest-"));
  project.provide("sandboxRoot", root);
  return () => rmSync(root, { recursive: true, force: true });
}
