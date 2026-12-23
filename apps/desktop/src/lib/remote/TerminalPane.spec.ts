// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import type { TerminalEvent } from "./workspace";
import { readTerminalAppearance, saveTerminalAppearance, terminalPresets, type TerminalTheme } from "./terminalThemes";

interface FakeTerminal {
  options: { theme: TerminalTheme };
  cols: number; rows: number; write: ReturnType<typeof vi.fn>; writeln: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>;
  data?: (data: string) => void; binary?: (data: string) => void;
}
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(), unlisten: vi.fn(), terminals: [] as FakeTerminal[] }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("@xterm/xterm", () => ({ Terminal: class {
  cols = 80; rows = 24;
  write = vi.fn(); writeln = vi.fn(); focus = vi.fn(); dispose = vi.fn();
  data?: (data: string) => void; binary?: (data: string) => void;
  constructor(readonly options: { theme: TerminalTheme }) { mocks.terminals.push(this); }
  loadAddon() {} open() {}
  onData(callback: (data: string) => void) { this.data = callback; }
  onBinary(callback: (data: string) => void) { this.binary = callback; }
} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
import TerminalPane from "@/components/remote/TerminalPane.vue";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
let app: App | undefined;
let root: HTMLDivElement;
let listener: (event: { payload: TerminalEvent }) => void;
let opened: ReturnType<typeof deferred<{ sftpAvailable: boolean }>>;
const ready = vi.fn(); const ended = vi.fn(); const error = vi.fn();
async function flush() { await Promise.resolve(); await Promise.resolve(); await nextTick(); await Promise.resolve(); }
function mount(active = true) {
  app = createApp({ render: () => h(TerminalPane, { sessionId: "session-one", active, kind: "local", onReady: ready, onEnded: ended, onError: error }) });
  app.mount(root);
}
beforeEach(() => {
  vi.clearAllMocks(); mocks.terminals.length = 0;
  opened = deferred();
  mocks.invoke.mockImplementation((command: string) => command === "milierx_terminal_open" ? opened.promise : Promise.resolve());
  mocks.listen.mockImplementation(async (_name: string, callback: typeof listener) => { listener = callback; return mocks.unlisten; });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1)); vi.stubGlobal("cancelAnimationFrame", vi.fn());
  root = document.createElement("div"); document.body.append(root);
});
afterEach(async () => { app?.unmount(); app = undefined; opened.resolve({ sftpAvailable: false }); await flush(); root.remove(); vi.unstubAllGlobals(); });

describe("terminal session lifecycle", () => {
  it("updates the running theme and restores saved custom colors", async () => {
    localStorage.clear();
    const theme = ref(terminalPresets.nord.theme);
    app = createApp({ render: () => h(TerminalPane, { sessionId: "session-one", active: true, kind: "local", theme: theme.value }) });
    app.mount(root);
    await flush();
    expect(mocks.terminals[0]!.options.theme).toEqual(terminalPresets.nord.theme);
    theme.value = saveTerminalAppearance({ preset: "custom", theme: { ...theme.value, background: "#123456", red: "#e23456" } }).theme;
    await flush();
    expect(mocks.terminals[0]!.options.theme).toEqual(readTerminalAppearance().theme);
    expect(mocks.terminals[0]!.options.theme.background).toBe("#123456");
    expect(mocks.terminals).toHaveLength(1);
    localStorage.clear();
  });

  it("installs the output listener before opening and preserves binary output", async () => {
    mount(); await flush();
    expect(mocks.listen.mock.invocationCallOrder[0]).toBeLessThan(mocks.invoke.mock.invocationCallOrder[0]!);
    listener({ payload: { sessionId: "another-session", type: "data", dataBase64: "AA==" } });
    expect(mocks.terminals[0]!.write).not.toHaveBeenCalled();
    listener({ payload: { sessionId: "session-one", type: "data", dataBase64: "AP8b" } });
    expect(mocks.terminals[0]!.write).toHaveBeenCalledWith(new Uint8Array([0, 255, 27]));
    opened.resolve({ sftpAvailable: false }); await flush();
    expect(ready).toHaveBeenCalledWith(false);
  });

  it("keeps fast-exiting sessions ended when open resolves after the exit event", async () => {
    mount(); await flush();
    listener({ payload: { sessionId: "session-one", type: "exit", exitCode: 0 } });
    opened.resolve({ sftpAvailable: false }); await flush();
    expect(ended).toHaveBeenCalledTimes(1);
    expect(ready).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith("milierx_terminal_close", { sessionId: "session-one" });
  });

  it("does not reopen or emit ready after the tab is closed while connecting", async () => {
    mount(); await flush(); app!.unmount(); app = undefined;
    opened.resolve({ sftpAvailable: false }); await flush();
    expect(ready).not.toHaveBeenCalled();
    expect(mocks.unlisten).toHaveBeenCalledTimes(1);
    expect(mocks.terminals[0]!.dispose).toHaveBeenCalledTimes(1);
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "milierx_terminal_close")).toHaveLength(2);
  });

  it("unsubscribes a listener that resolves after unmount without starting a session", async () => {
    const subscription = deferred<() => void>(); mocks.listen.mockReturnValueOnce(subscription.promise);
    mount(); app!.unmount(); app = undefined;
    subscription.resolve(mocks.unlisten); await flush();
    expect(mocks.unlisten).toHaveBeenCalledOnce();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("drops queued keyboard input after closing the session", async () => {
    mount(); await flush(); opened.resolve({ sftpAvailable: false }); await flush();
    const firstWrite = deferred<void>();
    mocks.invoke.mockImplementation((command: string) => command === "milierx_terminal_write" ? firstWrite.promise : Promise.resolve());
    const terminal = mocks.terminals[0]!;
    terminal.data!("one"); terminal.data!("two"); await flush();
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "milierx_terminal_write")).toHaveLength(1);
    app!.unmount(); app = undefined; firstWrite.resolve(); await flush();
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "milierx_terminal_write")).toHaveLength(1);
  });

  it("does not steal focus for a background tab and reports partial SFTP failure", async () => {
    mount(false); await flush();
    opened.resolve({ sftpAvailable: false, sftpError: "subsystem rejected" } as { sftpAvailable: boolean }); await flush();
    expect(ready).toHaveBeenCalledWith(false);
    expect(mocks.terminals[0]!.focus).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith("SSH 已连接，SFTP 不可用：subsystem rejected");
  });
});
