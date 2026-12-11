import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiCompletionRequest, AiStreamChunk } from "../tauri";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<typeof import("@tauri-apps/api/core")>()), invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
import { aiStream } from "../tauri";
import { aiStream as httpAiStream } from "../http";

const request = { config: {}, systemPrompt: "local test", messages: [] } as unknown as AiCompletionRequest;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.invoke.mockResolvedValue(undefined);
  mocks.listen.mockResolvedValue(vi.fn());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("optional AI stream cancellation", () => {
  it("does not subscribe or invoke a pre-cancelled native request", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(aiStream("cancelled", request, vi.fn(), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.listen).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("does not invoke the provider if cancelled while native event setup is pending", async () => {
    const setup = deferred<() => void>();
    const unlisten = vi.fn();
    mocks.listen.mockReturnValue(setup.promise);
    const controller = new AbortController();
    const outcome = aiStream("not-started", request, vi.fn(), controller.signal).catch((error) => error);
    controller.abort();
    setup.resolve(unlisten);
    expect(await outcome).toMatchObject({ name: "AbortError" });
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it("cancels an active native request, ignores late output and releases the subscription", async () => {
    const native = deferred<void>();
    const unlisten = vi.fn();
    const chunk = vi.fn();
    let deliver!: (event: { payload: AiStreamChunk }) => void;
    mocks.listen.mockImplementation(async (_name, callback) => {
      deliver = callback;
      return unlisten;
    });
    mocks.invoke.mockImplementation((command: string) => (command === "ai_stream" ? native.promise : Promise.resolve(true)));
    const controller = new AbortController();
    const outcome = aiStream("active", request, chunk, controller.signal).catch((error) => error);
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("ai_stream", { sessionId: "active", request }));
    controller.abort();
    expect(await outcome).toMatchObject({ name: "AbortError" });
    expect(mocks.invoke).toHaveBeenCalledWith("ai_cancel_stream", { sessionId: "active" });
    deliver({ payload: { session_id: "active", delta: "late", done: true } });
    expect(chunk).not.toHaveBeenCalled();
    expect(unlisten).toHaveBeenCalledOnce();
    native.resolve();
  });

  it("preserves the existing call without a signal and forwards only its scoped chunks", async () => {
    const native = deferred<void>();
    const unlisten = vi.fn();
    const chunk = vi.fn();
    let deliver!: (event: { payload: AiStreamChunk }) => void;
    mocks.listen.mockImplementation(async (_name, callback) => {
      deliver = callback;
      return unlisten;
    });
    mocks.invoke.mockReturnValue(native.promise);
    const outcome = aiStream("original", request, chunk);
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledOnce());
    deliver({ payload: { session_id: "other", delta: "unrelated", done: false } });
    deliver({ payload: { session_id: "original", delta: "answer", done: true } });
    native.resolve();
    await outcome;
    expect(chunk).toHaveBeenCalledExactlyOnceWith({ session_id: "original", delta: "answer", done: true });
    expect(unlisten).toHaveBeenCalledOnce();
    expect(mocks.invoke.mock.calls.map(([command]) => command)).toEqual(["ai_stream"]);
  });

  it("does not fetch a pre-cancelled HTTP request and forwards a live abort signal", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('data: {"session_id":"http","delta":"ok","done":true}\n\n', { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    controller.abort();
    await expect(httpAiStream("http", request, vi.fn(), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).not.toHaveBeenCalled();
    const live = new AbortController();
    const chunk = vi.fn();
    await httpAiStream("http", request, chunk, live.signal);
    expect(fetch.mock.calls[0]![1].signal).toBe(live.signal);
    expect(chunk).toHaveBeenCalledOnce();
    live.abort();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("explicitly cancels the HTTP backend and suppresses buffered chunks after abort", async () => {
    const payload = 'data: {"session_id":"http","delta":"first","done":false}\n\ndata: {"session_id":"http","delta":"late","done":true}\n\n';
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(payload, { status: 200 }))
      .mockResolvedValue(new Response("true", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    const chunk = vi.fn(() => controller.abort());
    await expect(httpAiStream("http", request, chunk, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(chunk).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[1]![0])).toContain("/api/ai/cancel-stream");
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ sessionId: "http" });
  });
});
