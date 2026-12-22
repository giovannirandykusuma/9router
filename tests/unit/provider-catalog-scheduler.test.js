import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ list: vi.fn().mockResolvedValue([]) }));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({ listCatalogProviders: mocks.list }));
import { startProviderModelSync } from "@/lib/modelCatalog/sync.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  delete globalThis.__routerModelSync;
  mocks.list.mockClear();
});

it.each(["MODEL_CATALOG_SYNC", "PROVIDER_MODEL_CATALOG_SYNC"])("does not start the provider scan with %s=off", (name) => {
  vi.stubEnv("NEXT_PHASE", "");
  vi.stubEnv(name, "off");
  startProviderModelSync();
  expect(globalThis.__routerModelSync).toBeUndefined();
  expect(mocks.list).not.toHaveBeenCalled();
});

it("starts once by default and scans again after a minute", async () => {
  vi.stubEnv("NEXT_PHASE", "");
  vi.stubEnv("MODEL_CATALOG_SYNC", "");
  vi.stubEnv("PROVIDER_MODEL_CATALOG_SYNC", "");
  vi.useFakeTimers();
  startProviderModelSync();
  startProviderModelSync();
  expect(mocks.list).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.list).toHaveBeenCalledTimes(2);
});
