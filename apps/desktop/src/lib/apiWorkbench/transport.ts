import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { bodyLimit, type ApiResponse } from "./model";
import type { PreparedRequest } from "./request";

async function webRequest(request: PreparedRequest, signal: AbortSignal): Promise<ApiResponse> {
  const started = performance.now();
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, request.timeoutMs);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const response = await fetch(request.url, {
      method: request.method,
      body: request.body,
      headers: request.headers.map((h) => [h.key, h.value] as [string, string]),
      credentials: "omit",
      redirect: "manual",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
      cache: "no-store",
    });
    if (response.type === "opaqueredirect") throw new Error("redirect");
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0,
      truncated = false;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      const count = Math.min(bodyLimit - size, value.length);
      chunks.push(value.subarray(0, count));
      size += count;
      if (count < value.length) {
        truncated = true;
        void reader.cancel().catch(() => {});
        break;
      }
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const mime = (response.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    let body = "",
      binary = !!size && (mime === "application/octet-stream" || mime === "application/pdf" || /^(audio|video)\//.test(mime) || (mime.startsWith("image/") && !mime.endsWith("+xml")));
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated });
      if (body.includes("\0")) binary = true;
    } catch {
      binary = true;
    }
    if (binary) {
      const parts = [];
      for (let i = 0; i < size; i += 24576) parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24576))));
      body = parts.join("");
    }
    return {
      status: response.status,
      statusText: response.statusText,
      size,
      body,
      binary,
      truncated,
      durationMs: Math.round(performance.now() - started),
      headers: Array.from(response.headers, ([key, value]) => ({ key, value })),
    };
  } catch (e) {
    if (signal.aborted) throw new Error("请求已取消");
    if (controller.signal.aborted) throw new Error("请求超时");
    if (e instanceof Error && e.message === "redirect") throw new Error("接口返回重定向，浏览器无法读取其内容。");
    throw new Error("请求失败，请检查网络、证书及接口的跨域设置。");
  } finally {
    signal.removeEventListener("abort", abort);
    clearTimeout(timer);
  }
}

export async function sendRequest(request: PreparedRequest, signal: AbortSignal): Promise<ApiResponse> {
  if (signal.aborted) throw new Error("请求已取消");
  if (!isTauriRuntime()) return webRequest(request, signal);
  const { invoke } = await import("@tauri-apps/api/core");
  if (signal.aborted) throw new Error("请求已取消");
  const cancel = () => {
    void invoke("api_workbench_cancel", { id: request.id }).catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const response = await invoke<ApiResponse>("api_workbench_send", { request });
    if (signal.aborted) throw new Error("请求已取消");
    return response;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
