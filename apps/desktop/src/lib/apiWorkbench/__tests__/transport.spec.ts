import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bodyLimit, type ApiResponse } from "../model";
import type { PreparedRequest } from "../request";
import { sendRequest } from "../transport";

const { invoke, runtime } = vi.hoisted(() => ({ invoke: vi.fn(), runtime: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: runtime }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const fetchMock = vi.fn<typeof fetch>();
const request: PreparedRequest = {
  id: "request-id",
  method: "POST",
  url: "https://api.example.test/books",
  headers: [{ key: "X-Request", value: "demo" }],
  body: "message",
  timeoutMs: 500,
};
const send = (signal = new AbortController().signal) => sendRequest(request, signal);

beforeEach(() => {
  runtime.mockReturnValue(false);
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("browser API transport with offline responses", () => {
  it("does not attach browser state or follow redirects, and retains non-success HTTP responses", async () => {
    const body = '{"message":"未找到"}';
    fetchMock.mockResolvedValue(
      new Response(body, {
        status: 404,
        statusText: "Not Found",
        headers: { "Content-Type": "application/json", "X-Trace": "demo" },
      }),
    );
    const response = await send();
    expect(fetchMock).toHaveBeenCalledWith(
      request.url,
      expect.objectContaining({
        method: request.method,
        headers: [["X-Request", "demo"]],
        body: "message",
        credentials: "omit",
        redirect: "manual",
        referrerPolicy: "no-referrer",
        cache: "no-store",
      }),
    );
    expect(response).toMatchObject({ status: 404, statusText: "Not Found", body, size: new TextEncoder().encode(body).length, binary: false, truncated: false });
    expect(response.headers).toContainEqual({ key: "x-trace", value: "demo" });
    expect(response.durationMs).toBeGreaterThanOrEqual(0);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("returns an empty body for no-content replies", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204, headers: { "Content-Type": "application/octet-stream" } }));
    await expect(send()).resolves.toMatchObject({ status: 204, body: "", size: 0, binary: false, truncated: false });
  });

  it.each(["Application/Octet-Stream; charset=UTF-8", "application/pdf", "image/png", "audio/mpeg", "video/mp4"])("treats ASCII bytes as binary for %s, matching desktop transport", async (mime) => {
    fetchMock.mockResolvedValue(new Response("abc", { headers: { "Content-Type": mime } }));
    await expect(send()).resolves.toMatchObject({ binary: true, body: "YWJj", size: 3 });
  });

  it("keeps SVG and UTF-8 characters split across stream chunks readable", async () => {
    const svg = "<svg>图</svg>";
    const bytes = new TextEncoder().encode(svg);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 6));
        controller.enqueue(bytes.subarray(6));
        controller.close();
      },
    });
    fetchMock.mockResolvedValue(new Response(stream, { headers: { "Content-Type": "image/svg+xml" } }));
    await expect(send()).resolves.toMatchObject({ binary: false, body: svg, size: bytes.length });
  });

  it("encodes invalid UTF-8 or NUL bytes, including content crossing a base64 chunk boundary", async () => {
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([255, 254])));
    await expect(send()).resolves.toMatchObject({ binary: true, body: "//4=", size: 2 });
    const bytes = "a".repeat(24576) + "\0end";
    fetchMock.mockResolvedValueOnce(new Response(bytes));
    await expect(send()).resolves.toMatchObject({ binary: true, body: btoa(bytes), size: bytes.length });
  });

  it("stops reading above the byte limit, without misclassifying the final split UTF-8 character", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(bodyLimit - 1).fill(65));
        controller.enqueue(new TextEncoder().encode("书"));
      },
      cancel,
    });
    fetchMock.mockResolvedValue(new Response(stream));
    const response = await send();
    expect(response).toMatchObject({ size: bodyLimit, truncated: true, binary: false });
    expect(response.body.length).toBe(bodyLimit - 1);
    expect(response.body.endsWith("A")).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("distinguishes opaque redirects from cross-origin network failures and hides raw fetch errors", async () => {
    fetchMock.mockResolvedValueOnce({ type: "opaqueredirect" } as Response);
    await expect(send()).rejects.toThrow(/重定向/);
    fetchMock.mockRejectedValueOnce(new TypeError("private-demo URL blocked by CORS"));
    await expect(send()).rejects.toThrow(/^(?!.*private-demo).*跨域/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("distinguishes manual cancellation from timeout and clears timers", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(
      (_input, options) =>
        new Promise<Response>((_resolve, reject) => {
          options!.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        }),
    );
    const controller = new AbortController();
    const cancelled = expect(send(controller.signal)).rejects.toThrow("请求已取消");
    controller.abort();
    await cancelled;
    expect(vi.getTimerCount()).toBe(0);

    const timedOut = expect(send()).rejects.toThrow("请求超时");
    await vi.advanceTimersByTimeAsync(request.timeoutMs);
    await timedOut;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("desktop API transport with mocked Tauri commands", () => {
  const reply: ApiResponse = {
    status: 200,
    statusText: "OK",
    headers: [],
    body: "ok",
    size: 2,
    durationMs: 1,
    binary: false,
    truncated: false,
  };

  beforeEach(() => {
    runtime.mockReturnValue(true);
  });

  it("routes the prepared request to the native transport and removes the cancellation listener after success", async () => {
    const controller = new AbortController();
    invoke.mockResolvedValue(reply);
    await expect(send(controller.signal)).resolves.toEqual(reply);
    controller.abort();
    expect(invoke).toHaveBeenCalledExactlyOnceWith("api_workbench_send", { request });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not start a request already cancelled on either transport", async () => {
    const controller = new AbortController();
    controller.abort();
    for (const native of [false, true]) {
      runtime.mockReturnValue(native);
      await expect(send(controller.signal)).rejects.toThrow("请求已取消");
    }
    expect(invoke).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cancels only the pending request ID and discards a late native reply", async () => {
    const controller = new AbortController();
    let release!: (value: ApiResponse) => void;
    const started = new Promise<void>((resolve) => {
      invoke
        .mockImplementationOnce(
          () =>
            new Promise<ApiResponse>((done) => {
              release = done;
              resolve();
            }),
        )
        .mockResolvedValueOnce(undefined);
    });
    const pending = send(controller.signal);
    await started;
    controller.abort();
    expect(invoke).toHaveBeenNthCalledWith(2, "api_workbench_cancel", { id: request.id });
    release(reply);
    await expect(pending).rejects.toThrow("请求已取消");
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("preserves a native timeout, without retry or browser fallback", async () => {
    const controller = new AbortController();
    invoke.mockRejectedValue("请求超时");
    await expect(send(controller.signal)).rejects.toBe("请求超时");
    controller.abort();
    expect(invoke).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
