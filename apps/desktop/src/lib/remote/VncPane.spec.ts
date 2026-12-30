// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";
import VncPane from "@/components/remote/VncPane.vue";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(), approve: vi.fn(), disconnect: vi.fn(), close: vi.fn(), credentials: vi.fn(),
  ready: vi.fn(), ended: vi.fn(), events: new EventTarget(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("./vncTransport", () => ({
  VncTransport: class {
    connect() {}
    close = mocks.close;
  },
}));
vi.mock("@novnc/novnc", () => ({
  default: class extends EventTarget {
    constructor() { super(); mocks.events = this; }
    approveServer = mocks.approve;
    sendCredentials = mocks.credentials;
    disconnect = mocks.disconnect;
    focus() {}
  },
}));

let app: App | undefined;
let root: HTMLElement;
const profile = { protocol: "vnc", id: "profile", host: "desk.example.test", username: "demo", port: 5902 };
function mount(password?: string) {
  app = createApp(VncPane, {
    profile, sessionId: "example", useSavedCredentials: true, password, active: true,
    onReady: mocks.ready, onEnded: mocks.ended,
  });
  app.mount(root);
}
function notify(name: string, detail = {}) {
  mocks.events.dispatchEvent(new CustomEvent(name, { detail }));
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.invoke.mockReset();
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  root.remove();
  vi.useRealTimers();
});

describe("embedded VNC credentials and lifecycle", () => {
  it("loads a password only on demand and drops it after the handshake", async () => {
    mocks.invoke.mockResolvedValue("test-value");
    mount();
    expect(mocks.invoke).not.toHaveBeenCalled();
    notify("credentialsrequired", { types: ["username", "password"] });
    await vi.waitFor(() => expect(mocks.credentials).toHaveBeenCalledOnce());
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_host_credentials_reveal_password", { scope: {
      profileId: "profile", host: profile.host, port: 5902, username: "demo", authMethod: "vnc", keyPath: "",
    } });
    const sent = mocks.credentials.mock.calls[0][0];
    expect(sent).toMatchObject({ username: "demo", password: "test-value" });
    notify("connect");
    expect(sent.password).toBeUndefined();
    expect(mocks.ready).toHaveBeenCalledOnce();
  });

  it("prefers an explicitly entered password over saved credentials", () => {
    mount("current");
    notify("credentialsrequired", { types: ["password"] });
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.credentials.mock.calls[0][0].password).toBe("current");
    notify("disconnect", { clean: false });
    expect(mocks.credentials.mock.calls[0][0].password).toBeUndefined();
    expect(mocks.ended).toHaveBeenCalledOnce();
  });

  it("falls back to a masked prompt when this device has no password", async () => {
    mocks.invoke.mockRejectedValue(new Error("missing"));
    mount();
    notify("credentialsrequired", { types: ["password"] });
    await vi.waitFor(() => expect(root.querySelector("input[type=password]")).not.toBeNull());
    expect(mocks.credentials).not.toHaveBeenCalled();
    expect(root.textContent).not.toContain("missing");
  });

  it("ignores a late password after unmount", async () => {
    let resolve!: (value: string) => void;
    mocks.invoke.mockReturnValue(new Promise<string>(done => { resolve = done; }));
    mount();
    notify("credentialsrequired", { types: ["password"] });
    app!.unmount();
    app = undefined;
    resolve("late");
    await nextTick();
    expect(mocks.credentials).not.toHaveBeenCalled();
    expect(mocks.close).toHaveBeenCalledOnce();
    expect(mocks.ended).not.toHaveBeenCalled();
  });

  it("requires explicit approval of a displayed server fingerprint", async () => {
    mount();
    notify("serververification", { type: "RSA", publickey: new Uint8Array([1, 2, 3]) });
    await vi.waitFor(() => expect(root.querySelector("code")?.textContent).toMatch(/^([0-9a-f]{2}:){31}[0-9a-f]{2}$/));
    expect(mocks.approve).not.toHaveBeenCalled();
    const approve = [...root.querySelectorAll("button")].find(button => button.textContent?.includes("指纹一致"));
    approve!.click();
    expect(mocks.approve).toHaveBeenCalledOnce();
  });

  it("closes on unknown verification types and never accepts automatically", () => {
    mount();
    notify("serververification", { type: "unknown" });
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(mocks.ended).toHaveBeenCalledOnce();
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it("ends stalled handshakes once even when the close notification arrives late", async () => {
    vi.useFakeTimers();
    mount();
    vi.advanceTimersByTime(20001);
    notify("disconnect", { clean: true });
    await nextTick();
    expect(root.textContent).toContain("握手超时");
    expect(mocks.ended).toHaveBeenCalledOnce();
    expect(mocks.disconnect).toHaveBeenCalledOnce();
    expect(mocks.close).toHaveBeenCalledOnce();
  });
});
