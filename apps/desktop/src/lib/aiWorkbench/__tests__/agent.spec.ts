import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiCompletionRequest, AiStreamChunk } from "@/lib/backend/tauri";
import type { PreparedRequest } from "@/lib/apiWorkbench/request";
import type { ApiResponse } from "@/lib/apiWorkbench/model";
import { agentModels, agentServers, runAgent, type AgentRequest } from "../agent";
import { defaultEntry, endpointUrl, loadCredential, modelConfig, saveCredential, testModel } from "../models";
import { connectMcp } from "../mcp";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  request: vi.fn(),
  stream: vi.fn(),
  test: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/tauri", () => ({ aiStream: mocks.stream, aiTestConnection: mocks.test }));
vi.mock("@/lib/apiWorkbench/transport", () => ({ sendRequest: mocks.request }));
vi.mock("@/stores/settingsStore", () => ({
  AI_PROVIDER_PRESETS: {
    ollama: { provider: "ollama", endpoint: "http://localhost:11434/v1", model: "local", apiStyle: "completions", authMethod: "bearer", requiresApiKey: false },
    openai: { provider: "openai", endpoint: "https://example.test/v1", model: "cloud", apiStyle: "completions", authMethod: "bearer", requiresApiKey: true },
    "codex-cli": { provider: "codex-cli" },
  },
}));

const local = { ...defaultEntry("ollama", "desktop"), name: "Ollama", apiKey: "" };
const personal = { ...defaultEntry("openai", "model-1"), name: "我的模型" };
const granted = { ...personal, id: "auth-model-778" };
const server = { id: "mcp-1", name: "资料", url: "https://example.test/mcp", enabled: true };
const config = agentModels([local])[0];

function runtime(extra: Partial<AgentRequest> = {}): AgentRequest {
  return {
    workspace: "user-a",
    servers: [],
    messages: [{ role: "user", text: "帮我查资料" }],
    model: config,
    signal: new AbortController().signal,
    ...extra,
  };
}
function stream(...chunks: string[]) {
  return async (id: string, _request: AiCompletionRequest, onChunk: (chunk: AiStreamChunk) => void) => {
    for (const delta of chunks) onChunk({ session_id: id, delta, reasoning_delta: "private", done: false });
    onChunk({ session_id: id, delta: "", done: true });
  };
}
const action = JSON.stringify({ type: "tool", id: "t1", arguments: { query: "工作台" } });
const requests = () => mocks.request.mock.calls.map(([request]) => request as PreparedRequest);
function reply(request: PreparedRequest): Partial<ApiResponse> {
  const data = JSON.parse(request.body || "{}");
  let result: unknown = {};
  const headers = [];
  if (data.method === "initialize") {
    result = { protocolVersion: "2025-06-18", capabilities: { tools: {} } };
    headers.push({ key: "MCP-Session-ID", value: "session-private" });
  } else if (data.method === "notifications/initialized") {
    return { status: 202, headers: [], body: "" };
  } else if (data.method === "tools/list") {
    result = data.params.cursor ? { tools: [{ name: "get", inputSchema: {} }] } : { tools: [{ name: "search", inputSchema: { type: "object" } }], nextCursor: "second" };
  } else if (data.method === "tools/call") {
    headers.push({ key: "Content-Type", value: "text/event-stream; charset=utf-8" });
    const json = JSON.stringify({ jsonrpc: "2.0", id: data.id, result: { content: [{ type: "text", text: "条目 7 secret-token session-private" }] } });
    return { status: 200, headers, body: ":comment\r\n\r\ndata: " + json + "\r\n\r\n" };
  }
  return { status: 200, headers, body: JSON.stringify({ jsonrpc: "2.0", id: data.id, result }) };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.invoke.mockResolvedValue("secret-token");
  mocks.request.mockImplementation(async (req: PreparedRequest) => reply(req));
});
afterEach(() => vi.useRealTimers());

describe("AI 工作台的模型与授权边界", () => {
  it("keeps multiple HTTP models, deduplicates presets and excludes CLI agents", () => {
    const models = agentModels(
      [
        { ...local, models: [{ name: "local" }, { name: "extra" }] },
        { ...local, provider: "codex-cli" },
      ],
      undefined,
      [personal],
    );
    expect(models.map((item) => item.config.model)).toEqual(["cloud", "local", "extra"]);
    expect(new Set(models.map((m) => m.id)).size).toBe(3);
  });

  it("uses only server grants, even for an empty or malformed grant list", () => {
    expect(agentModels([local], [], [personal])).toEqual([]);
    expect(agentModels([local], null)).toEqual([]);
    const [model] = agentModels([local], [{ ...granted, apiKey: "forbidden", skipTlsVerify: true, proxyUrl: "forbidden" }], [personal]);
    expect(JSON.stringify(model)).not.toContain("forbidden");
    expect(model.config.skipTlsVerify).toBeUndefined();
    expect(agentServers([server], [])).toEqual([]);
    const managed = { ...server, id: "auth-mcp-1", token: "forbidden", enabled: true };
    expect(agentServers([server], [managed])[0].enabled).toBe(false);
    expect(agentServers([managed], [managed])[0]).toEqual({ ...server, id: managed.id, origin: "authorized" });
    expect(agentServers([{ ...managed, url: "https://other.test" }], [managed])[0].enabled).toBe(false);
  });

  it.each(["", "ftp://host", "https://user:pass@host", "https://host/x?token=foo", "http://host/#fragment", "https://host/\r\ndata"])("rejects unsuitable endpoint %s", (address) => {
    expect(endpointUrl(address)).toBe("");
  });

  it("binds local credentials to workspace, ID and endpoint and never stores keys in model records", async () => {
    await saveCredential("workspace", personal, "value");
    await loadCredential("workspace", personal);
    await loadCredential("workspace", { ...personal, endpoint: "https://new.test/v1" });
    const keys = mocks.invoke.mock.calls.map(([, args]) => args.key);
    expect(keys[0]).toMatch(/^model-[0-9a-f]{64}$/);
    expect(keys[0]).toEqual(keys[1]);
    expect(keys[2]).not.toEqual(keys[1]);
    expect(mocks.invoke).toHaveBeenCalledWith("ai_space_secret_set", { workspace: "workspace", key: keys[0], value: "value" });
    await expect(saveCredential("workspace", granted, "x")).rejects.toThrow("平台管理");
    const [model] = agentModels([], [granted]);
    expect((await modelConfig("workspace", model)).apiKey).toEqual("secret-token");
    expect(mocks.invoke).toHaveBeenLastCalledWith("ai_space_secret_get", { workspace: "workspace", key: granted.id });
    expect(model.config.apiKey).toEqual("");
  });

  it("handles missing keys and hides service error bodies", async () => {
    mocks.invoke.mockResolvedValue(null);
    await expect(modelConfig("workspace", agentModels([], [granted])[0])).rejects.toThrow("缺少");
    mocks.test.mockRejectedValue(new Error("server secret"));
    await expect(testModel("workspace", config)).rejects.toThrow("连接失败");
    mocks.test.mockResolvedValue({ success: true, latencyMs: 123 });
    await expect(testModel("workspace", config)).resolves.toContain("123 ms");
  });
});

describe("Agent 会话与 MCP Streamable HTTP", () => {
  it("streams only visible text, preserves recent messages and limits source metadata", async () => {
    mocks.stream.mockImplementation(stream("<thi", "nk>隐藏", "</think>公开", "回答"));
    const onText = vi.fn();
    const answer = await runAgent(
      runtime({
        onText,
        messages: [
          { role: "user", text: "上文" },
          { role: "assistant", text: "答复" },
          { role: "user", text: "本次问题" },
        ],
        sources: [{ title: "条目", text: "授权正文", url: "https://secret.test/" }],
      }),
    );
    expect(answer).toBe("公开回答");
    expect(onText.mock.calls.flat().every((text) => ["公开", "公开回答"].includes(text))).toBe(true);
    const request = mocks.stream.mock.calls[0][1];
    expect(request.messages[0].content).toBe("上文");
    expect(request.messages[2].content).toContain("授权正文");
    expect(JSON.stringify(request)).not.toContain("secret.test");
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("negotiates a session, follows cursors, validates approval and passes only sanitized text to the model", async () => {
    const onStep = vi.fn();
    const onText = vi.fn();
    mocks.stream.mockImplementationOnce(stream(action)).mockImplementationOnce(stream("返回结果"));
    const approve = vi.fn(async (value) => {
      expect(value.tool).toBe("search");
      expect(value.url).toBe(server.url);
      expect(requests()).toHaveLength(4);
      value.arguments.query = "edited";
      return true;
    });
    expect(await runAgent(runtime({ servers: [server], approve, onStep, onText }))).toBe("返回结果");
    expect(approve).toHaveBeenCalledOnce();
    expect(onText).toHaveBeenCalledExactlyOnceWith("返回结果");
    const [initialize, initialized, first, second, call, close] = requests();
    expect(JSON.parse(initialize.body!).method).toEqual("initialize");
    expect(JSON.parse(initialized.body!)).not.toHaveProperty("id");
    expect(first.headers).toContainEqual({ key: "Mcp-Session-Id", value: "session-private" });
    expect(first.headers).toContainEqual({ key: "MCP-Protocol-Version", value: "2025-06-18" });
    expect(first.headers).toContainEqual({ key: "Authorization", value: "Bearer secret-token" });
    expect(JSON.parse(second.body!).params.cursor).toBe("second");
    expect(JSON.parse(call.body!)).toMatchObject({ method: "tools/call", params: { name: "search", arguments: { query: "工作台" } } });
    expect(close.method).toBe("DELETE");
    expect(JSON.stringify(mocks.stream.mock.calls[1][1])).toContain("条目 7");
    for (const value of [onStep.mock.calls, mocks.stream.mock.calls[1][1]]) {
      expect(JSON.stringify(value)).not.toMatch(/session-private|secret-token|private/);
    }
  });

  it("does not execute disabled, unknown or rejected tools", async () => {
    mocks.stream.mockImplementation(stream(action));
    const approve = vi.fn().mockResolvedValue(false);
    await expect(runAgent(runtime({ servers: [server], approve }))).resolves.toContain("未获批准");
    expect(approve).toHaveBeenCalledOnce();
    mocks.stream.mockImplementation(stream(action.replace("t1", "missing")));
    await expect(runAgent(runtime({ servers: [server], approve }))).rejects.toThrow("未开放");
    expect(requests().some((r) => r.body?.includes("tools/call"))).toBe(false);
    mocks.request.mockClear();
    await runAgent(runtime({ servers: [{ ...server, enabled: false }], approve }));
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("stops while waiting for authorization and ignores late approvals", async () => {
    const controller = new AbortController();
    mocks.stream.mockImplementation(stream(action));
    const approve = vi.fn(async () => {
      controller.abort();
      return true;
    });
    await expect(runAgent(runtime({ signal: controller.signal, servers: [server], approve }))).rejects.toMatchObject({ name: "AbortError" });
    expect(requests().some((r) => r.body?.includes("tools/call"))).toBe(false);
  });

  it("rejects truncated, unmatched and error responses without attempting a call", async () => {
    for (const response of [{ status: 403 }, { status: 200, truncated: true }, { status: 200, body: '{"jsonrpc":"2.0","id":2,"result":{}}', headers: [] }]) {
      mocks.request.mockResolvedValueOnce(response);
      await expect(connectMcp("workspace", server, new AbortController().signal)).rejects.toThrow("MCP");
    }
    expect(mocks.request).toHaveBeenCalledTimes(3);
  });

  it("fails closed after repeated pagination and never calls an undeclared name", async () => {
    mocks.request.mockImplementation(async (request: PreparedRequest) => reply({ ...request, body: request.body?.replace('"cursor":"second"', '"x":"second"') || null }));
    await expect(connectMcp("workspace", server, new AbortController().signal)).rejects.toThrow("分页");
    mocks.request.mockImplementation(async (request: PreparedRequest) => reply(request));
    const mcp = await connectMcp("workspace", server, new AbortController().signal);
    await expect(mcp.call("other", {})).rejects.toThrow("未找到");
    mcp.close();
  });

  it("caps tool rounds, never retries a failed tool and hides raw model errors", async () => {
    const approve = vi.fn().mockResolvedValue(true);
    mocks.stream.mockImplementation(stream(action));
    await expect(runAgent(runtime({ servers: [server], approve }))).rejects.toThrow("轮次上限");
    expect(approve).toHaveBeenCalledTimes(5);
    mocks.request.mockClear();
    mocks.request.mockImplementation(async (request: PreparedRequest) => (request.body?.includes("tools/call") ? { status: 500 } : reply(request)));
    await expect(runAgent(runtime({ servers: [server], approve }))).rejects.toThrow("HTTP 500");
    expect(requests().filter((r) => r.body?.includes("tools/call"))).toHaveLength(1);
    mocks.stream.mockRejectedValue(new Error("secret token"));
    await expect(runAgent(runtime())).rejects.toThrow("模型请求失败");
  });
});
