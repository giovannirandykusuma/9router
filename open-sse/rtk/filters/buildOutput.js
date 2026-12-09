// Compress build tool output (npm, cargo, pip, maven, gradle, etc.)
// Order-preserving and conservative: every line is kept verbatim EXCEPT
//   - consecutive progress lines (Compiling / Downloading / pip resolve) → one count line
// All warnings (including npm/yarn deprecations) are kept verbatim.
//   - runs of blank lines → a single blank line
// Unrecognized lines (test failures, stack traces, assertion diffs…) are never dropped.

// Progress noise, collapsed per consecutive run of the same kind.
const PROGRESS_KINDS = [
  { re: /^Compiling\s+\S+/i, summary: (n) => `Compiled ${n} packages` },
  { re: /^(Downloading|Downloaded)\s+\S+|^Fetching\s+/i, summary: (n) => `Downloaded ${n} packages` },
  { re: /^(Collecting\s+\S+|Using cached\s+\S+|Requirement already satisfied:)/i, summary: (n) => `Resolved ${n} pip requirement lines` },
];

function progressKind(trimmed) {
  return PROGRESS_KINDS.find((kind) => kind.re.test(trimmed)) || null;
}

export function buildOutput(input) {
  const lines = input.split("\n");
  const out = [];

  let runKind = null;
  let runLines = [];
  const flushRun = () => {
    if (!runKind) return;
    if (runLines.length > 1) out.push(runKind.summary(runLines.length));
    else out.push(...runLines);
    runKind = null;
    runLines = [];
  };

  let prevBlank = false;

  for (const line of lines) {
    const trimmed = line.trim();

    const kind = trimmed ? progressKind(trimmed) : null;
    if (kind) {
      if (runKind !== kind) flushRun();
      runKind = kind;
      runLines.push(line);
      prevBlank = false;
      continue;
    }
    flushRun();

    if (!trimmed) {
      if (!prevBlank) out.push(line);
      prevBlank = true;
      continue;
    }
    prevBlank = false;

    out.push(line);
  }
  flushRun();

  const result = out.join("\n").replace(/\n+$/, "");
  return result || input;
}

buildOutput.filterName = "build-output";
