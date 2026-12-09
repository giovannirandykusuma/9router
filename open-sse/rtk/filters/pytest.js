// pytest output: keep FAILURES/ERRORS and everything after them verbatim.
// Upstream drops the progress header; unlike upstream, no failure line is
// truncated or capped.
const RE_ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const RE_FAILURE_HEADER = /^=+ (FAILURES|ERRORS) =+$/;

export function pytest(input) {
  const text = input.includes("\x1b") ? input.replace(RE_ANSI_CSI, "") : input;
  const lines = text.split("\n");

  const start = lines.findIndex((line) => RE_FAILURE_HEADER.test(line.trim()));
  if (start === -1) return text;

  // Remove only recognizable session/progress lines; arbitrary output before
  // FAILURES may contain warnings or diagnostics from setup/collection.
  const prefix = lines.slice(0, start).filter((line) => {
    const value = line.trim();
    return value && !/^=+ test session starts =+$/.test(value) &&
      !/^platform \S+ -- Python \S+, pytest-\S+$/.test(value) &&
      !/^collected \d+ items?$/.test(value) &&
      !/^\S+\.py\s+[.FsExX]+\s+\[\s*\d+%\]$/.test(value);
  });
  return [...prefix, ...lines.slice(start)].join("\n").replace(/\n+$/, "");
}

pytest.filterName = "pytest";
