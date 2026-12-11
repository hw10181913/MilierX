// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiCompletionRequest, AiStreamChunk } from "@/lib/backend/tauri";
import type { RemoteSessionContext } from "@/lib/remote/context";
import { REMOTE_AGENT_APPROVAL_MS } from "@/lib/remote/agent";

const mocks = vi.hoisted(() => ({ aiStream: vi.fn(), aiCancelStream: vi.fn(), remoteInvoke: vi.fn(), initAiConfigs: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ aiStream: mocks.aiStream, aiCancelStream: mocks.aiCancelStream }));
vi.mock("@/lib/remote/workspace", async (original) => ({ ...(await original<typeof import("@/lib/remote/workspace")>()), remoteInvoke: mocks.remoteInvoke }));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    aiConfigs: [{ id: "provider-a", name: "Configured provider", provider: "openai-compatible", model: "fallback-model", endpoint: "https://example.test/v1", apiKey: "test-only", apiStyle: "completions", authMethod: "api-key" }],
    activeModel: { configId: "provider-a", modelId: "selected-model" },
    activeEffort: null,
    initAiConfigs: mocks.initAiConfigs,
  }),
}));

import RemoteAiAssistant from "./RemoteAiAssistant.vue";

const connected: RemoteSessionContext = { sessionId: "terminal-a", name: "Test PowerShell", kind: "local", shell: "powershell", status: "connected", sftpAvailable: false };
let app: App;
let host: HTMLElement;
let props: { context: RemoteSessionContext | null; active: boolean };

async function flush() {
  for (let index = 0; index < 10; index++) {
    await Promise.resolve();
    await nextTick();
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
function button(text: string) {
  const value = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === text);
  if (!value) throw new Error(`Missing button: ${text}`);
  return value;
}
function streamReply(text: string) {
  return async (id: string, _request: AiCompletionRequest, onChunk: (chunk: AiStreamChunk) => void) => {
    onChunk({ session_id: id, delta: text, done: false });
    onChunk({ session_id: id, delta: "", done: true });
  };
}
async function send(text = "检查系统") {
  const input = host.querySelector<HTMLTextAreaElement>("textarea")!;
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await flush();
  host.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await flush();
}

beforeEach(async () => {
  vi.resetAllMocks();
  mocks.initAiConfigs.mockResolvedValue(undefined);
  mocks.aiCancelStream.mockResolvedValue(true);
  mocks.aiStream.mockImplementation(streamReply('{"type":"command","command":"Get-Date","reason":"读取系统时间"}'));
  mocks.remoteInvoke.mockImplementation(async (command: string) => (command === "terminal_snapshot" ? { text: "observed output", cursor: 5, truncated: false, ended: false } : undefined));
  props = reactive({ context: { ...connected }, active: true });
  host = document.createElement("div");
  document.body.append(host);
  app = createApp(defineComponent({ setup: () => () => h(RemoteAiAssistant, props) }));
  app.mount(host);
  await flush();
});
afterEach(() => {
  app.unmount();
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("terminal AI Agent", () => {
  it("uses the configured active model, without sending terminal output or executing a proposal", async () => {
    await send();
    expect(mocks.aiStream).toHaveBeenCalledOnce();
    const request = mocks.aiStream.mock.calls[0]![1] as AiCompletionRequest;
    expect(request.config.model).toBe("selected-model");
    expect(request.config.endpoint).toBe("https://example.test/v1");
    expect(request.messages).toEqual([{ role: "user", content: "检查系统" }]);
    expect(mocks.remoteInvoke).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Get-Date");
    expect(host.textContent).toContain("确认发送到终端");
  });

  it("sends only the explicitly approved command to its captured session", async () => {
    await send();
    button("确认发送到终端").click();
    await flush();
    expect(mocks.remoteInvoke).toHaveBeenCalledExactlyOnceWith("terminal_write", { sessionId: "terminal-a", dataBase64: btoa("Get-Date\r") });
    expect(mocks.aiStream).toHaveBeenCalledOnce();
    expect(host.textContent).toContain("未发送终端输出给 AI");
    expect(host.textContent).toContain("不代表命令已完成");
  });

  it("rejects a command and allows another request without writing to the terminal", async () => {
    await send();
    button("拒绝").click();
    await flush();
    expect(mocks.remoteInvoke).not.toHaveBeenCalled();
    expect(host.textContent).toContain("已拒绝执行");
    await send("解释这条命令，不要执行");
    expect(mocks.aiStream).toHaveBeenCalledTimes(2);
    expect((mocks.aiStream.mock.calls[1]![1] as AiCompletionRequest).messages).toContainEqual(expect.objectContaining({ role: "user", content: expect.stringContaining("用户拒绝") }));
  });

  it("invalidates a pending command on session switch and preserves separate conversations", async () => {
    await send("第一个会话");
    props.context = { ...connected, sessionId: "terminal-b", name: "Other terminal" };
    await flush();
    expect(host.textContent).not.toContain("第一个会话");
    expect(host.textContent).not.toContain("确认发送到终端");
    props.context = { ...connected };
    await flush();
    expect(host.textContent).toContain("第一个会话");
    expect(host.textContent).toContain("命令不可再执行");
    expect(mocks.remoteInvoke).not.toHaveBeenCalled();
  });

  it("asks before reading output when the user has not opted in, then feeds actual observations back to AI", async () => {
    mocks.aiStream.mockImplementationOnce(streamReply('{"type":"read","reason":"查看最近报错"}')).mockImplementationOnce(streamReply('{"type":"answer","text":"已根据终端观察分析。"}'));
    await send();
    expect(mocks.remoteInvoke).not.toHaveBeenCalled();
    button("附带最近输出并继续").click();
    await flush();
    expect(mocks.remoteInvoke).toHaveBeenCalledExactlyOnceWith("terminal_snapshot", { sessionId: "terminal-a", afterSeq: undefined, maxChars: 12000 });
    expect(mocks.aiStream).toHaveBeenCalledTimes(2);
    const request = mocks.aiStream.mock.calls[1]![1] as AiCompletionRequest;
    expect(request.messages[request.messages.length - 1]?.content).toContain("observed output");
    expect(request.messages[request.messages.length - 1]?.content).toContain("未获取退出码");
    expect(host.textContent).toContain("已根据终端观察分析");
  });

  it("shows and sends readable observations without changing the raw terminal snapshot", async () => {
    const raw = "\x1b]0;PowerShell window title\x07\x1b[?25l\x1b[32m中文输出\x1b[0m\r\n\t完成 🌍\x1b[?25h";
    const result = { text: raw, cursor: 9, truncated: false, ended: false };
    mocks.remoteInvoke.mockResolvedValue(result);
    mocks.aiStream.mockImplementation(streamReply('{"type":"answer","text":"已阅读输出。"}'));
    button("读取结果并继续").click();
    await flush();
    const request = mocks.aiStream.mock.calls[0]![1] as AiCompletionRequest;
    expect(request.messages[request.messages.length - 1]?.content).toContain("中文输出\n\t完成 🌍");
    expect(request.messages[request.messages.length - 1]?.content).not.toContain("\x1b");
    expect(request.messages[request.messages.length - 1]?.content).not.toContain("PowerShell window title");
    const observation = host.querySelector('[data-agent-role="observation"]');
    expect(observation?.textContent).toContain("中文输出\n\t完成 🌍");
    expect(observation?.textContent).not.toContain("?25h");
    expect(result.text).toBe(raw);
  });

  it("continues from observed command output while requiring a new approval for each next command", async () => {
    mocks.aiStream.mockImplementationOnce(streamReply('{"type":"command","command":"Get-Date","reason":"检查时间"}')).mockImplementationOnce(streamReply('{"type":"command","command":"Get-Location","reason":"接着检查目录"}'));
    let snapshots = 0;
    mocks.remoteInvoke.mockImplementation(async (command: string) => {
      if (command === "terminal_snapshot") {
        snapshots++;
        return { text: snapshots > 2 ? "Monday 09:00" : "recent prompt", cursor: snapshots > 2 ? 6 : 5, truncated: false, ended: false };
      }
      return undefined;
    });
    const checkbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    await send();
    expect(mocks.remoteInvoke.mock.calls.filter(([command]) => command === "terminal_write")).toHaveLength(0);
    expect((mocks.aiStream.mock.calls[0]![1] as AiCompletionRequest).messages.slice(-1)[0]?.content).toContain("recent prompt");
    button("执行并将结果交给 AI").click();
    await vi.waitFor(() => expect(mocks.aiStream).toHaveBeenCalledTimes(2), { timeout: 4000 });
    const request = mocks.aiStream.mock.calls[1]![1] as AiCompletionRequest;
    expect(request.messages[request.messages.length - 1]?.content).toContain("Monday 09:00");
    expect(request.messages[request.messages.length - 1]?.content).toContain("命令可能仍在运行");
    expect(mocks.remoteInvoke.mock.calls.filter(([command]) => command === "terminal_write")).toHaveLength(1);
    expect(host.textContent).toContain("Get-Location");
    expect(host.textContent).toContain("执行并将结果交给 AI");
  });

  it("cancels hidden AI work and ignores late provider replies", async () => {
    const request = deferred<void>();
    let deliver!: (chunk: AiStreamChunk) => void;
    mocks.aiStream.mockImplementation((_id: string, _request: AiCompletionRequest, onChunk: typeof deliver) => {
      deliver = onChunk;
      return request.promise;
    });
    await send();
    const streamId = mocks.aiStream.mock.calls[0]![0] as string;
    const signal = mocks.aiStream.mock.calls[0]![3] as AbortSignal;
    expect(signal.aborted).toBe(false);
    props.active = false;
    await flush();
    expect(signal.aborted).toBe(true);
    deliver({ session_id: streamId, delta: '{"type":"command","command":"Get-Date"}', done: true });
    request.resolve();
    await flush();
    expect(host.textContent).not.toContain("确认发送到终端");
    expect(mocks.remoteInvoke).not.toHaveBeenCalled();
  });

  it("expires stale approvals, unlocks the input and rejects an old approval button", async () => {
    vi.useFakeTimers();
    await send();
    const staleButton = button("确认发送到终端");
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(REMOTE_AGENT_APPROVAL_MS);
    await flush();
    expect(host.textContent).toContain("确认已超时");
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.disabled).toBe(false);
    staleButton.click();
    await flush();
    expect(mocks.remoteInvoke).not.toHaveBeenCalled();
    await send("重新生成");
    expect(mocks.aiStream).toHaveBeenCalledTimes(2);
  });

  it("does not execute if approval expires while its baseline snapshot is pending", async () => {
    vi.useFakeTimers();
    await send();
    const reading = deferred<{ text: string; cursor: number; truncated: boolean; ended: boolean }>();
    mocks.remoteInvoke.mockReturnValueOnce(reading.promise);
    const checkbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    button("执行并将结果交给 AI").click();
    await flush();
    await vi.advanceTimersByTimeAsync(REMOTE_AGENT_APPROVAL_MS);
    reading.resolve({ text: "snapshot", cursor: 8, truncated: false, ended: false });
    await flush();
    expect(mocks.remoteInvoke.mock.calls.map(([command]) => command)).toEqual(["terminal_snapshot"]);
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.disabled).toBe(false);
    expect(host.textContent).toContain("确认已超时");
  });

  it.each(["AI 设置", "关闭终端 AI"])("invalidates a pending command when navigating through %s", async (title) => {
    await send();
    const staleButton = button("确认发送到终端");
    host.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!.click();
    await flush();
    staleButton.click();
    await flush();
    expect(host.textContent).not.toContain("确认发送到终端");
    expect(mocks.remoteInvoke).not.toHaveBeenCalled();
  });

  it("cancels a thinking request on disconnect and ignores its late reply", async () => {
    const request = deferred<void>();
    let deliver!: (chunk: AiStreamChunk) => void;
    mocks.aiStream.mockImplementation((_id: string, _request: AiCompletionRequest, onChunk: typeof deliver) => {
      deliver = onChunk;
      return request.promise;
    });
    await send();
    const [streamId, , , signal] = mocks.aiStream.mock.calls[0]!;
    props.context = { ...connected, status: "ended" };
    await flush();
    expect((signal as AbortSignal).aborted).toBe(true);
    deliver({ session_id: streamId, delta: '{"type":"command","command":"Get-Date"}', done: true });
    request.resolve();
    await flush();
    expect(host.textContent).not.toContain("确认发送到终端");
    expect(mocks.remoteInvoke).not.toHaveBeenCalled();
  });

  it("starts one model request and one terminal write despite rapid duplicate clicks", async () => {
    const request = deferred<void>();
    mocks.aiStream.mockImplementation(async (id: string, _request: AiCompletionRequest, onChunk: (chunk: AiStreamChunk) => void) => {
      await request.promise;
      onChunk({ session_id: id, delta: '{"type":"command","command":"Get-Date"}', done: true });
    });
    await send();
    host.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(mocks.aiStream).toHaveBeenCalledOnce();
    request.resolve();
    await flush();
    const writing = deferred<void>();
    mocks.remoteInvoke.mockReturnValue(writing.promise);
    const approve = button("确认发送到终端");
    approve.click();
    approve.click();
    await flush();
    expect(mocks.remoteInvoke).toHaveBeenCalledOnce();
    writing.resolve();
    await flush();
  });

  it("stops output sharing when switched off before command approval", async () => {
    const checkbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    await send();
    expect(mocks.remoteInvoke).toHaveBeenCalledOnce();
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    button("确认发送到终端").click();
    await flush();
    expect(mocks.remoteInvoke.mock.calls.map(([command]) => command)).toEqual(["terminal_snapshot", "terminal_write"]);
    expect(mocks.aiStream).toHaveBeenCalledOnce();
    expect(host.textContent).toContain("未发送终端输出给 AI");
  });

  it("caps automatically shared read rounds and allows a fresh user request", async () => {
    mocks.aiStream.mockImplementation(streamReply('{"type":"read","reason":"继续观察"}'));
    const checkbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    await send();
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("达到 8 轮"));
    expect(mocks.aiStream).toHaveBeenCalledTimes(8);
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.disabled).toBe(false);
    mocks.aiStream.mockImplementation(streamReply('{"type":"answer","text":"收到下一步要求"}'));
    await send("下一步");
    expect(mocks.aiStream).toHaveBeenCalledTimes(9);
    expect(host.textContent).toContain("收到下一步要求");
  });

  it("does not send a command if the target changes during the approved output snapshot", async () => {
    await send();
    const reading = deferred<{ text: string; cursor: number; truncated: boolean; ended: boolean }>();
    mocks.remoteInvoke.mockReturnValueOnce(reading.promise);
    const checkbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    button("执行并将结果交给 AI").click();
    await flush();
    props.context = { ...connected, sessionId: "terminal-b" };
    await flush();
    reading.resolve({ text: "old-session-output", cursor: 9, truncated: false, ended: false });
    await flush();
    expect(mocks.remoteInvoke.mock.calls.filter(([command]) => command === "terminal_write")).toHaveLength(0);
    expect(mocks.aiStream).toHaveBeenCalledOnce();
    expect(host.textContent).not.toContain("old-session-output");
  });

  it("shows provider failures and leaves the question input usable for retry", async () => {
    mocks.aiStream.mockRejectedValueOnce(new Error("AI endpoint is unavailable"));
    await send();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("AI endpoint is unavailable");
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.disabled).toBe(false);
    await send("重新检查");
    expect(mocks.aiStream).toHaveBeenCalledTimes(2);
  });
});
