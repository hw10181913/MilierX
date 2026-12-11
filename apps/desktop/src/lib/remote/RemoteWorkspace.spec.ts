// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import { readHostGroups, readHostProfiles, saveHostProfiles, saveHostWorkspace } from "./workspace";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), contexts: vi.fn(), ai: vi.fn(), mcp: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ connections: [] }) }));
vi.mock("@/components/remote/SftpPane.vue", () => ({ default: { render: () => h("div", { "data-sftp-pane": true }) } }));
vi.mock("@/components/icons/AppLogo.vue", () => ({ default: { render: () => h("span") } }));
vi.mock("@/components/remote/TerminalPane.vue", async () => {
  const { defineComponent, h, onMounted } = await import("vue");
  return {
    default: defineComponent({
      props: ["sessionId"],
      emits: ["ready", "ended", "error"],
      setup(props, { emit }) {
        onMounted(() => emit("ready", false));
        return () => h("div", { "data-session-id": props.sessionId }, [h("button", { onClick: () => emit("ended") }, "end session")]);
      },
    }),
  };
});
import RemoteWorkspace from "@/components/remote/RemoteWorkspace.vue";

let app: App | undefined;
let root: HTMLDivElement;
const host = { id: "demo-host", name: "开发主机", group: "开发", host: "example.test", port: 22, username: "tester", authMethod: "password" as const, keyPath: "" };
async function flush() {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
    await nextTick();
  }
}
function mount() {
  app = createApp(RemoteWorkspace, { active: true, onContext: mocks.contexts, onAi: mocks.ai, onMcp: mocks.mcp });
  return app.mount(root) as unknown as { newHost: () => void; newTerminal: (shell?: string) => void; focusSearch: () => void };
}
function button(name: string): HTMLButtonElement {
  const found = [...root.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.getAttribute("aria-label") === name || element.title === name || element.textContent?.trim() === name);
  if (!found) throw new Error(`Button not found: ${name}`);
  return found;
}
function dialog(name: string) {
  const element = root.querySelector<HTMLFormElement>(`form[aria-label="${name}"]`);
  if (!element) throw new Error(`Dialog missing: ${name}`);
  return element;
}
function input(element: HTMLInputElement, value: string) {
  element.value = value;
  element.dispatchEvent(new Event("input", { bubbles: true }));
}
function submit(form: HTMLFormElement) {
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.invoke.mockResolvedValue(undefined);
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(async () => {
  app?.unmount();
  app = undefined;
  await flush();
  root.remove();
});

describe("host workspace interactions", () => {
  it("creates, renames and deletes empty groups through usable dialog controls", async () => {
    mount();
    button("新建分组").click();
    await flush();
    input(dialog("新建主机分组").querySelector("input")!, "生产环境");
    submit(dialog("新建主机分组"));
    await flush();
    expect(root.querySelector('[data-host-group="生产环境"]')).toBeTruthy();
    expect(readHostGroups()).toContainEqual({ name: "生产环境", collapsed: false });
    button("重命名分组 生产环境").click();
    await flush();
    input(dialog("重命名主机分组").querySelector("input")!, "测试环境");
    submit(dialog("重命名主机分组"));
    await flush();
    expect(root.querySelector('[data-host-group="生产环境"]')).toBeNull();
    expect(root.querySelector('[data-host-group="测试环境"]')).toBeTruthy();
    button("删除分组 测试环境").click();
    await flush();
    submit(dialog("删除主机分组"));
    await flush();
    expect(root.querySelector('[data-host-group="测试环境"]')).toBeNull();
    expect(readHostGroups()).toEqual([{ name: "默认分组", collapsed: false }]);
  });

  it("persists group collapse and reveals matching hosts while searching", async () => {
    saveHostProfiles([host]);
    mount();
    button("折叠分组 开发").click();
    await flush();
    expect(root.querySelector('[aria-label="开发 主机列表"]')).toBeNull();
    expect(button("展开分组 开发").getAttribute("aria-expanded")).toBe("false");
    input(root.querySelector('input[aria-label="搜索主机"]')!, "开发主机");
    await flush();
    expect(root.querySelector('[aria-label="开发 主机列表"]')).toBeTruthy();
    input(root.querySelector('input[aria-label="搜索主机"]')!, "");
    await flush();
    expect(root.querySelector('[aria-label="开发 主机列表"]')).toBeNull();
    expect(readHostGroups()).toContainEqual({ name: "开发", collapsed: true });
  });

  it("moves hosts using the form group selector and creates a group from that form", async () => {
    saveHostProfiles([host]);
    mount();
    button("连接主机 开发主机").click();
    await flush();
    button("在主机配置中新建分组").click();
    await flush();
    input(dialog("新建主机分组").querySelector("input")!, "新环境");
    submit(dialog("新建主机分组"));
    await flush();
    expect((root.querySelector("#remote-host-group") as HTMLSelectElement).value).toBe("新环境");
    button("仅保存").click();
    await flush();
    expect(readHostProfiles()[0]?.group).toBe("新环境");
    expect(root.querySelector('[data-host-group="新环境"]')?.textContent).toContain("开发主机");
  });

  it("deleting a nonempty group preserves its hosts in the default group", async () => {
    saveHostProfiles([host]);
    mount();
    button("删除分组 开发").click();
    await flush();
    expect(dialog("删除主机分组").textContent).toContain("1 台主机会移到默认分组");
    submit(dialog("删除主机分组"));
    await flush();
    expect(readHostProfiles()).toEqual([{ ...host, group: "默认分组" }]);
    expect(root.querySelector('[data-host-group="默认分组"]')?.textContent).toContain("开发主机");
  });

  it("keeps host grouping unchanged and reports storage failure", async () => {
    saveHostProfiles([host]);
    mount();
    button("重命名分组 开发").click();
    await flush();
    input(dialog("重命名主机分组").querySelector("input")!, "新分组");
    const write = vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
      throw new Error("storage full");
    });
    submit(dialog("重命名主机分组"));
    await flush();
    write.mockRestore();
    expect(dialog("重命名主机分组").textContent).toContain("storage full");
    expect(root.querySelector('[data-host-group="开发"]')).toBeTruthy();
    expect(readHostProfiles()[0]?.group).toBe("开发");
  });

  it("reconnects a local terminal without accumulating ended tabs", async () => {
    const api = mount();
    api.newTerminal("cmd");
    await flush();
    button("end session").click();
    await flush();
    button("重新连接").click();
    await flush();
    expect(root.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expect(root.querySelectorAll("[data-session-id]")).toHaveLength(1);
    expect(mocks.invoke).toHaveBeenCalledWith("milierx_terminal_close", expect.objectContaining({ sessionId: expect.any(String) }));
    expect(root.textContent).toContain("CMD");
  });

  it("reconnects SSH only after submitting fresh credentials and replaces its ended tab", async () => {
    saveHostProfiles([host]);
    mount();
    button("连接主机 开发主机").click();
    await flush();
    submit(dialog("SSH 主机配置"));
    await flush();
    button("end session").click();
    await flush();
    button("重新连接").click();
    await flush();
    expect(root.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expect(dialog("SSH 主机配置").querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
    input(dialog("SSH 主机配置").querySelector('input[type="password"]')!, "fresh-password");
    submit(dialog("SSH 主机配置"));
    await flush();
    expect(root.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expect(root.querySelectorAll("[data-session-id]")).toHaveLength(1);
    expect(readHostProfiles()).toEqual([host]);
    expect(localStorage.getItem("milierx.host-workspace.v2")).not.toContain("fresh-password");
  });

  it("emits safe active context and routes AI/MCP buttons", async () => {
    saveHostWorkspace({ profiles: [{ ...host, keyPath: "private-key-path" }], groups: [] });
    mount();
    button("连接主机 开发主机").click();
    await flush();
    input(dialog("SSH 主机配置").querySelector('input[type="password"]')!, "never-share-this-password");
    submit(dialog("SSH 主机配置"));
    await flush();
    const latest = mocks.contexts.mock.calls[mocks.contexts.mock.calls.length - 1]?.[0];
    expect(latest).toMatchObject({ name: "开发主机", kind: "ssh", host: "example.test", username: "tester", status: "connected", sftpAvailable: false });
    expect(JSON.stringify(mocks.contexts.mock.calls)).not.toMatch(/never-share-this-password|private-key-path|password|passphrase/);
    button("终端 AI Agent").click();
    button("终端 MCP").click();
    expect(mocks.ai).toHaveBeenCalledOnce();
    expect(mocks.mcp).toHaveBeenCalledOnce();
  });

  it("offers toolbar methods for host creation, terminal creation and search focus", async () => {
    const api = mount();
    api.focusSearch();
    expect(document.activeElement).toBe(root.querySelector('input[aria-label="搜索主机"]'));
    api.newHost();
    await flush();
    expect(dialog("SSH 主机配置")).toBeTruthy();
    button("关闭主机配置").click();
    await flush();
    api.newTerminal("powershell");
    await flush();
    expect(root.querySelectorAll('[role="tab"]')).toHaveLength(1);
  });
});
