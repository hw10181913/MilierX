// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import { readHostGroups, readHostProfiles, saveHostProfiles, saveHostWorkspace } from "./workspace";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), contexts: vi.fn(), ai: vi.fn(), mcp: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/platform", () => ({ isWindows: () => true }));
vi.mock("@/components/remote/SftpPane.vue", () => ({ default: { render: () => h("div", { "data-sftp-pane": true }) } }));
vi.mock("@/components/remote/TerminalPane.vue", async () => {
  const { defineComponent, h, onMounted } = await import("vue");
  return {
    default: defineComponent({
      props: ["sessionId", "useSavedCredentials", "kind"],
      emits: ["ready", "ended", "error"],
      setup(props, { emit }) {
        onMounted(() => emit("ready", false));
        return () => h("div", { "data-session-id": props.sessionId, "data-use-saved": props.useSavedCredentials === true, "data-session-kind": props.kind }, [
          h("button", { onClick: () => emit("ended") }, "end session"),
        ]);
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
  it("offers terminal-only actions when no session is open", async () => {
    mount();
    await flush();
    expect(root.textContent).toContain("暂无终端会话");
    expect(root.querySelector(".workspace-card")?.textContent).toContain("添加远程主机");
    expect(button("导入会话")).toBeTruthy();
    expect(root.textContent).not.toContain("数据库");
  });

  it("tests SSH with unsaved values and never opens a tab or saves a credential", async () => {
    mocks.invoke.mockResolvedValue("authenticated");
    mount().newHost();
    await flush();
    const form = dialog("SSH 主机配置");
    input(form.querySelector('input[placeholder="IP 或域名"]')!, "test.example.test");
    input(form.querySelector('input[autocomplete="username"]')!, "operator");
    input(form.querySelector('input[type="password"]')!, "fixture-password");
    button("测试连接").click();
    await flush();
    expect(form.querySelector('[role="status"]')?.textContent).toContain("身份验证已通过");
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_terminal_test", { config: expect.objectContaining({ kind: "ssh", host: "test.example.test", username: "operator", password: "fixture-password" }) });
    expect(readHostProfiles()).toHaveLength(0);
    expect(root.querySelector("[data-session-id]")).toBeNull();
    input(form.querySelector('input[type="password"]')!, "invalid-test-password");
    await flush();
    expect(form.textContent).not.toContain("身份验证已通过");
    mocks.invoke.mockRejectedValue("SSH authentication failed");
    button("测试连接").click();
    await flush();
    expect(form.querySelector('[role="alert"]')?.textContent).toContain("SSH authentication failed");
  });

  it("reports RDP port reachability without launching the viewer", async () => {
    mocks.invoke.mockResolvedValue("reachable");
    mount().newHost();
    await flush();
    const select = dialog("SSH 主机配置").querySelector("select")!;
    select.value = "rdp";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    const form = dialog("RDP 主机配置");
    input(form.querySelector('input[placeholder="IP 或域名"]')!, "desk.example.test");
    button("测试连接").click();
    await flush();
    expect(form.querySelector('[role="status"]')?.textContent).toContain("端口可达");
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_terminal_test", { config: expect.objectContaining({ kind: "rdp", host: "desk.example.test", port: 3389 }) });
    expect(readHostProfiles()).toHaveLength(0);
  });

  it.each([
    ["rdp", "RDP", 3389, "Windows 远程桌面"],
    ["vnc", "VNC", 5900, "TigerVNC Viewer"],
  ] as const)("saves %s and hands its actual endpoint to the desktop viewer", async (protocol, label, port, client) => {
    mocks.invoke.mockResolvedValue(client);
    mount().newHost();
    await flush();
    const select = dialog("SSH 主机配置").querySelector("select")!;
    select.value = protocol;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    const form = dialog(`${label} 主机配置`);
    expect(form.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe(String(port));
    expect(form.querySelector('input[autocomplete="username"], input[type="password"]')).toBeNull();
    input(form.querySelector('input[placeholder="IP 或域名"]')!, "desktop.example.test");
    submit(form);
    await flush();
    expect(readHostProfiles()).toMatchObject([{ protocol, host: "desktop.example.test", port, username: "" }]);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_remote_desktop_open", { protocol, host: "desktop.example.test", port });
    expect(root.querySelector('[role="status"]')?.textContent).toContain(client);
    expect(root.querySelector("[data-session-id]")).toBeNull();
  });

  it("keeps the VNC form open and shows why the external client could not start", async () => {
    saveHostProfiles([{ ...host, protocol: "vnc", port: 5901 }]);
    mocks.invoke.mockRejectedValue("找不到 VNC 客户端");
    mount();
    button("连接主机 开发主机").click();
    await flush();
    submit(dialog("VNC 主机配置"));
    await flush();
    expect(dialog("VNC 主机配置").querySelector('[role="alert"]')?.textContent).toContain("找不到 VNC 客户端");
    expect(root.querySelector("[data-session-id]")).toBeNull();
  });

  it("opens Telnet in a terminal tab and keeps it out of AI and MCP context", async () => {
    saveHostProfiles([{ ...host, protocol: "telnet", port: 2323 }]);
    mount();
    button("连接主机 开发主机").click();
    await flush();
    const form = dialog("Telnet 主机配置");
    expect(form.textContent).toContain("明文");
    expect(form.querySelector('input[type="password"]')).toBeNull();
    submit(form);
    await flush();
    expect(root.querySelector('[data-session-kind="telnet"]')).toBeTruthy();
    expect(button("Telnet 会话不支持 MCP").disabled).toBe(true);
    expect(mocks.contexts.mock.calls.every(([context]) => context === null)).toBe(true);
    expect(mocks.invoke).not.toHaveBeenCalledWith("milierx_remote_desktop_open", expect.anything());
    expect(root.querySelector("[data-sftp-pane]")).toBeNull();
  });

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

  it("samples only an enabled active SSH session and discards pending results on stop", async () => {
    vi.useFakeTimers();
    try {
      saveHostProfiles([host]);
      let resolveFirstSample: (sample: unknown) => void = () => {};
      const samples = () => mocks.invoke.mock.calls.filter(([command]) => command === "milierx_monitor_sample");
      mocks.invoke.mockImplementation((command) => command === "milierx_monitor_sample"
        ? new Promise((resolve) => { resolveFirstSample = resolve; })
        : Promise.resolve());
      const api = mount();
      api.newTerminal("cmd");
      await flush();
      expect(root.textContent).not.toContain("系统监控");
      button("连接主机 开发主机").click();
      await flush();
      submit(dialog("SSH 主机配置"));
      await flush();
      expect(samples()).toHaveLength(0);
      button("系统监控").click();
      await flush();
      expect(samples()).toHaveLength(1);
      button("停止监控").click();
      await flush();
      resolveFirstSample({ system: "Stale Linux", timezone: "UTC", uptimeSeconds: 60,
        cpu: {}, memory: { total: 1024, used: 512, reclaimable: 0, free: 512 }, network: {}, disks: {}, filesystems: [] });
      await flush();
      await vi.advanceTimersByTimeAsync(4000);
      expect(samples()).toHaveLength(1);
      expect(root.textContent).not.toContain("Stale Linux");
      button("系统监控").click();
      await flush();
      expect(samples()).toHaveLength(2);
      api.newTerminal("cmd");
      await flush();
      resolveFirstSample({ system: "Inactive Linux", timezone: "UTC", uptimeSeconds: 60,
        cpu: {}, memory: { total: 1024, used: 512, reclaimable: 0, free: 512 }, network: {}, disks: {}, filesystems: [] });
      await flush();
      await vi.advanceTimersByTimeAsync(4000);
      expect(samples()).toHaveLength(2);
      expect(root.textContent).not.toContain("Inactive Linux");
    } finally {
      vi.useRealTimers();
    }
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

  it("uses credentials by reference for the matching host and clears them when the endpoint changes", async () => {
    saveHostProfiles([host]);
    mocks.invoke.mockImplementation((command) => Promise.resolve(
      command === "milierx_host_credentials_status" ? { password: true, passphrase: false } : undefined,
    ));
    mount();
    button("连接主机 开发主机").click();
    await flush();
    expect(dialog("SSH 主机配置").querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
    submit(dialog("SSH 主机配置"));
    await flush();
    expect(root.querySelector("[data-session-id]")?.getAttribute("data-use-saved")).toBe("true");

    button("编辑主机").click();
    await flush();
    input(dialog("SSH 主机配置").querySelector('input[placeholder="IP 或域名"]')!, "other.example.test");
    await flush();
    expect(dialog("SSH 主机配置").textContent).not.toContain("使用已保存的凭据");
    submit(dialog("SSH 主机配置"));
    await flush();
    expect(mocks.invoke).toHaveBeenCalledWith("milierx_host_credentials_forget", {
      scope: expect.objectContaining({ profileId: host.id, host: host.host, username: host.username }),
    });
    const sessions = root.querySelectorAll("[data-session-id]");
    expect(sessions[sessions.length - 1]?.getAttribute("data-use-saved")).toBe("false");
  });

  it("reveals a saved password only on request and uses it by reference", async () => {
    saveHostProfiles([host]);
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "milierx_host_credentials_status") return { password: true, passphrase: false };
      if (command === "milierx_host_credentials_reveal_password") return "fixture-saved-password";
    });
    mount();
    button("连接主机 开发主机").click();
    await flush();
    const form = dialog("SSH 主机配置");
    expect(form.querySelector("input[readonly]")).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalledWith("milierx_host_credentials_reveal_password", expect.anything());
    button("查看密码").click();
    await flush();
    expect(form.querySelector<HTMLInputElement>("input[readonly]")?.value).toBe("fixture-saved-password");
    expect(form.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
    button("隐藏密码").click();
    expect(form.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
    submit(form);
    await flush();
    expect(root.querySelector("[data-session-id]")?.getAttribute("data-use-saved")).toBe("true");
    expect(localStorage.getItem("milierx.host-workspace.v2")).not.toContain("fixture-saved-password");
  });

  it("drops a password lookup when the selected endpoint changes", async () => {
    saveHostProfiles([host]);
    let resolvePassword!: (password: string) => void;
    const pending = new Promise<string>((resolve) => { resolvePassword = resolve; });
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "milierx_host_credentials_status") return { password: true, passphrase: false };
      if (command === "milierx_host_credentials_reveal_password") return pending;
    });
    mount();
    button("连接主机 开发主机").click();
    await flush();
    button("查看密码").click();
    const form = dialog("SSH 主机配置");
    input(form.querySelector('input[placeholder="IP 或域名"]')!, "other.example.test");
    resolvePassword("fixture-late-password");
    await flush();
    expect(form.querySelector("input[readonly]")).toBeNull();
    expect(form.textContent).not.toContain("fixture-late-password");
  });

  it("saves an opted-in password to the native store after connection and omits it from host metadata", async () => {
    saveHostProfiles([host]);
    mount();
    button("连接主机 开发主机").click();
    await flush();
    const form = dialog("SSH 主机配置");
    input(form.querySelector('input[type="password"]')!, "test-password");
    form.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "milierx_host_credentials_save")).toHaveLength(0);
    submit(form);
    await flush();
    expect(mocks.invoke).toHaveBeenCalledWith("milierx_host_credentials_save", {
      scope: expect.objectContaining({ profileId: host.id, host: host.host }),
      credentials: { password: "test-password", passphrase: "" },
    });
    expect(localStorage.getItem("milierx.host-workspace.v2")).not.toContain("test-password");
    expect(JSON.stringify(mocks.contexts.mock.calls)).not.toContain("test-password");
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
