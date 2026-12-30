// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import { HOST_WORKSPACE_RESTORED, readHostGroups, readHostProfiles, saveHostProfiles, saveHostWorkspace } from "./workspace";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), contexts: vi.fn(), ai: vi.fn(), mcp: vi.fn(), copy: vi.fn(), toast: vi.fn(), find: vi.fn(), sftp: vi.fn(() => false), vnc: vi.fn() }));
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: mocks.copy }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/platform", () => ({ isWindows: () => true }));
vi.mock("@/components/remote/SftpPane.vue", () => ({ default: { render: () => h("div", { "data-sftp-pane": true }) } }));
vi.mock("@/components/remote/VncPane.vue", async () => {
  const { defineComponent, h, onMounted } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      props: ["sessionId", "profile", "password", "useSavedCredentials", "active"],
      emits: ["ready", "ended", "reconnect"],
      setup(props, { emit }) {
        onMounted(() => mocks.vnc({ ...props }));
        return () => h("div", { "data-vnc": props.sessionId }, [
          h("button", { onClick: () => emit("ready") }, "VNC 登录成功"),
          h("button", { onClick: () => emit("ended") }, "VNC 已断开"),
          h("button", { onClick: () => emit("reconnect") }, "VNC 重新连接"),
        ]);
      },
    }),
  };
});
vi.mock("@/components/remote/TerminalPane.vue", async () => {
  const { defineComponent, h, onMounted } = await import("vue");
  return {
    default: defineComponent({
      props: ["sessionId", "useSavedCredentials", "kind"],
      emits: ["ready", "ended", "error"],
      setup(props, { emit, expose }) {
        expose({ openSearch: () => mocks.find(props.sessionId) });
        onMounted(() => emit("ready", mocks.sftp()));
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
function choose(select: HTMLSelectElement, value: string) {
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}
async function newDesktopProfile(protocol: "rdp" | "vnc") {
  mount().newHost();
  await flush();
  choose(dialog("SSH 主机配置").querySelector("select")!, protocol);
  await flush();
  const form = dialog(protocol.toUpperCase() + " 主机配置");
  input(form.querySelector("#remote-host-address")!, "desktop.example.test");
  return form;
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
  it("clears stale latency when syncing a changed endpoint without probing automatically", async () => {
    saveHostProfiles([host]);
    mount();
    mocks.invoke.mockResolvedValueOnce({ status: "unreachable" });
    button("测试 开发主机 延迟，未测试").click();
    await flush();
    expect(button("测试 开发主机 延迟，不可达")).toBeTruthy();

    saveHostProfiles([{ ...host, host: "updated.example.test" }]);
    window.dispatchEvent(new Event(HOST_WORKSPACE_RESTORED));
    await flush();
    expect(root.textContent).toContain("updated.example.test");
    expect(button("测试 开发主机 延迟，未测试")).toBeTruthy();
    expect(mocks.invoke).toHaveBeenCalledOnce();
  });

  it("offers terminal-only actions when no session is open", async () => {
    mount();
    await flush();
    expect(root.textContent).toContain("暂无主机");
    expect(button("添加主机")).toBeTruthy();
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

  it("routes advanced SSH values to test without saving and clears the result after a transport change", async () => {
    mocks.invoke.mockResolvedValue("authenticated");
    mount().newHost();
    await flush();
    const form = dialog("SSH 主机配置");
    input(form.querySelector("#remote-host-address")!, "dev.example.test");
    button("连接设置").click();
    await flush();
    expect(button("连接设置").getAttribute("aria-current")).toBe("location");
    input(form.querySelector("#remote-timeout")!, "12500");
    input(form.querySelector("#remote-interval")!, "5400");
    choose(form.querySelector("#remote-term")!, "vt100");
    button("测试连接").click();
    await flush();
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_terminal_test", {
      config: expect.objectContaining({ connectTimeoutMs: 12500, keepaliveIntervalMs: 5400, terminalType: "vt100" }),
    });
    expect(form.querySelector('[role="status"]')?.textContent).toContain("身份验证已通过");
    button("连接保活").click();
    await flush();
    expect(form.querySelector('[role="status"]')).toBeNull();
    expect(form.querySelector("#remote-interval")).toBeNull();
    button("连接保活").click();
    await flush();
    expect(form.querySelector<HTMLInputElement>("#remote-interval")!.value).toBe("5400");
    expect(readHostProfiles()).toEqual([]);
    expect(root.querySelector('[role="tab"]')).toBeNull();
  });

  it("shows inline errors at the invalid field and never saves, connects or sends invalid settings", async () => {
    mount().newHost();
    await flush();
    const form = dialog("SSH 主机配置");
    input(form.querySelector("#remote-host-address")!, "test.example.test");
    for (const [id, badValue] of [["remote-timeout", "200"], ["remote-interval", "0"], ["remote-directory", "relative/path"]] as const) {
      const field = form.querySelector<HTMLInputElement>("#" + id)!;
      input(field, badValue);
      button("测试连接").click();
      button("仅保存").click();
      submit(form);
      await flush();
      expect(document.activeElement).toBe(field);
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(form.querySelector('[role="alert"]')).toBeTruthy();
      input(field, "");
      await flush();
    }
    expect(readHostProfiles()).toEqual([]);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(root.querySelector('[role="tab"]')).toBeNull();
  });

  it("keeps environment, local notes, per-host monitoring, terminal and file options on edit", async () => {
    mount().newHost();
    await flush();
    const form = dialog("SSH 主机配置");
    input(form.querySelector("#remote-host-address")!, "dev.example.test");
    button("预发 STG").click();
    const note = form.querySelector("textarea")!;
    note.value = "联调环境";
    note.dispatchEvent(new Event("input", { bubbles: true }));
    choose(form.querySelector("#remote-monitor")!, "auto");
    choose(form.querySelector("#remote-term")!, "screen-256color");
    input(form.querySelector("#remote-directory")!, "/data/projects");
    button("连接保活").click();
    await flush();
    button("仅保存").click();
    await flush();
    expect(readHostProfiles()[0]).toMatchObject({
      environment: "stg", note: "联调环境", monitorOnConnect: true, keepaliveIntervalMs: 0,
      terminalType: "screen-256color", sftpPath: "/data/projects",
    });
    expect(mocks.invoke).not.toHaveBeenCalled();
    input(root.querySelector('input[aria-label="搜索主机"]')!, "联调");
    await flush();
    button("编辑主机 dev.example.test").click();
    await flush();
    const reopened = dialog("SSH 主机配置");
    expect(button("预发 STG").getAttribute("aria-pressed")).toBe("true");
    expect(button("连接保活").getAttribute("aria-checked")).toBe("false");
    expect(reopened.querySelector<HTMLSelectElement>("#remote-monitor")!.value).toBe("auto");
    expect(reopened.querySelector<HTMLInputElement>("#remote-directory")!.value).toBe("/data/projects");
    const once = [...reopened.querySelectorAll("label")].find(el => el.textContent?.includes("本次连接后"))!.querySelector("input")!;
    expect(once.checked).toBe(true);
    once.click();
    submit(reopened);
    await flush();
    expect(readHostProfiles()[0]?.monitorOnConnect).toBe(true);
    expect(mocks.invoke.mock.calls.some(([name]) => name === "milierx_monitor_sample")).toBe(false);
  });

  it("creates numbered independent SSH tabs and preserves their names on reconnect", async () => {
    saveHostProfiles([{ ...host, newSession: true }]);
    mount();
    for (let i = 0; i < 2; i++) {
      button("连接主机 开发主机").click();
      await flush();
      submit(dialog("SSH 主机配置"));
      await flush();
      if (i === 0) { button("主机列表").click(); await flush(); }
    }
    const titles = () => [...root.querySelectorAll('[role="tab"]')].map(node => node.textContent?.trim());
    expect(titles()).toEqual(["开发主机", "开发主机 #2"]);
    root.querySelectorAll<HTMLButtonElement>("[data-session-id] button")[1]!.click();
    await flush();
    button("重新连接").click();
    await flush();
    submit(dialog("SSH 主机配置"));
    await flush();
    expect(titles()).toEqual(["开发主机", "开发主机 #2"]);
    expect(root.querySelectorAll("[data-session-id]")).toHaveLength(2);
  });

  it.each([["rdp", 3389], ["vnc", 5900]] as const)("tests only the %s port without transmitting credentials or connecting", async (protocol, port) => {
    mocks.invoke.mockResolvedValue("reachable");
    const form = await newDesktopProfile(protocol);
    input(form.querySelector('input[autocomplete="username"]')!, "operator");
    input(form.querySelector('input[type="password"]')!, "fixture-password");
    button("测试连接").click();
    await flush();
    expect(form.querySelector('[role="status"]')?.textContent).toContain("端口可达");
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_terminal_test", { config: { kind: protocol, host: "desktop.example.test", port } });
    expect(readHostProfiles()).toHaveLength(0);
    expect(root.querySelector('[role="tab"]')).toBeNull();
  });

  it("requires an RDP username with a password and allows system login with both blank", async () => {
    const form = await newDesktopProfile("rdp");
    input(form.querySelector('input[type="password"]')!, "fixture-password");
    submit(form);
    await flush();
    expect(form.querySelector('[role="alert"]')?.textContent).toContain("请同时填写用户名");
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(readHostProfiles()).toHaveLength(0);
    input(form.querySelector('input[type="password"]')!, "");
    await flush();
    submit(form);
    await flush();
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_remote_desktop_open", {
      protocol: "rdp", host: "desktop.example.test", port: 3389, username: "", password: undefined, savedProfileId: undefined,
    });
    button("编辑主机 desktop.example.test").click();
    await flush();
    expect(dialog("RDP 主机配置")).toBeTruthy();
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it("waits for opted-in RDP credential storage before launching the Windows viewer", async () => {
    const form = await newDesktopProfile("rdp");
    input(form.querySelector('input[autocomplete="username"]')!, "OFFICE\\operator");
    input(form.querySelector('input[type="password"]')!, "rdp-fixture-password");
    form.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    await flush();
    let stored!: () => void;
    mocks.invoke.mockReturnValueOnce(new Promise<void>(resolve => { stored = resolve; }));
    submit(form);
    await flush();
    const endpoint = { host: "desktop.example.test", port: 3389, username: "OFFICE\\operator" };
    expect(readHostProfiles()).toMatchObject([{ protocol: "rdp", ...endpoint }]);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_host_credentials_save", {
      scope: { profileId: readHostProfiles()[0]!.id, ...endpoint, authMethod: "rdp", keyPath: "" },
      credentials: { password: "rdp-fixture-password", passphrase: "" },
    });
    stored();
    await flush();
    expect(mocks.invoke).toHaveBeenLastCalledWith("milierx_remote_desktop_open", {
      protocol: "rdp", ...endpoint, password: "rdp-fixture-password", savedProfileId: undefined,
    });
    expect(root.querySelector('[role="status"]')?.textContent).toContain("Windows 远程桌面");
    expect(button("最近使用").textContent).toContain("1");
    expect(localStorage.getItem("milierx.host-workspace.v2")).not.toContain("rdp-fixture-password");
    expect(root.querySelector('[role="tab"]')).toBeNull();
  });

  it("opens saved RDP hosts by reference and shows launch errors without counting a visit", async () => {
    saveHostProfiles([{ ...host, protocol: "rdp", port: 3390 }]);
    mocks.invoke.mockRejectedValueOnce("远程桌面启动失败");
    mount();
    button("连接主机 开发主机").click();
    await flush();
    expect(root.querySelector("form")).toBeNull();
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_remote_desktop_open", {
      protocol: "rdp", host: host.host, port: 3390, username: host.username, password: undefined, savedProfileId: host.id,
    });
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("远程桌面启动失败");
    expect(button("最近使用").textContent).toContain("0");
    button("连接主机 开发主机").click();
    await flush();
    expect(button("最近使用").textContent).toContain("1");
  });

  it.each([["rdp", 3389, host.username], ["vnc", 5901, ""]] as const)("manages saved %s credentials from the editor without starting a connection", async (protocol, port, username) => {
    saveHostProfiles([{ ...host, protocol, port, username }]);
    mocks.invoke.mockResolvedValueOnce({ password: true, passphrase: false });
    mount();
    button("编辑主机 开发主机").click();
    await flush();
    const form = dialog(protocol.toUpperCase() + " 主机配置");
    const scope = { profileId: host.id, host: host.host, port, username, authMethod: protocol, keyPath: "" };
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_host_credentials_status", { scope });
    expect(form.querySelector<HTMLInputElement>('input[autocomplete="username"]')?.value).toBe(username);
    expect(form.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
    button("移除已保存的凭据").click();
    await flush();
    expect(mocks.invoke).toHaveBeenLastCalledWith("milierx_host_credentials_forget", { scope });
    expect(form.textContent).not.toContain("查看密码");
    input(form.querySelector('input[type="password"]')!, "replacement-password");
    form.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    button("仅保存").click();
    await flush();
    expect(mocks.invoke).toHaveBeenLastCalledWith("milierx_host_credentials_save", {
      scope, credentials: { password: "replacement-password", passphrase: "" },
    });
    expect(mocks.invoke).toHaveBeenCalledTimes(3);
    expect(localStorage.getItem("milierx.host-workspace.v2")).not.toContain("replacement-password");
    expect(root.querySelector('[role="tab"]')).toBeNull();
  });

  it("stores a password-only VNC login only after the embedded viewer authenticates", async () => {
    const form = await newDesktopProfile("vnc");
    input(form.querySelector('input[type="password"]')!, "vnc-fixture-password");
    form.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    submit(form);
    await vi.waitFor(() => expect(mocks.vnc).toHaveBeenCalledOnce());
    const profile = readHostProfiles()[0]!;
    expect(profile).toMatchObject({ protocol: "vnc", host: "desktop.example.test", port: 5900, username: "" });
    expect(mocks.vnc).toHaveBeenCalledWith({
      sessionId: expect.any(String), profile, active: true, password: "vnc-fixture-password", useSavedCredentials: false,
    });
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(button("最近使用").textContent).toContain("0");
    button("VNC 登录成功").click();
    await flush();
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_host_credentials_save", {
      scope: { profileId: profile.id, host: profile.host, port: profile.port, username: "", authMethod: "vnc", keyPath: "" },
      credentials: { password: "vnc-fixture-password", passphrase: "" },
    });
    expect(button("最近使用").textContent).toContain("1");
    expect(localStorage.getItem("milierx.host-workspace.v2")).not.toContain("vnc-fixture-password");
    expect(mocks.contexts.mock.calls.every(([context]) => context === null)).toBe(true);
    expect(root.querySelector("[data-session-id], [data-sftp-pane]")).toBeNull();
  });

  it("discards rejected VNC passwords on reconnect and opens saved hosts directly in the embedded viewer", async () => {
    const form = await newDesktopProfile("vnc");
    input(form.querySelector('input[type="password"]')!, "rejected-password");
    form.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    submit(form);
    await vi.waitFor(() => expect(mocks.vnc).toHaveBeenCalledOnce());
    button("VNC 已断开").click();
    await flush();
    expect(button("最近使用").textContent).toContain("0");
    expect(mocks.invoke).not.toHaveBeenCalled();
    button("VNC 重新连接").click();
    await flush();
    expect(dialog("VNC 主机配置").querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
    button("取消").click();
    await flush();
    button("主机列表").click();
    await flush();
    button("连接主机 desktop.example.test").click();
    await vi.waitFor(() => expect(mocks.vnc).toHaveBeenCalledTimes(2));
    expect(root.querySelector('form[aria-label="VNC 主机配置"]')).toBeNull();
    expect(mocks.vnc).toHaveBeenLastCalledWith(expect.objectContaining({
      profile: readHostProfiles()[0], active: true, useSavedCredentials: true, password: "",
    }));
    expect(mocks.invoke).not.toHaveBeenCalledWith("milierx_remote_desktop_open", expect.anything());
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

  it("combines protocol, group and endpoint search filters and opens a matching new-host form", async () => {
    saveHostProfiles([host, { ...host, id: "ops-rdp", name: "运维桌面", group: "运维", protocol: "rdp", port: 3389 }]);
    mount();
    button("筛选分组 运维").click();
    button("RDP").click();
    await flush();
    expect(root.querySelector('[data-host-id="ops-rdp"]')).toBeTruthy();
    expect(root.querySelector('[data-host-id="demo-host"]')).toBeNull();
    input(root.querySelector('input[aria-label="搜索主机"]')!, "开发主机");
    await flush();
    expect(root.querySelector('[data-host-id="ops-rdp"]')).toBeNull();
    input(root.querySelector('input[aria-label="搜索主机"]')!, "example.test:3389");
    await flush();
    expect(root.querySelector('[data-host-id="ops-rdp"]')).toBeTruthy();
    button("添加主机").click();
    await flush();
    const editor = dialog("RDP 主机配置");
    expect(editor.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe("3389");
    expect(editor.querySelector<HTMLSelectElement>("#remote-host-group")?.value).toBe("运维");
  });

  it("filters favorites by protocol and search without moving hosts or syncing local usage", async () => {
    saveHostProfiles([host, { ...host, id: "other", name: "其他", group: "办公", protocol: "rdp", port: 3389 }]);
    mount();
    button("收藏主机 开发主机").click();
    button("收藏").click();
    await flush();
    expect(button("收藏主机 开发主机").getAttribute("aria-pressed")).toBe("true");
    expect(root.querySelectorAll("[data-host-id]")).toHaveLength(1);
    expect(readHostProfiles()[0]).toEqual(host);
    button("RDP").click();
    await flush();
    expect(root.querySelectorAll("[data-host-id]")).toHaveLength(0);
    button("全部协议").click();
    input(root.querySelector('input[aria-label="搜索主机"]')!, "none");
    await flush();
    expect(root.querySelectorAll("[data-host-id]")).toHaveLength(0);
    button("清除搜索").click();
    await flush();
    mocks.invoke.mockResolvedValueOnce({ status: "reachable", ms: 3 });
    button("测试延迟").click();
    await flush();
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(button("最近使用").textContent).toContain("0");
    app?.unmount();
    mount();
    button("收藏").click();
    await flush();
    expect(button("收藏主机 开发主机").getAttribute("aria-pressed")).toBe("true");
    button("筛选分组 办公").click();
    await flush();
    expect(root.querySelector('[data-host-id="other"]')).toBeTruthy();
    expect(button("收藏").getAttribute("aria-pressed")).toBe("false");
  });

  it("prunes hidden selections, tests only selected endpoints and never restores a hidden selection", async () => {
    saveHostProfiles([host, { ...host, id: "other", name: "办公桌面", host: "office.test", protocol: "rdp", port: 3389 }]);
    mount();
    const checkbox = (name: string) => root.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
    const all = checkbox("全选当前主机");
    all.click();
    await flush();
    expect(root.textContent).toContain("已选 2 台");
    button("SSH").click();
    await flush();
    expect(root.textContent).toContain("已选 1 台");
    button("全部协议").click();
    await flush();
    expect(all.indeterminate).toBe(true);
    expect(checkbox("选择主机 办公桌面").checked).toBe(false);
    mocks.invoke.mockResolvedValueOnce({ status: "reachable", ms: 9 });
    button("测试所选延迟").click();
    await flush();
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_host_probe", { host: host.host, port: host.port, mode: "tcp" });
    button("取消选择").click();
    await flush();
    expect(all.indeterminate || all.checked).toBe(false);
    expect(root.textContent).not.toContain("已选");
  });

  it("sorts notes naturally with blanks last, then restores the original order", async () => {
    saveHostProfiles([host, { ...host, id: "ten", note: "node10" }, { ...host, id: "two", note: "node2" }]);
    mount();
    for (const order of [["two", "ten", host.id], ["ten", "two", host.id], [host.id, "ten", "two"]]) {
      button("按备注排序").click();
      await flush();
      expect([...root.querySelectorAll<HTMLElement>("[data-host-id]")].map(el => el.dataset.hostId)).toEqual(order);
    }
  });

  it("keeps the monitor opt-in local, remembers hidden columns and makes no connection by itself", async () => {
    saveHostWorkspace({ profiles: [host], groups: [{ name: host.group, collapsed: false }] });
    const original = localStorage.getItem("milierx.host-workspace.v2");
    expect(original).toContain(host.id);
    localStorage.setItem("milierx.host-table.v1", '{"monitoring":"true","note":false}');
    mount();
    expect(button("显示主机信息").getAttribute("aria-checked")).toBe("false");
    expect(root.querySelector(".note-column")).toBeNull();
    button("显示主机信息").click();
    await flush();
    app?.unmount();
    mount();
    expect(button("显示主机信息").getAttribute("aria-checked")).toBe("true");
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(root.querySelector("[data-info-state=empty]")).toBeTruthy();
    expect(localStorage.getItem("milierx.host-workspace.v2")).toEqual(original);
  });

  it("counts connection success once, keeps favorites on clear, and supports cancel", async () => {
    saveHostProfiles([host]);
    vi.stubGlobal("confirm", vi.fn().mockReturnValueOnce(false).mockReturnValue(true));
    try {
      mount();
      button("收藏主机 开发主机").click();
      button("连接主机 开发主机").click();
      await flush();
      submit(dialog("SSH 主机配置"));
      await flush();
      button("主机列表").click();
      await flush();
      button("最近使用").click();
      await flush();
      expect(button("最近使用").textContent).toContain("1");
      button("打开会话 开发主机").click();
      await flush();
      expect(button("常用主机").textContent).toContain("0");
      button("end session").click();
      await flush();
      button("重新连接").click();
      await flush();
      submit(dialog("SSH 主机配置"));
      await flush();
      button("主机列表").click();
      button("常用主机").click();
      await flush();
      expect(root.querySelector("[data-host-id]")?.textContent).toContain("近 10 天 2 次");
      button("清空使用记录").click();
      await flush();
      expect(root.querySelector("[data-host-id]")).toBeTruthy();
      button("清空使用记录").click();
      await flush();
      expect(root.querySelector("[data-host-id]")).toBeNull();
      expect(button("最近使用").textContent).toContain("0");
      expect(button("收藏").textContent).toContain("1");
      expect(root.querySelectorAll('[role="tab"]')).toHaveLength(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it("shows monitoring errors only on the linked host and caches hardware after retry", async () => {
    const samples = vi.fn()
      .mockRejectedValueOnce(new Error("monitor unavailable"))
      .mockResolvedValue({
        system: "Ubuntu 24.04 LTS", timezone: "UTC", uptimeSeconds: 15, cpu: { cpu0: { total: 9, idle: 5 } },
        memory: { total: 4 * 1024 ** 3, used: 1024 ** 3, reclaimable: 0, free: 0 }, network: {}, disks: {}, filesystems: [],
      });
    mocks.invoke.mockImplementation(async command => command === "milierx_monitor_sample" ? samples() : undefined);
    saveHostProfiles([host, { ...host, id: "other", host: "offline.test", name: "未连接主机" }]);
    mount();
    button("连接主机 开发主机").click();
    await flush();
    submit(dialog("SSH 主机配置"));
    await flush();
    button("主机列表").click();
    await flush();
    expect(samples).not.toHaveBeenCalled();
    button("显示主机信息").click();
    await flush();
    expect(root.querySelector('[data-host-id="other"] [data-info-state=empty]')).toBeTruthy();
    expect(root.querySelector('[data-host-id="demo-host"] [data-info-state=error]')).toBeTruthy();
    button("重试监控 开发主机").click();
    await flush();
    expect(samples).toHaveBeenCalledTimes(2);
    expect(root.querySelector('[data-info-state=live]')?.textContent).toContain("25%");
    button("显示主机信息").click();
    await flush();
    expect(root.querySelector('[data-info-state=cached]')?.textContent).toContain("4 GB 内存");
    expect(root.querySelector('[data-info-state=cached]')?.textContent).not.toContain("%");
    expect(samples).toHaveBeenCalledTimes(2);
  });

  it("copies the address only and reports a clipboard failure without claiming success", async () => {
    saveHostProfiles([host]);
    mount();
    mocks.copy.mockRejectedValueOnce(new Error("clipboard denied"));
    button("复制地址 开发主机").click();
    await flush();
    expect(mocks.copy).toHaveBeenCalledExactlyOnceWith(host.host);
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("无法写入"));
    button("复制地址 开发主机").click();
    await flush();
    expect(mocks.toast).toHaveBeenLastCalledWith("已复制主机地址");
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("sorts naturally with a reset and keeps missing latencies last in both directions", async () => {
    const list = [10, 1, 2].map(n => ({ ...host, id: String(n), name: "开发" + n, host: "10.0.0." + n }));
    const order = () => [...root.querySelectorAll("[data-host-id]")].map(row => row.getAttribute("data-host-id"));
    saveHostProfiles(list);
    mount();
    button("按名称排序").click();
    await flush();
    expect(order()).toEqual(["1", "2", "10"]);
    button("按名称排序").click();
    await flush();
    expect(order()).toEqual(["10", "2", "1"]);
    button("按名称排序").click();
    await flush();
    expect(order()).toEqual(["10", "1", "2"]);
    button("按地址排序").click();
    await flush();
    expect(order()).toEqual(["1", "2", "10"]);
    mocks.invoke.mockResolvedValueOnce({ status: "reachable", ms: 12 }).mockResolvedValueOnce({ status: "timeout" }).mockResolvedValueOnce({ status: "reachable", ms: 0 });
    button("按延迟排序").click();
    button("测试延迟").click();
    await flush();
    expect(order()).toEqual(["2", "10", "1"]);
    expect(root.textContent).toContain("已处理 3 / 3 台");
    button("按延迟排序").click();
    await flush();
    expect(order()).toEqual(["10", "2", "1"]);
    expect(readHostProfiles().map(h => h.id)).toEqual(["10", "1", "2"]);
  });

  it("routes search to the visible terminal and returns to host filtering only on the list", async () => {
    const api = mount();
    api.newTerminal("cmd");
    api.newTerminal("powershell");
    await flush();
    const sessions = root.querySelectorAll("[data-session-id]");
    api.focusSearch();
    expect(mocks.find).toHaveBeenLastCalledWith(sessions[1]?.getAttribute("data-session-id"));
    button("CMD").click();
    await flush();
    button("查找终端内容").click();
    expect(mocks.find).toHaveBeenLastCalledWith(sessions[0]?.getAttribute("data-session-id"));
    button("主机列表").click();
    await flush();
    api.focusSearch();
    await flush();
    expect(document.activeElement).toBe(root.querySelector('input[aria-label="搜索主机"]'));
    expect(mocks.find).toHaveBeenCalledTimes(2);
  });

  it("tests only visible saved TCP ports and lets a row retry its latency", async () => {
    saveHostProfiles([host, { ...host, id: "rdp", name: "远程桌面", host: "rdp.example.test", protocol: "rdp", port: 3389 }]);
    mocks.invoke.mockResolvedValueOnce({ status: "reachable", ms: 7 }).mockResolvedValueOnce({ status: "timeout" });
    mount();
    button("RDP").click();
    await flush();
    button("测试延迟").click();
    await flush();
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_host_probe", { host: "rdp.example.test", port: 3389, mode: "tcp" });
    expect(button("测试 远程桌面 延迟，7 ms")).toBeTruthy();
    button("测试 远程桌面 延迟，7 ms").click();
    await flush();
    expect(button("测试 远程桌面 延迟，超时")).toBeTruthy();
    expect(root.querySelectorAll("[data-session-id]")).toHaveLength(0);
  });

  it("separates TCP and ICMP results and remembers only the selected mode", async () => {
    saveHostProfiles([host]);
    mocks.invoke.mockResolvedValueOnce({ status: "refused" }).mockResolvedValueOnce({ status: "timeout" })
      .mockResolvedValueOnce({ status: "reachable", ms: 0 });
    mount();
    const mode = () => root.querySelector<HTMLSelectElement>('[aria-label="延迟检测协议"]')!;
    expect(mode().value).toBe("tcp");
    button("测试延迟").click();
    await flush();
    expect(button("测试 开发主机 延迟，端口拒绝")).toBeTruthy();
    mode().value = "icmp";
    mode().dispatchEvent(new Event("change"));
    await flush();
    expect(button("测试 开发主机 延迟，未测试")).toBeTruthy();
    expect(root.textContent).not.toContain("已处理");
    button("测试延迟").click();
    await flush();
    expect(mocks.invoke).toHaveBeenLastCalledWith("milierx_host_probe", { host: host.host, port: host.port, mode: "icmp" });
    expect(root.textContent).toContain("ICMP 被拦截");
    button("测试 开发主机 延迟，超时").click();
    await flush();
    expect(button("测试 开发主机 延迟，<1 ms").title).toContain("点击重测");
    expect(root.textContent).not.toContain("ICMP 被拦截");
    app?.unmount();
    mount();
    expect(mode().value).toBe("icmp");
    expect(button("测试 开发主机 延迟，未测试")).toBeTruthy();
    expect(mocks.invoke).toHaveBeenCalledTimes(3);
  });

  it("keeps test errors separate from network results and never retries with another protocol", async () => {
    saveHostProfiles([host]);
    localStorage.setItem("milierx.host-probe-mode.v1", "icmp");
    mocks.invoke.mockRejectedValueOnce("Ping unavailable");
    mount();
    button("测试 开发主机 延迟，未测试").click();
    await flush();
    expect(button("测试 开发主机 延迟，测试失败")).toBeTruthy();
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_host_probe", { host: host.host, port: host.port, mode: "icmp" });
    expect(root.querySelectorAll("[data-session-id]")).toHaveLength(0);
  });

  it("limits batch concurrency and stops the remaining tests on request", async () => {
    saveHostProfiles(Array.from({ length: 8 }, (_, index) => ({ ...host, id: `probe-${index}`, port: 20000 + index })));
    const finish: (() => void)[] = [];
    mocks.invoke.mockImplementation(() => new Promise(resolve => finish.push(() => resolve({ status: "refused" }))));
    mount();
    button("测试延迟").click();
    await flush();
    expect(finish).toHaveLength(6);
    expect(root.querySelector<HTMLSelectElement>('[aria-label="延迟检测协议"]')?.disabled).toBe(true);
    button("停止剩余测试").click();
    finish.forEach(resolve => resolve());
    await flush();
    expect(mocks.invoke).toHaveBeenCalledTimes(6);
    expect(root.querySelector<HTMLSelectElement>('[aria-label="延迟检测协议"]')?.disabled).toBe(false);
    expect(root.textContent).toContain("已处理 6 / 8 台");
    expect(root.querySelectorAll('[data-probe-status="refused"]')).toHaveLength(6);
  });

  it("drops an in-flight result when the host endpoint changes", async () => {
    saveHostProfiles([host]);
    let finish: ((result: unknown) => void) | undefined;
    mocks.invoke.mockImplementation(command => command === "milierx_host_probe" ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(undefined));
    mount();
    button("测试 开发主机 延迟，未测试").click();
    await flush();
    expect(button("测试 开发主机 延迟，测试中…")).toBeTruthy();
    button("编辑主机 开发主机").click();
    await flush();
    input(dialog("SSH 主机配置").querySelector('input[placeholder="IP 或域名"]')!, "replacement.example.test");
    button("仅保存").click();
    await flush();
    finish?.({ status: "reachable", ms: 35 });
    await flush();
    expect(button("测试 开发主机 延迟，未测试")).toBeTruthy();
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
    expect(root.querySelector('[data-host-id="demo-host"]')?.getAttribute("data-profile-group")).toBe("新环境");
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
    expect(root.querySelector('[data-host-id="demo-host"]')?.getAttribute("data-profile-group")).toBe("默认分组");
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

  it("returns to the existing SSH session from the host table without reopening it", async () => {
    saveHostProfiles([host]);
    mount();
    button("连接主机 开发主机").click();
    await flush();
    submit(dialog("SSH 主机配置"));
    await flush();
    const terminal = root.querySelector("[data-session-id]");
    expect(terminal).toBeTruthy();
    button("主机列表").click();
    await flush();
    expect(root.querySelector('[data-host-id="demo-host"]')?.textContent).toContain("已连接");
    expect(mocks.contexts.mock.lastCall).toEqual([null]);
    button("打开会话 开发主机").click();
    await flush();
    expect(root.querySelector("[data-session-id]")).toBe(terminal);
    expect(root.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expect(root.querySelector('form[aria-label="SSH 主机配置"]')).toBeNull();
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

  it("opens both SSH side panels on request and preserves the session when collapsing or maximizing panes", async () => {
    saveHostProfiles([host]);
    mocks.sftp.mockReturnValueOnce(true);
    mocks.invoke.mockImplementation(async command => command === "milierx_monitor_sample" ? {
      system: "Demo Linux", timezone: "UTC", uptimeSeconds: 60, cpu: {},
      memory: { total: 1024, used: 512, reclaimable: 0, free: 512 }, network: {}, disks: {}, filesystems: [],
    } : undefined);
    const monitorOption = () => [...dialog("SSH 主机配置").querySelectorAll("label")]
      .find(label => label.textContent?.includes("本次连接后开启 Linux 系统监控"))!.querySelector<HTMLInputElement>("input")!;
    const visiblePanes = () => [...root.querySelectorAll<HTMLElement>("[data-pane]")]
      .filter(pane => pane.style.display !== "none").map(pane => pane.dataset.pane);
    const api = mount();
    button("连接主机 开发主机").click();
    await flush();
    expect(monitorOption().checked).toBe(false);
    monitorOption().click();
    submit(dialog("SSH 主机配置"));
    await flush();
    const terminal = root.querySelector("[data-session-id]")!;
    const files = root.querySelector("[data-sftp-pane]");
    expect(files).toBeTruthy();
    expect(visiblePanes()).toEqual(["files", "terminal", "monitor"]);
    expect(mocks.invoke).toHaveBeenCalledWith("milierx_monitor_sample", { sessionId: terminal.getAttribute("data-session-id") });
    expect(root.querySelector('[data-pane="monitor"]')?.textContent).toContain("Demo Linux");

    expect(root.querySelector('[data-info-state="cached"]')?.textContent).toContain("Demo Linux");
    expect(button("显示主机信息").getAttribute("aria-checked")).toBe("false");

    button("收起文件工作区").click();
    await flush();
    expect(visiblePanes()).toEqual(["terminal", "monitor"]);
    button("文件").click();
    await flush();
    button("放大终端").click();
    await flush();
    expect(visiblePanes()).toEqual(["terminal"]);
    button("还原终端").click();
    await flush();
    expect(visiblePanes()).toEqual(["files", "terminal", "monitor"]);
    button("放大文件工作区").click();
    await flush();
    expect(visiblePanes()).toEqual(["files"]);
    api.focusSearch();
    await flush();
    expect(mocks.find).toHaveBeenCalledExactlyOnceWith(terminal.getAttribute("data-session-id"));
    expect(visiblePanes()).toEqual(["files", "terminal", "monitor"]);
    expect(root.querySelector("[data-session-id]")).toBe(terminal);
    expect(root.querySelector("[data-sftp-pane]")).toBe(files);
    expect(mocks.sftp).toHaveBeenCalledOnce();
    button("放大系统监控").click();
    await flush();
    expect(visiblePanes()).toEqual(["monitor"]);
    const find = new KeyboardEvent("keydown", { key: "F", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    button("还原系统监控").dispatchEvent(find);
    await flush();
    expect(find.defaultPrevented).toBe(true);
    expect(mocks.find).toHaveBeenCalledTimes(2);
    expect(visiblePanes()).toEqual(["files", "terminal", "monitor"]);
    button("关闭系统监控").click();
    await flush();
    expect(visiblePanes()).toEqual(["files", "terminal"]);
    api.newHost();
    await flush();
    expect(monitorOption().checked).toBe(false);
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

    button("主机列表").click();
    await flush();
    button("编辑主机 开发主机").click();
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
    await flush();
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
