import { afterEach, describe, expect, it, vi } from "vitest";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import * as proxyFetchModule from "../../open-sse/utils/proxyFetch.js";

vi.mock("../../open-sse/executors/index.js", async () => {
  const { CodexExecutor } = await import("../../open-sse/executors/codex.js");
  return { getExecutor: () => new CodexExecutor() };
});

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const model = "gpt-6.2-sol";
const summaryPart = { type: "summary_text", text: "Count qualifying outcomes first." };
const reasoningItem = { id: "rs_test", type: "reasoning", summary: [summaryPart] };
const messageItem = { id: "msg_test", type: "message", role: "assistant", content: [{ type: "output_text", text: "2/11" }] };
const usage = { input_tokens: 20, output_tokens: 140, total_tokens: 160, output_tokens_details: { reasoning_tokens: 135 } };
const summaryEvents = [
  { type: "response.reasoning_summary_part.added", item_id: "rs_test", output_index: 0, summary_index: 0, part: { ...summaryPart, text: "" } },
  { type: "response.reasoning_summary_text.delta", item_id: "rs_test", output_index: 0, summary_index: 0, delta: summaryPart.text },
  { type: "response.reasoning_summary_text.done", item_id: "rs_test", output_index: 0, summary_index: 0, text: summaryPart.text },
  { type: "response.reasoning_summary_part.done", item_id: "rs_test", output_index: 0, summary_index: 0, part: summaryPart },
];

async function runRequest({ summary, userAgent, events }) {
  const upstream = new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
  const fetchMock = vi.spyOn(proxyFetchModule, "proxyAwareFetch").mockResolvedValue(upstream);
  const body = {
    model: `cx/${model}`, input: "Given that at least one of two fair dice shows 6, what is the probability their sum is 8?",
    stream: true,
    reasoning: { effort: "medium", ...(summary ? { summary } : {}) },
  };
  const result = await handleChatCore({
    body, modelInfo: { provider: "codex", model },
    credentials: { accessToken: "fixture-token", providerSpecificData: {} },
    connectionId: "fixture-connection",
    clientRawRequest: { endpoint: "/v1/responses", body, headers: {
      accept: "text/event-stream",
      ...(userAgent ? { "user-agent": userAgent } : {}),
    } },
  });
  expect(result.success).toBe(true);
  expect(fetchMock).toHaveBeenCalledOnce();
  const [, options] = fetchMock.mock.calls[0];
  expect(options.headers["x-openai-internal-codex-responses-lite"]).toBe("true");
  const outbound = JSON.parse(options.body);
  expect(outbound).toMatchObject({ model, stream: true });
  expect(outbound.reasoning).toEqual({ effort: "medium", context: "all_turns", ...(summary ? { summary } : {}) });
  return result.response;
}

const created = { type: "response.created", response: { id: "resp_test", output: [] } };
const itemDone = (item, output_index) => ({ type: "response.output_item.done", item, output_index });
const completed = (output) => ({ type: "response.completed", response: { id: "resp_test", status: "completed", output, usage } });
const readEvents = async (response) => (await response.text()).split("\n")
  .filter(line => line.startsWith("data: ") && line !== "data: [DONE]")
  .map(line => JSON.parse(line.slice(6)));

afterEach(() => vi.restoreAllMocks());

describe("native Codex Responses summaries", () => {
  it.each([
    ["auto", undefined],
    ["detailed", undefined],
    ["auto", "codex-cli/0.144.1"],
    [undefined, undefined],
  ])("forwards %s and preserves summary event frames (user agent: %s)", async (summary, userAgent) => {
    const events = [created, ...summaryEvents, itemDone(reasoningItem, 0), completed([reasoningItem, messageItem])];
    const response = await runRequest({ summary, userAgent, events });
    const wireCopy = response.clone();
    expect(await readEvents(response)).toEqual(events);
    expect((await wireCopy.text()).split("\n").filter(line => line.startsWith("event: ")))
      .toEqual(events.map(event => `event: ${event.type}`));
  });

  it.each([undefined, "auto"])("does not invent a summary from reasoning token usage (summary request: %s)", async (summary) => {
    const events = [created, completed([messageItem])];
    expect(await readEvents(await runRequest({ summary, events }))).toEqual(events);
  });
});
