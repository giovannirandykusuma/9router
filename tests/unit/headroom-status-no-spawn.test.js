// Opening Token Saver must not run python/pip while Headroom is off, and a
// probe must never block the event loop with a synchronous child process.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  settings: {},
  execSync: vi.fn(() => { throw new Error("sync process"); }),
  execFileSync: vi.fn(() => { throw new Error("sync process"); }),
  execFile: vi.fn(),
  spawn: vi.fn(),
  fetch: vi.fn(async () => new Response("ok")),
}));

vi.mock("child_process", () => ({
  execSync: mocks.execSync, execFileSync: mocks.execFileSync, execFile: mocks.execFile, spawn: mocks.spawn,
}));
vi.mock("undici", () => ({ fetch: mocks.fetch }));
vi.mock("@/dashboardGuard", () => ({
  isLocalDashboardRequest: () => true,
  requireDashboardApiAccess: async () => null,
  requireHeadroomExtrasAccess: async () => null,
  isHeadroomInstallLog: () => false,
}));
vi.mock("@/lib/localDb", () => ({ getSettings: async () => mocks.settings }));
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({
  DEFAULT_HEADROOM_URL: "http://localhost:8787",
  configuredHeadroomUrl: (url) => url || "http://localhost:8787",
  approvedHeadroomUrl: async (url) => url,
  approveCurrentHeadroomUrl: async () => true,
}));

import { GET as status } from "@/app/api/headroom/status/route.js";
import { GET as extras } from "@/app/api/headroom/extras/route.js";
import { GET as pxpipeStatus } from "@/app/api/pxpipe/status/route.js";
import { POST as pxpipeHealth } from "@/app/api/pxpipe/health/route.js";

const get = (handler, path) => handler(new Request(`http://localhost/api/headroom/${path}`)).then((res) => res.json());
const processes = () => mocks.execSync.mock.calls.length + mocks.execFileSync.mock.calls.length
  + mocks.execFile.mock.calls.length + mocks.spawn.mock.calls.length;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("HEADROOM_URL", "");
  mocks.settings = { headroomEnabled: false };
  mocks.execFile.mockImplementation((file, args, _options, done) => {
    if (args[0] === "headroom") done(null, "/opt/hr/bin/headroom\n");
    else if (args[0] === "--version") done(null, "Python 3.13.0\n");
    else if (args[2] === "show") done(null, "Name: headroom-ai\n");
    else done(null, JSON.stringify([{ name: "headroom-ai", version: "0.26.0" }]));
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("Headroom dashboard reads", () => {
  // docker-compose.yml sets HEADROOM_URL; configuring the URL does not enable Headroom.
  it.each([
    ["", "http://localhost:8787"],
    ["http://headroom:8787", "http://headroom:8787"],
  ])("answers without a process or a health request while Headroom is disabled (HEADROOM_URL=%j)", async (env, url) => {
    vi.stubEnv("HEADROOM_URL", env);
    mocks.settings.headroomUrl = url;
    expect(await get(status, "status")).toMatchObject({
      probed: false, running: false, installed: false, canStart: false, localUrl: !env,
      url, approvalRequired: false,
    });
    expect(await get(extras, "extras")).toEqual({
      available: ["code", "ml"], probed: false, installed: false, version: null, extras: { code: false, ml: false },
    });
    expect(processes()).toBe(0);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["Headroom is enabled", () => { mocks.settings = { headroomEnabled: true }; }, ""],
    ["the user asks for a check", () => {}, "?probe=1"],
  ])("probes without a synchronous process when %s", async (_name, setup, query) => {
    setup();
    expect(await get(status, `status${query}`)).toMatchObject({
      probed: true, running: true, installed: true, canStart: true, version: "0.26.0",
    });
    expect(await get(extras, `extras${query}`)).toMatchObject({ probed: true, installed: true, version: "0.26.0" });
    expect(mocks.execFile).toHaveBeenCalled();
    expect(mocks.execSync).not.toHaveBeenCalled();
    expect(mocks.execFileSync).not.toHaveBeenCalled();
  });

  it("starts no process for the PXPIPE checks that run when Token Saver opens", async () => {
    expect((await pxpipeStatus()).status).toBe(200);
    expect((await pxpipeHealth()).status).toBe(200);
    expect(processes()).toBe(0);
  });
});
