// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import AgentConnections from "@/components/aiWorkbench/AgentConnections.vue";
import { agentModels, agentServers, type AgentModelEntry, type AgentServer } from "../models";

const mock = vi.hoisted(() => ({ invoke: vi.fn(), change: vi.fn(), models: vi.fn(), test: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mock.invoke }));
vi.mock("@/lib/backend/tauri", () => ({ aiTestConnection: mock.test }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/stores/settingsStore", () => ({
  AI_PROVIDER_PRESETS: {
    "openai-compatible": { label: "OpenAI", provider: "openai-compatible", endpoint: "", model: "", authMethod: "bearer", apiStyle: "completions", requiresApiKey: false },
    ollama: { label: "Ollama", provider: "ollama", endpoint: "http://localhost:11434/v1", model: "sample", authMethod: "bearer", apiStyle: "completions", requiresApiKey: false },
  },
}));

let host: HTMLElement;
let app: App;
const server: AgentServer = { id: "mcp-personal", name: "查询工具", url: "https://tools.test/mcp", enabled: true };
const item: AgentModelEntry = { id: "model-sample", name: "已存模型", provider: "openai-compatible", apiStyle: "completions", model: "sample", endpoint: "https://llm.test/v1", authMethod: "bearer" };

function mount(managed = false) {
  const state = reactive({ managed });
  app = createApp(
    defineComponent(
      () => () =>
        h(AgentConnections, {
          workspace: "demo",
          managed: state.managed,
          models: agentModels([], state.managed ? [{ ...item, id: "auth-model-personal" }] : undefined, [item]),
          servers: agentServers([server], state.managed ? [{ ...server, id: "auth-mcp-personal" }] : undefined),
          onChange: mock.change,
          onModelsChange: mock.models,
        }),
    ),
  );
  app.mount(host);
}

function button(label: string) {
  const element = [...host.querySelectorAll("button")].find((x) => (x.getAttribute("aria-label") || x.textContent.trim()) === label);
  if (!element) throw new Error("Missing button " + label);
  return element;
}
function fill(selector: string, value: string) {
  const element = host.querySelector<HTMLInputElement>(selector)!;
  element.value = value;
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("crypto", webcrypto);
  mock.invoke.mockResolvedValue("");
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => {
  app.unmount();
  host.remove();
  vi.unstubAllGlobals();
});

describe("AI 工作台连接设置", () => {
  it("registers a model using a provider preset without including its credential in emitted preferences", async () => {
    mount();
    button("添加模型").click();
    await nextTick();
    const provider = host.querySelector("select")!;
    provider.value = "ollama";
    provider.dispatchEvent(new Event("change"));
    await nextTick();
    expect(host.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe("http://localhost:11434/v1");
    fill("input", "本机");
    fill("input[type=password]", "not-in-settings");
    host.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(mock.models).toHaveBeenCalledOnce());
    const saved = mock.models.mock.calls[0][0];
    expect(saved[1]).toMatchObject({ name: "本机", provider: "ollama", model: "sample" });
    expect(JSON.stringify(saved)).not.toContain("not-in-settings");
    expect(mock.invoke).toHaveBeenCalledWith("ai_space_secret_set", expect.objectContaining({ workspace: "demo", value: "not-in-settings" }));
    expect(host.querySelector("input[type=password]")).toBeNull();
  });

  it("editing the endpoint disables the service and clears only its old binding", async () => {
    mount();
    button("MCP 1").click();
    await nextTick();
    button("编辑 查询工具").click();
    await nextTick();
    fill("input[type=url]", "https://replacement.test/mcp");
    await nextTick();
    expect(host.textContent).toContain("原凭据会清除");
    host.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(mock.change).toHaveBeenCalledOnce());
    expect(mock.change).toHaveBeenCalledWith([{ ...server, url: "https://replacement.test/mcp", enabled: false }]);
    expect(mock.invoke).toHaveBeenCalledExactlyOnceWith("ai_space_secret_set", expect.objectContaining({ workspace: "demo", value: "" }));
  });

  it("never commits edits after a failed vault write, disallows addresses containing inline secrets", async () => {
    mount();
    button("编辑 已存模型").click();
    await nextTick();
    fill("input[type=url]", "https://example.test/?token=test");
    host.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await nextTick();
    expect(host.querySelector("[role=alert]")?.textContent).toContain("不能包含账号");
    expect(mock.invoke).not.toHaveBeenCalled();
    fill("input[type=url]", item.endpoint);
    fill("input[type=password]", "sample-only");
    mock.invoke.mockRejectedValue(new Error("sample-only"));
    host.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(host.querySelector("[role=alert]")?.textContent).toContain("无法保存"));
    expect(mock.models).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("sample-only");
  });

  it("keeps organization endpoints read-only, letting users enable a service explicitly", async () => {
    mount(true);
    expect(host.textContent).toContain("平台授权");
    expect(host.textContent).not.toContain("添加模型");
    expect(host.querySelector("[aria-label^='编辑']")).toBeNull();
    button("MCP 1").click();
    await nextTick();
    expect(host.textContent).not.toContain("添加服务");
    const checkbox = host.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    expect(checkbox.checked).toBe(false);
    checkbox.click();
    expect(mock.change).toHaveBeenCalledWith([{ ...server, id: "auth-mcp-personal", enabled: true }]);
    expect(mock.invoke).not.toHaveBeenCalled();
  });

  it("tests the chosen model and requires a second click to remove a private model", async () => {
    mount();
    mock.test.mockResolvedValue({ success: true, latencyMs: 15 });
    button("测试连接").click();
    await vi.waitFor(() => expect(host.querySelector("[role=status]")?.textContent).toContain("15 ms"));
    button("删除 已存模型").click();
    await nextTick();
    expect(mock.models).not.toHaveBeenCalled();
    button("确认删除").click();
    await vi.waitFor(() => expect(mock.models).toHaveBeenCalledWith([]));
  });
});
