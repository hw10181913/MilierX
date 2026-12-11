// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteSessionContext } from "@/lib/remote/context";

const mocks = vi.hoisted(() => ({ status: vi.fn(), remote: vi.fn(), clipboard: vi.fn(), desktop: true, close: vi.fn(), settings: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ mcpHttpServerStatus: mocks.status }));
vi.mock("@/lib/remote/workspace", () => ({ remoteInvoke: mocks.remote }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ writeText: mocks.clipboard }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => mocks.desktop }));
vi.mock("@/components/ui/button", () => ({
  Button: defineComponent({
    setup:
      (_props, { attrs, slots }) =>
      () =>
        h("button", attrs, slots.default?.()),
  }),
}));
import RemoteMcpPanel from "./RemoteMcpPanel.vue";

function context(sessionId = "session-a", status: RemoteSessionContext["status"] = "connected"): RemoteSessionContext {
  return { sessionId, name: `终端 ${sessionId}`, kind: "local", shell: "powershell", status, sftpAvailable: false };
}
function server(overrides: Record<string, unknown> = {}) {
  return { running: true, endpoint: "http://127.0.0.1:19000/mcp", accessToken: "test-client-token", ...overrides };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
let app: App | undefined;
let root: HTMLDivElement;
let props: { context: RemoteSessionContext | null; active: boolean };
async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await nextTick();
  }
}
function mount(initial: RemoteSessionContext | null = context()) {
  props = reactive({ context: initial, active: true });
  app = createApp({ render: () => h(RemoteMcpPanel, { ...props, onClose: mocks.close, onSettings: mocks.settings }) });
  app.mount(root);
}
function button(name: string) {
  const found = [...root.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.textContent?.trim() === name || element.title === name);
  if (!found) throw new Error(`Missing button ${name}`);
  return found;
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.desktop = true;
  mocks.status.mockResolvedValue(server());
  mocks.remote.mockResolvedValue({ enabled: false });
  mocks.clipboard.mockResolvedValue(undefined);
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(async () => {
  app?.unmount();
  app = undefined;
  await flush();
  root.remove();
});

describe("remote MCP session panel", () => {
  it("grants and revokes only the selected session", async () => {
    mount();
    await flush();
    expect(mocks.remote).toHaveBeenCalledWith("terminal_mcp_status", { sessionId: "session-a" });
    button("允许 MCP 访问此会话").click();
    await flush();
    expect(mocks.remote).toHaveBeenCalledWith("terminal_mcp_grant", { sessionId: "session-a", enabled: true });
    expect(root.textContent).toContain("此会话已授权");
    button("撤销此会话的 MCP 访问").click();
    await flush();
    expect(mocks.remote).toHaveBeenCalledWith("terminal_mcp_grant", { sessionId: "session-a", enabled: false });
    expect(root.textContent).toContain("此会话尚未授权");
  });

  it("ignores stale status responses after switching sessions", async () => {
    const oldServer = deferred<ReturnType<typeof server>>();
    const oldGrant = deferred<{ enabled: boolean }>();
    mocks.status.mockReturnValueOnce(oldServer.promise).mockResolvedValue(server({ running: false, endpoint: null, accessToken: null }));
    mocks.remote.mockImplementation((_command: string, args: { sessionId: string }) => (args.sessionId === "session-a" ? oldGrant.promise : Promise.resolve({ enabled: false })));
    mount();
    await flush();
    props.context = context("session-b");
    await flush();
    oldServer.resolve(server({ endpoint: "http://old-session/mcp" }));
    oldGrant.resolve({ enabled: true });
    await flush();
    expect(root.textContent).toContain("终端 session-b");
    expect(root.textContent).not.toContain("http://old-session/mcp");
    expect(button("允许 MCP 访问此会话").disabled).toBe(false);
    expect(button("复制 HTTP 客户端配置").disabled).toBe(true);
    button("允许 MCP 访问此会话").click();
    await flush();
    expect(mocks.remote).toHaveBeenLastCalledWith("terminal_mcp_grant", { sessionId: "session-b", enabled: true });
  });

  it("does not grant a newly selected session when the old grant request completes", async () => {
    const grant = deferred<void>();
    mocks.remote.mockImplementation((command: string) => (command === "terminal_mcp_grant" ? grant.promise : Promise.resolve({ enabled: false })));
    mount();
    await flush();
    button("允许 MCP 访问此会话").click();
    await flush();
    props.context = context("session-b");
    await flush();
    grant.resolve();
    await flush();
    expect(root.textContent).toContain("终端 session-b");
    expect(root.textContent).toContain("此会话尚未授权");
    expect(button("允许 MCP 访问此会话").disabled).toBe(false);
  });

  it("keeps the new session grant pending when an older session request settles", async () => {
    const oldGrant = deferred<void>();
    const newGrant = deferred<void>();
    mocks.remote.mockImplementation((command: string, args: { sessionId: string }) => (command === "terminal_mcp_grant" ? (args.sessionId === "session-a" ? oldGrant.promise : newGrant.promise) : Promise.resolve({ enabled: false })));
    mount();
    await flush();
    button("允许 MCP 访问此会话").click();
    await flush();
    props.context = context("session-b");
    await flush();
    expect(button("允许 MCP 访问此会话").disabled).toBe(false);
    button("允许 MCP 访问此会话").click();
    await flush();
    expect(button("正在更新…").disabled).toBe(true);
    oldGrant.resolve();
    await flush();
    expect(button("正在更新…").disabled).toBe(true);
    expect(root.textContent).toContain("此会话尚未授权");
    newGrant.resolve();
    await flush();
    expect(button("撤销此会话的 MCP 访问").disabled).toBe(false);
  });

  it.each(["connecting", "ended"] as const)("disables grants for a %s session", async (status) => {
    mount(context("session-a", status));
    await flush();
    expect(button("允许 MCP 访问此会话").disabled).toBe(true);
    button("允许 MCP 访问此会话").click();
    await flush();
    expect(mocks.remote).not.toHaveBeenCalled();
  });

  it("disables session grants when no terminal is selected", async () => {
    mount(null);
    await flush();
    expect(root.textContent).toContain("请先打开一个终端");
    expect(button("允许 MCP 访问此会话").disabled).toBe(true);
    expect(mocks.remote).not.toHaveBeenCalled();
  });

  it.each([{ running: false }, { accessToken: null }])("does not copy an unavailable MCP client configuration: %j", async (overrides) => {
    mocks.status.mockResolvedValue(server(overrides));
    mount();
    await flush();
    const copy = button("复制 HTTP 客户端配置");
    expect(copy.disabled).toBe(true);
    copy.click();
    await flush();
    expect(mocks.clipboard).not.toHaveBeenCalled();
  });

  it("copies the current running HTTP server configuration on explicit request", async () => {
    mount();
    await flush();
    button("复制 HTTP 客户端配置").click();
    await vi.waitFor(() => expect(mocks.clipboard).toHaveBeenCalledOnce());
    await flush();
    expect(JSON.parse(mocks.clipboard.mock.calls[0]![0])).toEqual({ mcpServers: { MilierX: { type: "http", url: "http://127.0.0.1:19000/mcp", headers: { Authorization: "Bearer test-client-token" } } } });
    expect(root.textContent).toContain("配置已复制");
    expect(root.textContent).not.toContain("test-client-token");
  });

  it("surfaces grant failures and permits an explicit retry", async () => {
    mocks.remote.mockImplementation((command: string) => (command === "terminal_mcp_grant" ? Promise.reject(new Error("grant rejected")) : Promise.resolve({ enabled: false })));
    mount();
    await flush();
    button("允许 MCP 访问此会话").click();
    await flush();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("grant rejected");
    expect(button("允许 MCP 访问此会话").disabled).toBe(false);
    mocks.remote.mockResolvedValue(undefined);
    button("允许 MCP 访问此会话").click();
    await flush();
    expect(root.textContent).toContain("此会话已授权");
  });

  it("reports clipboard failure without claiming the configuration was copied", async () => {
    mocks.clipboard.mockRejectedValue(new Error("clipboard unavailable"));
    mount();
    await flush();
    button("复制 HTTP 客户端配置").click();
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain("clipboard unavailable"));
    expect(root.textContent).not.toContain("配置已复制");
  });

  it("reports initial status errors and keeps configuration copying unavailable", async () => {
    mocks.status.mockRejectedValue(new Error("MCP status unavailable"));
    mount();
    await flush();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("MCP status unavailable");
    expect(button("复制 HTTP 客户端配置").disabled).toBe(true);
    expect(mocks.clipboard).not.toHaveBeenCalled();
  });

  it("does not offer stale server configuration after refresh fails", async () => {
    mount();
    await flush();
    expect(button("复制 HTTP 客户端配置").disabled).toBe(false);
    mocks.status.mockRejectedValue(new Error("server connection lost"));
    button("刷新 MCP 状态").click();
    await flush();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("server connection lost");
    expect(button("复制 HTTP 客户端配置").disabled).toBe(true);
  });

  it("opens settings and closes through the parent events", async () => {
    mount();
    await flush();
    button("打开 MCP 设置").click();
    button("关闭主机 MCP").click();
    expect(mocks.settings).toHaveBeenCalledOnce();
    expect(mocks.close).toHaveBeenCalledOnce();
  });
});
