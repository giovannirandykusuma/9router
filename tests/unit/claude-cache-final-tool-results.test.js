// A tool loop's request ends with the last assistant turn's tool results, after that turn's
// breakpoint: without a 4th breakpoint on them they go at the full input price, and are written
// into the cache only by the next request, which appends to them.
import { describe, it, expect } from "vitest";
import { anchorClaudeCache, prepareClaudeRequest } from "../../open-sse/translator/formats/claude.js";

const CC = { type: "ephemeral" };
const text = (t, extra = {}) => ({ type: "text", text: t, ...extra });
const tool = (name, extra = {}) => ({ name, description: "d", input_schema: { type: "object", properties: {} }, ...extra });
const use = (id) => ({ role: "assistant", content: [text("Reading."), { type: "tool_use", id, name: "read_file", input: { path: "a" } }] });
const result = (id, content = "file") => ({ type: "tool_result", tool_use_id: id, content });

function markers(body) {
  const out = [];
  (body.system || []).forEach((b, i) => b?.cache_control && out.push(`system[${i}]`));
  (body.tools || []).forEach((t, i) => t?.cache_control && out.push(`tools[${i}]`));
  (body.messages || []).forEach((m, i) => Array.isArray(m?.content) && m.content.forEach((b, j) => b?.cache_control && out.push(`messages[${i}].${j}`)));
  return out;
}

const loop = () => ({
  model: "claude-sonnet-4-5",
  max_tokens: 1024,
  system: [text("You are an agent.")],
  tools: [tool("read_file"), tool("run_command")],
  messages: [
    { role: "user", content: [text("Fix the bug.")] },
    use("t1"),
    { role: "user", content: [result("t1")] },
    use("t2"),
    { role: "user", content: [result("t2", "a"), result("t2b", "b")] },
  ],
});

describe("prepareClaudeRequest: a tool loop's final tool results", () => {
  it("get the 4th breakpoint, after the last assistant turn's", () => {
    const out = prepareClaudeRequest(loop(), "claude");
    expect(markers(out)).toEqual(["system[0]", "tools[1]", "messages[3].1", "messages[4].1"]);
    expect(out.messages[4].content[1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("leave a request that ends with a typed message as it was", () => {
    const body = loop();
    body.messages.push({ role: "assistant", content: [text("Done.")] }, { role: "user", content: [text("Thanks, and the tests?")] });
    const out = prepareClaudeRequest(body, "claude");
    expect(markers(out)).toEqual(["system[0]", "tools[1]", "messages[5].0"]);
  });

  it("need no tools array to be marked", () => {
    const body = loop();
    delete body.tools;
    const out = prepareClaudeRequest(body, "claude");
    expect(markers(out)).toEqual(["system[0]", "messages[3].1", "messages[4].1"]);
  });

  it("never take the request past four markers", () => {
    const body = loop();
    body.system = [text("a", { cache_control: CC }), text("b", { cache_control: CC })];
    body.tools = body.tools.map((t) => ({ ...t, cache_control: CC }));
    body.messages.forEach((m) => m.content.forEach((b) => (b.cache_control = CC)));
    const out = prepareClaudeRequest(body, "claude");
    expect(markers(out).length).toBeLessThanOrEqual(4);
    expect(out.messages[4].content.at(-1).cache_control).toBeTruthy();
  });
});

describe("anchorClaudeCache: a passthrough tool loop's final tool results", () => {
  it("are re-anchored with the last assistant turn", () => {
    const out = anchorClaudeCache(loop());
    expect(markers(out)).toEqual(["system[0]", "tools[1]", "messages[3].1", "messages[4].1"]);
  });

  it("keep a client's own full budget as it is", () => {
    const body = loop();
    body.messages[0].content[0].cache_control = CC;
    body.messages[2].content[0].cache_control = CC;
    const out = anchorClaudeCache(body);
    expect(markers(out).length).toBeLessThanOrEqual(4);
  });
});

describe("conversation-tail breakpoint uses the 1h ttl (cache-ttl-1h)", () => {
  const ONE_H = { type: "ephemeral", ttl: "1h" };
  const collect = (out) => {
    const all = [];
    const walk = (blocks) => (blocks || []).forEach((b) => b?.cache_control && all.push(b.cache_control));
    walk(out.system);
    walk(out.tools);
    (out.messages || []).forEach((m) => Array.isArray(m.content) && walk(m.content));
    return all;
  };

  it("prepareClaudeRequest: every breakpoint is 1h and at most 4 (Anthropic limit)", () => {
    const out = prepareClaudeRequest(loop(), "claude");
    const marks = collect(out);
    expect(marks.length).toBeLessThanOrEqual(4);
    for (const m of marks) expect(m).toEqual(ONE_H);
  });

  it("anchorClaudeCache: client 5m tail marker is replaced by 1h, no 5m left", () => {
    const body = loop();
    body.messages[4].content[1].cache_control = { type: "ephemeral" };
    anchorClaudeCache(body);
    const marks = collect(body);
    expect(marks.length).toBeLessThanOrEqual(4);
    for (const m of marks) expect(m).toEqual(ONE_H);
  });
});

describe("top-level automatic cache_control is aligned to 1h (no TTL-mismatch 400)", () => {
  const top = () => ({ type: "ephemeral" });
  const fns = [
    ["anchorClaudeCache", (b) => anchorClaudeCache(b)],
    ["prepareClaudeRequest", (b) => prepareClaudeRequest(b, "claude")],
  ];
  for (const [name, run] of fns) {
    it(`${name}: body ending on a tool_result`, () => {
      const body = { ...loop(), cache_control: top() };
      const out = run(body);
      expect(out.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
      expect(out.messages[out.messages.length - 1].content.at(-1).cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    });
    it(`${name}: first-turn plain user message`, () => {
      const body = {
        model: "claude-sonnet-4-5", max_tokens: 1024, cache_control: top(),
        system: [text("sys")],
        messages: [{ role: "user", content: [text("hello")] }],
      };
      const out = run(body);
      expect(out.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
      // prepareClaudeRequest marks no first-turn user block; automatic caching places it.
      if (name === "anchorClaudeCache") expect(out.messages[0].content[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    });
  }
  it("leaves bodies without top-level cache_control untouched", () => {
    expect("cache_control" in anchorClaudeCache(loop())).toBe(false);
  });
});

describe("nested tool_result.content[] client markers are stripped", () => {
  const withNested = () => {
    const b = loop();
    b.messages[2].content = [{ type: "tool_result", tool_use_id: "t1", content: [text("file", { cache_control: { type: "ephemeral" } })] }];
    return b;
  };
  const nested = (out) => out.messages[2].content[0].content.some((x) => x.cache_control);
  it("anchorClaudeCache", () => {
    const out = anchorClaudeCache(withNested());
    expect(nested(out)).toBe(false);
    expect(out.messages[4].content.at(-1).cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });
  it("anchorClaudeCache with client budget already spent", () => {
    const b = withNested();
    b.messages[0].content[0].cache_control = { type: "ephemeral" };
    b.messages[1].content[0].cache_control = { type: "ephemeral" };
    expect(nested(anchorClaudeCache(b))).toBe(false);
  });
  it("prepareClaudeRequest", () => {
    expect(nested(prepareClaudeRequest(withNested(), "claude"))).toBe(false);
  });
});

describe("deep nested client markers are stripped (content[] and source.content[] at any depth)", () => {
  const M = { type: "ephemeral" };
  const mk = (blocks) => {
    const b = loop();
    b.messages[2].content = blocks;
    return b;
  };
  const hasMarker = (v) => JSON.stringify(v).includes('"cache_control"');
  const shapes = {
    "tool_result > search_result > text": () => [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "search_result", source: "s", title: "t", content: [text("x", { cache_control: M })] }] }],
    "tool_result > document.source.content > text": () => [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "document", source: { type: "content", content: [text("x", { cache_control: M })] } }] }],
    "top-level document.source.content > text": () => [{ type: "tool_result", tool_use_id: "t1", content: "ok" }, { type: "document", source: { type: "content", content: [text("x", { cache_control: M })] } }],
  };
  for (const [name, build] of Object.entries(shapes)) {
    for (const [fn, run] of [["anchorClaudeCache", (b) => anchorClaudeCache(b)], ["prepareClaudeRequest", (b) => prepareClaudeRequest(b, "claude")]]) {
      it(`${fn}: ${name}`, () => {
        const out = run(mk(build()));
        expect(hasMarker(out.messages[2])).toBe(false);
      });
    }
  }
  it("tool_use.input.cache_control is untouched", () => {
    const b = loop();
    b.messages[1].content[1].input = { cache_control: { type: "ephemeral" }, path: "a" };
    for (const out of [anchorClaudeCache(structuredClone(b)), prepareClaudeRequest(structuredClone(b), "claude")]) {
      const tu = out.messages[1].content.find((x) => x.type === "tool_use");
      expect(tu.input.cache_control).toEqual({ type: "ephemeral" });
    }
  });
});

describe("deny-list strip (any depth) and over-budget 1h alignment", () => {
  const M = { type: "ephemeral" };
  const mk = (blocks) => { const b = loop(); b.messages[2].content = blocks; return b; };
  const has = (v) => JSON.stringify(v).includes('"cache_control"');
  // prepareClaudeRequest may drop unknown block types, so assert no non-1h marker survives anywhere.
  const no5m = (out) => { const m = []; JSON.stringify(out, (k, v) => { if (k === "cache_control") m.push(v); return v; }); return m.every((x) => x.ttl === "1h"); };
  const runs = [["anchorClaudeCache", (b) => anchorClaudeCache(b)], ["prepareClaudeRequest", (b) => prepareClaudeRequest(b, "claude")]];
  for (const [fn, run] of runs) {
    it(`${fn}: web_fetch_tool_result with object content`, () => {
      const out = run(mk([{ type: "web_fetch_tool_result", tool_use_id: "t1", content: { type: "web_fetch_result", url: "u", content: { type: "document", cache_control: M, source: { type: "content", content: [text("x", { cache_control: M })] } } } }]));
      expect(no5m(out)).toBe(true);
      if (fn === "anchorClaudeCache") expect(has(out.messages[2])).toBe(false);
    });
    it(`${fn}: tool_search_tool_result tool_references`, () => {
      const out = run(mk([{ type: "tool_search_tool_result", tool_use_id: "t1", content: { type: "tool_search_tool_search_result", tool_references: [{ type: "tool_reference", tool_name: "a", cache_control: M }] } }]));
      expect(no5m(out)).toBe(true);
      if (fn === "anchorClaudeCache") expect(has(out.messages[2])).toBe(false);
    });
    it(`${fn}: 5,000-level deep object does not throw`, () => {
      let deep = text("x", { cache_control: M });
      for (let i = 0; i < 5000; i++) deep = { type: "wrap", content: deep };
      expect(() => run(mk([{ type: "tool_result", tool_use_id: "t1", content: [deep] }]))).not.toThrow();
    });
    it(`${fn}: tool_use.input and input_schema cache_control keys untouched`, () => {
      const b = loop();
      b.messages[1].content[1].input = { cache_control: { type: "ephemeral" } };
      b.tools[0].input_schema = { type: "object", properties: { cache_control: { type: "string" } } };
      const out = run(b);
      expect(out.messages[1].content.find((x) => x.type === "tool_use").input.cache_control).toEqual({ type: "ephemeral" });
      expect(out.tools[0].input_schema.properties.cache_control).toEqual({ type: "string" });
    });
  }
  it("anchorClaudeCache over-budget path: every remaining marker is 1h", () => {
    const b = loop();
    b.cache_control = M;
    b.system = [text("s", { cache_control: M })];
    b.tools = b.tools.map((t) => ({ ...t, cache_control: M }));
    b.messages[0].content[0].cache_control = M;
    b.messages[1].content[0].cache_control = M;
    b.messages[3].content[0].cache_control = M;
    const out = anchorClaudeCache(b);
    const marks = [];
    JSON.stringify(out, (k, v) => { if (k === "cache_control") marks.push(v); return v; });
    expect(marks.length).toBeGreaterThan(0);
    for (const m of marks) expect(m.ttl).toBe("1h");
  });
});

describe("no node cap in nested strip", () => {
  it("removes a marker after a 200,000-block sibling list", () => {
    const filler = Array.from({ length: 200000 }, () => ({ type: "text", text: "x" }));
    const marked = { type: "text", text: "y", cache_control: { type: "ephemeral" } };
    const b = loop();
    b.messages[2].content = [{ type: "tool_result", tool_use_id: "t1", content: [...filler, marked] }];
    anchorClaudeCache(b);
    expect(marked.cache_control).toBeUndefined();
  });
});
