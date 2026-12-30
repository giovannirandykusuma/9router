import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { __createMemorySampler: createMemorySampler } = require("../../custom-server.js");

const MB = 1048576;
const memory = (rss, swap = 0) => ({
  rss: rss * MB, swap: swap * MB, heapUsed: 100 * MB, heapTotal: 200 * MB, external: 30 * MB, arrayBuffers: 20 * MB,
});

function run(samples) {
  let time = 0;
  let current;
  const lines = [];
  const sample = createMemorySampler({ read: () => current, write: (line) => lines.push([time / 1000, line]), now: () => time });
  for (const value of samples) {
    time += 1000;
    if (!value) continue;
    current = value;
    sample();
  }
  return lines;
}

describe("custom server memory log", () => {
  it("logs one line a minute with that minute's largest sample", () => {
    const samples = Array.from({ length: 120 }, (_, i) => memory(i === 20 ? 700 : 300));
    expect(run(samples)).toEqual([
      [60, "[MEM] peak rss=700 swap=0 heapUsed=100 heapTotal=200 external=30 arrayBuffers=20 MB"],
      [120, "[MEM] peak rss=300 swap=0 heapUsed=100 heapTotal=200 external=30 arrayBuffers=20 MB"],
    ]);
  });

  it("keeps a late sample out of the minute that already ended", () => {
    const samples = Array.from({ length: 125 }, (_, i) => memory(i === 20 ? 700 : 300));
    samples[59] = null; // the callback at second 60 never ran
    samples[60] = memory(750);
    expect(run(samples).map(([second, line]) => [second, line.slice(0, 18)])).toEqual([
      [61, "[MEM] peak rss=700"],
      [120, "[MEM] peak rss=750"],
    ]);
  });

  it("keeps logging when the wall clock is set back", () => {
    vi.useFakeTimers({ now: 1e12 });
    try {
      const lines = [];
      const sample = createMemorySampler({ read: () => memory(900), write: (line) => lines.push(line) });
      for (let second = 1; second <= 61; second += 1) {
        vi.advanceTimersByTime(1000);
        if (second === 2) vi.setSystemTime(1e12 - 120000);
        sample();
      }
      expect(lines.filter((line) => line.includes("high"))).toHaveLength(13);
      expect(lines.filter((line) => line.includes("peak"))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs high memory at once, then at most every 5 seconds", () => {
    const lines = run(Array.from({ length: 12 }, () => memory(900)));
    expect(lines.map(([second]) => second)).toEqual([1, 6, 11]);
    expect(lines[0][1]).toContain("[MEM] high rss=900");
  });

  it("counts swapped-out memory toward the high mark", () => {
    expect(run([memory(500, 299), memory(500, 300)]).map(([second]) => second)).toEqual([2]);
  });
});
