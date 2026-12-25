// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import { base64ToBytes, type TerminalEvent } from "./workspace";
import { defaultTerminalDisplay, readTerminalAppearance, saveTerminalAppearance, terminalPresets, type TerminalTheme } from "./terminalThemes";

interface FakeTerminal {
  options: { theme: TerminalTheme };
  cols: number; rows: number; write: ReturnType<typeof vi.fn>; writeln: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>; clearSelection: ReturnType<typeof vi.fn>;
  data?: (data: string) => void; binary?: (data: string) => void;
}
const mocks = vi.hoisted(() => ({
  invoke: vi.fn(), listen: vi.fn(), unlisten: vi.fn(), terminals: [] as FakeTerminal[],
  next: vi.fn(), previous: vi.fn(), clear: vi.fn(), dispose: vi.fn(), fit: vi.fn(),
  results: vi.fn<(listener: (event: { resultIndex: number; resultCount: number }) => void) => void>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("@xterm/xterm", () => ({ Terminal: class {
  cols = 80; rows = 24;
  write = vi.fn(); writeln = vi.fn(); focus = vi.fn(); dispose = vi.fn(); clearSelection = vi.fn();
  data?: (data: string) => void; binary?: (data: string) => void;
  constructor(readonly options: { theme: TerminalTheme }) { mocks.terminals.push(this); }
  loadAddon() {} open() {}
  onData(callback: (data: string) => void) { this.data = callback; }
  onBinary(callback: (data: string) => void) { this.binary = callback; }
} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit = mocks.fit; } }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {
  onDidChangeResults = mocks.results;
  findNext = mocks.next;
  findPrevious = mocks.previous;
  clearDecorations = mocks.clear;
  dispose = mocks.dispose;
} }));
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
function mount(initiallyActive = true) {
  const active = ref(initiallyActive);
  const pane = ref<InstanceType<typeof TerminalPane>>();
  app = createApp({ render: () => h(TerminalPane, { ref: pane, sessionId: "session-one", active: active.value, kind: "local", onReady: ready, onEnded: ended, onError: error }) });
  app.mount(root);
  return { active, pane };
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

describe("terminal command delivery", () => {
  function writes() {
    return mocks.invoke.mock.calls.filter(([name]) => name === "milierx_terminal_write")
      .map(([, args]) => ({ sessionId: args.sessionId, text: new TextDecoder().decode(base64ToBytes(args.dataBase64)) }));
  }

  async function connect() {
    const { active, pane } = mount(); await flush();
    opened.resolve({ sftpAvailable: false }); await flush();
    return { active, send: pane.value!.sendCommand };
  }

  it("refuses to write to connecting, inactive or disconnected sessions", async () => {
    const { active, pane } = mount(); await flush();
    const send = pane.value!.sendCommand;
    await expect(send("pwd", true)).rejects.toThrow("会话不可用");
    opened.resolve({ sftpAvailable: false }); await flush();
    active.value = false; await flush();
    await expect(send("pwd", false)).rejects.toThrow("会话不可用");
    active.value = true; await flush();
    listener({ payload: { sessionId: "session-one", type: "exit", exitCode: 0 } });
    await expect(send("pwd", true)).rejects.toThrow("会话不可用");
    expect(writes()).toEqual([]);
  });

  it("preserves UTF-8 input without Enter and sends each execution as one CR-delimited write", async () => {
    const { send } = await connect();
    await send("echo 测试 ", false);
    await send("pwd", true);
    await send("pwd\r\ndate\nwhoami\recho 完成\n\n", true);
    expect(writes()).toEqual([
      { sessionId: "session-one", text: "echo 测试 " },
      { sessionId: "session-one", text: "pwd\r" },
      { sessionId: "session-one", text: "pwd\rdate\rwhoami\recho 完成\r" },
    ]);
  });

  it("rejects multiline insertion, control characters and oversized UTF-8 payloads before writing", async () => {
    const { send } = await connect();
    for (const text of ["pwd\n", "pwd\rdate", "pwd\r\ndate"]) {
      await expect(send(text, false)).rejects.toThrow("多行命令");
    }
    for (const text of [" \n", "a\x1bb", "a\0b", "a\tb", "a\u202eb", "a\u2028b", "a\u2029b"]) {
      await expect(send(text, true)).rejects.toThrow("控制字符");
    }
    await expect(send("中".repeat(22000), false)).rejects.toThrow("64 KiB");
    await expect(send("a".repeat(65536), true)).rejects.toThrow("64 KiB");
    expect(writes()).toEqual([]);
  });

  it("keeps a maximum-size execution, including Enter, in a single terminal write", async () => {
    const { send } = await connect();
    const text = "中".repeat(21845); // 65,535 bytes
    await send(text, true);
    expect(writes()).toEqual([{ sessionId: "session-one", text: text + "\r" }]);
  });

  it.each(["switch", "switch back", "exit", "error", "unmount"])("cancels a command pending behind keyboard input on %s", async reason => {
    const { active, send } = await connect();
    const keyboard = deferred<void>();
    mocks.invoke.mockReturnValueOnce(keyboard.promise);
    mocks.terminals[0]!.data!("prefix"); await flush();
    const command = send("pwd", true); await flush();
    expect(writes()).toEqual([{ sessionId: "session-one", text: "prefix" }]);
    if (reason === "exit" || reason === "error") {
      listener({ payload: { sessionId: "session-one", type: reason } });
    } else if (reason === "unmount") {
      app!.unmount(); app = undefined;
    } else {
      active.value = false; await flush();
      if (reason === "switch back") { active.value = true; await flush(); }
    }
    keyboard.resolve();
    await expect(command).rejects.toThrow("会话不可用");
    expect(writes()).toEqual([{ sessionId: "session-one", text: "prefix" }]);
  });

  it("propagates a failed write without retrying or blocking the next command", async () => {
    const { send } = await connect();
    mocks.invoke.mockRejectedValueOnce(new Error("写入失败"));
    await expect(send("pwd", true)).rejects.toThrow("写入失败");
    await send("date", false);
    expect(writes()).toEqual([
      { sessionId: "session-one", text: "pwd\r" },
      { sessionId: "session-one", text: "date" },
    ]);
  });
});

describe("terminal session lifecycle", () => {
  it("updates display options and fits without reconnecting", async () => {
    const display = ref({ ...defaultTerminalDisplay, fontSize: 16 });
    app = createApp({ render: () => h(TerminalPane, { sessionId: "session-one", active: true, kind: "local", display: display.value }) });
    app.mount(root); await flush();
    opened.resolve({ sftpAvailable: false }); await flush();
    expect(mocks.terminals[0]!.options).toMatchObject(display.value);
    vi.mocked(requestAnimationFrame).mockClear();
    display.value = { fontSize: 18, fontFamily: "monospace", cursorBlink: false, scrollback: 1000 };
    await flush();
    expect(mocks.terminals[0]!.options).toMatchObject(display.value);
    expect(requestAnimationFrame).toHaveBeenCalledOnce();
    expect(mocks.terminals).toHaveLength(1);
    expect(mocks.invoke.mock.calls.map(call => call[0])).toEqual(["milierx_terminal_open"]);
  });

  it("fits the terminal to the search bar before the first search can select text", async () => {
    mount(); await flush();
    mocks.fit.mockClear();
    const pane = root.querySelector(".milierx-terminal")!;
    const fitBeforeFocus = vi.fn(() => {
      const input = root.querySelector("input");
      expect(input).toBeTruthy();
      expect(document.activeElement).not.toBe(input);
    });
    mocks.fit.mockImplementationOnce(fitBeforeFocus);
    pane.dispatchEvent(new KeyboardEvent("keydown", { key: "F", ctrlKey: true, shiftKey: true, bubbles: true }));
    await flush();
    expect(fitBeforeFocus).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(root.querySelector("input"));
    expect(mocks.terminals).toHaveLength(1);
  });

  it("searches Chinese output locally, skips IME confirmation and returns focus on Escape", async () => {
    mount(); await flush();
    const pane = root.querySelector(".milierx-terminal")!;
    const key = (el: Element, key: string, options: KeyboardEventInit = {}) => el.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true, bubbles: true, ...options }));
    expect(key(pane, "f", { ctrlKey: true })).toBe(true);
    expect(key(pane, "F", { ctrlKey: true, shiftKey: true })).toBe(false);
    await flush();
    const input = root.querySelector("input")!;
    expect(document.activeElement).toBe(input);
    opened.resolve({ sftpAvailable: false }); await flush();
    expect(mocks.terminals[0]!.focus).not.toHaveBeenCalled();
    input.value = "重试";
    input.dispatchEvent(new Event("input")); await flush();
    expect(mocks.next).toHaveBeenCalledWith("重试", expect.objectContaining({ decorations: expect.anything() }));
    const results = mocks.results.mock.calls[0]![0];
    results({ resultCount: 3, resultIndex: 0 }); await flush();
    expect(root.textContent).toContain("1 / 3");
    expect(key(input, "Enter", { isComposing: true })).toBe(true);
    expect(mocks.next).toHaveBeenCalledOnce();
    expect(key(input, "Enter")).toBe(false);
    expect(key(input, "Enter", { shiftKey: true })).toBe(false);
    root.querySelector<HTMLButtonElement>('button[aria-label="上一个匹配项"]')!.click();
    root.querySelector<HTMLButtonElement>('button[aria-label="下一个匹配项"]')!.click();
    expect(mocks.previous).toHaveBeenCalledTimes(2);
    expect(mocks.next).toHaveBeenCalledTimes(3);
    results({ resultCount: 0, resultIndex: -1 }); await flush();
    expect(root.textContent).toContain("无匹配");
    input.value = ""; input.dispatchEvent(new Event("input")); await flush();
    expect(mocks.clear).toHaveBeenCalledOnce();
    expect(mocks.terminals[0]!.clearSelection).toHaveBeenCalledOnce();
    expect(key(input, "Escape")).toBe(false);
    await flush();
    expect(root.querySelector("input")).toBeNull();
    expect(mocks.dispose).toHaveBeenCalledOnce();
    expect(mocks.terminals[0]!.focus).toHaveBeenCalledOnce();
    expect(mocks.invoke.mock.calls.map(call => call[0])).toEqual(["milierx_terminal_open"]);
  });

  it("opens from the toolbar and clears search when the session becomes inactive", async () => {
    const { active, pane } = mount(); await flush();
    await pane.value!.openSearch();
    const input = root.querySelector("input")!;
    input.value = "private"; input.dispatchEvent(new Event("input")); await flush();
    active.value = false; await flush();
    expect(mocks.dispose).toHaveBeenCalledOnce();
    expect(mocks.terminals[0]!.focus).not.toHaveBeenCalled();
    await pane.value!.openSearch();
    expect(root.querySelector("input")).toBeNull();
    active.value = true; await flush();
    await pane.value!.openSearch();
    expect(root.querySelector("input")!.value).toBe("");
    root.querySelector<HTMLButtonElement>('button[aria-label="关闭查找"]')!.click();
    await flush();
    expect(root.querySelector("input")).toBeNull();
  });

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
