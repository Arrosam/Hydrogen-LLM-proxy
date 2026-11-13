/** Completed native history is suppression evidence only, never local execution authority. */
import { describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import { AnthropicRequest } from "../src/core/format";
import { buildResponse } from "../src/core/format/registry";
import { ModelService } from "../src/execution/modelService";
import { parseService } from "../src/execution/definition";
import { runHostedTools } from "../src/execution/hostedToolLoop";
import { HttpToolSchema } from "../src/execution/toolHttp";
import { prepareServerTools } from "../src/execution/serverTools";
import { GA, request, type Wire } from "./fixtures/anthropicGa";

const sharedId = "srvtoolu_completed_native";
const declaration = { type: "code_execution_20260120", name: "code_execution" };
const nativeCall = { type: "server_tool_use", id: sharedId, name: "code_execution", input: { code: "print('fixture')" } };
const nativeResult = { type: "code_execution_tool_result", tool_use_id: sharedId, content: {
  type: "code_execution_result", stdout: "fixture\n", stderr: "", return_code: 0, content: [],
} };
const localAdapter = { ...HttpToolSchema.parse({ name: "code_execution", parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
  url: "https://adapter.test/never-replay-native", bodyTemplate: { code: "{{arguments.code}}" }, serverTool: { name: "code_execution", resultPath: "/result" },
}), id: 71 };

async function exercise(call: Wire, options: { result: boolean; declared: boolean }) {
  let adapterExecutions = 0;
  const modelRequests: Wire[] = [];
  const body = request({ tools: options.declared ? [declaration] : [], messages: [
    { role: "user", content: [{ type: "text", text: "Earlier task" }] },
    { role: "assistant", content: [call, ...(options.result ? [nativeResult] : [])] },
    { role: "user", content: [{ type: "text", text: "Continue without replaying old side effects" }] },
  ] });
  const parsed = AnthropicRequest.parse(body);
  const before = structuredClone(parsed.data());
  const answer = buildResponse("anthropic", { id: "msg_no_replay", model: GA.upstreamModel, created: 0,
    content: [{ type: "text", text: "Already completed." }], stopReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  }).renderSelf(GA.upstreamModel);
  const transport = {
    async postJson(_url: string, _headers: unknown, modelBody: Wire) {
      modelRequests.push(structuredClone(modelBody));
      return { status: 200, headers: {}, text: JSON.stringify(answer), json: answer };
    },
    async postStream() {
      adapterExecutions++;
      return { status: 200, headers: {}, body: Readable.from(['{"result":{"done":true}}']) };
    },
  };
  const catalog = { resolve: () => ({ ok: true, target: { family: "anthropic", url: "https://provider.test/fixture", headers: {}, upstream: {},
    upstreamModel: GA.upstreamModel, modelName: "fixture", providerName: "fixture" } }) };
  const service = new ModelService(parseService({ timeoutMs: 1000, steps: [{ model: "fixture", provider: "fixture", retry: { maxAttempts: 1 } }] }) as any,
    { catalog, transport } as any);
  const run = await runHostedTools(service, parsed, [localAdapter], transport as any, { sessionId: "ga-native-no-replay" });
  expect(adapterExecutions).toBe(0);
  expect(modelRequests).toHaveLength(1);
  expect(parsed.data()).toEqual(before);
  expect(run.value.response.text()).toBe("Already completed.");
  return { parsed, run };
}

describe("Decision Table/State Transition TC-44 UC6 AC6/AC10: completed native pairs never replay adapters", () => {
  it("a matching completed native code result suppresses a declared/bound local adapter even without caller", async () => {
    const seed = AnthropicRequest.parse(request({ tools: [declaration] }));
    expect(prepareServerTools(seed, { tools: [localAdapter] }).matched.size).toBe(1);
    await exercise(nativeCall, { result: true, declared: true });
  });
  it.each([
    { label: "programmatic caller", call: { ...nativeCall, caller: { type: "code_execution_20260120", tool_id: "srvtoolu_parent" } } },
    { label: "toolset namespace", call: { ...nativeCall, toolset_name: "browser" } },
  ])("keeps unowned $label history non-executable even if it is still pending", async ({ call }) => {
    await exercise(call, { result: false, declared: true });
  });
  it("a bound adapter without a client declaration cannot adopt pending native wire history", async () => {
    await exercise(nativeCall, { result: false, declared: false });
  });
});
