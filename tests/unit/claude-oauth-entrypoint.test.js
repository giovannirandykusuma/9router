import { expect, it } from "vitest";
import { computeCch, finalizeClaudeRequest } from "../../open-sse/utils/claudeCloaking.js";

it.each([false, true])("signs the outbound sdk-cli billing line (client line: %s)", (hasClientHeader) => {
  const billingPrefix = "x-anthropic-billing-header:";
  const system = [{ type: "text", text: "Keep the useful system prompt." }];
  if (hasClientHeader) system.unshift({ type: "text", text: `${billingPrefix} cc_version=2.1.000; cc_entrypoint=cli; cch=abcde;` });
  const body = {
    system,
    messages: [{ role: "user", content: "Leave this user text alone: cch=12345;" }],
    tools: Array.from({ length: 30 }, (_, i) => ({ name: `tool_${i}`, input_schema: { type: "object", properties: {} } })),
  };
  const outbound = finalizeClaudeRequest(body, "claude", "claude", { accessToken: "sk-ant-oat-fixture" });
  const lines = outbound.system.filter(({ text }) => text.startsWith(billingPrefix));
  expect(lines).toHaveLength(1);
  expect(lines[0].text).toContain("cc_entrypoint=sdk-cli;");
  expect(lines[0].text).not.toContain("cc_version=2.1.000;");
  const [, signature] = lines[0].text.match(/\bcch=([0-9a-f]{5});/);
  const unsigned = structuredClone(outbound);
  const line = unsigned.system.find(({ text }) => text.startsWith(billingPrefix));
  line.text = line.text.replace(`cch=${signature};`, "cch=00000;");
  expect(signature).toBe(computeCch(JSON.stringify(unsigned)));
  expect(outbound.messages).toEqual(body.messages);
});
