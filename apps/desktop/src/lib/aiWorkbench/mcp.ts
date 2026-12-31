import { sendRequest } from "@/lib/apiWorkbench/transport";
import { uuid } from "@/lib/common/utils";
import { version as appVersion } from "../../../../../package.json";
import { endpointUrl, isRecord, loadCredential, type AgentServer } from "./models";

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const maxTools = 64;

function rpcReply(body: string, sse: boolean, id: number) {
  const items = sse
    ? body.split(/\r?\n\r?\n/).map((block) =>
        block
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n"),
      )
    : [body];
  for (const raw of items) {
    if (!raw.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error("MCP 服务返回了无效的 JSON。");
    }
    if (!isRecord(value) || value.jsonrpc !== "2.0" || value.id !== id) continue;
    if (value.error) throw new Error("MCP 服务拒绝了请求，请检查工具参数和权限。");
    if (isRecord(value.result)) return value.result;
  }
  throw new Error("MCP 服务未返回匹配的结果。");
}

export function throwIfStopped(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException("任务已停止", "AbortError");
}

// One bounded Streamable HTTP connection per enabled service and agent turn.
// Never share transport/session state across workspaces or retry a tools/call.
export async function connectMcp(workspace: string, server: AgentServer, signal: AbortSignal) {
  throwIfStopped(signal);
  const url = endpointUrl(server.url);
  if (!url) throw new Error("MCP 服务地址无效。");
  const credential = await loadCredential(workspace, server);
  let session = "";
  let version = "";
  let sequence = 0;
  const headers = () => [
    { key: "Accept", value: "application/json, text/event-stream" },
    { key: "Content-Type", value: "application/json" },
    ...(credential ? [{ key: "Authorization", value: "Bearer " + credential }] : []),
    ...(version ? [{ key: "MCP-Protocol-Version", value: version }] : []),
    ...(session ? [{ key: "Mcp-Session-Id", value: session }] : []),
  ];
  async function rpc(method: string, params: Record<string, unknown>) {
    throwIfStopped(signal);
    const notification = method === "notifications/initialized";
    const id = notification ? undefined : ++sequence;
    const reply = await sendRequest(
      {
        id: uuid(),
        method: "POST",
        url,
        headers: headers(),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        timeoutMs: method === "tools/call" ? 90_000 : 15_000,
      },
      signal,
    );
    throwIfStopped(signal);
    if (reply.status < 200 || reply.status >= 300) throw new Error("MCP 请求失败，HTTP " + reply.status);
    if (reply.binary || reply.truncated) throw new Error("MCP 响应过大或格式不受支持。");
    if (id === undefined) return {};
    const header = (name: string) => reply.headers.find((item) => item.key.toLowerCase() === name)?.value ?? "";
    const result = rpcReply(reply.body, /^text\/event-stream\b/i.test(header("content-type")), id);
    if (method === "initialize") {
      if (typeof result.protocolVersion !== "string" || !versions.includes(result.protocolVersion)) throw new Error("MCP 协议版本不兼容。");
      version = result.protocolVersion;
      session = header("mcp-session-id");
      if (session && !/^[\x21-\x7e]{1,1024}$/.test(session)) {
        session = "";
        throw new Error("MCP 会话标识无效。");
      }
    }
    return result;
  }
  const close = () => {
    if (!session || signal.aborted) return;
    const requestHeaders = headers();
    session = "";
    void sendRequest({ id: uuid(), method: "DELETE", url, headers: requestHeaders, body: null, timeoutMs: 4000 }, signal).catch(() => {});
  };
  const tools = new Map<string, McpTool>();
  try {
    await rpc("initialize", { protocolVersion: versions[0], capabilities: {}, clientInfo: { name: "MilierX", version: appVersion } });
    await rpc("notifications/initialized", {});
    const seen = new Set<string>();
    let cursor = "";
    do {
      const page = await rpc("tools/list", cursor ? { cursor } : {});
      if (!Array.isArray(page.tools)) throw new Error("MCP 服务未提供工具列表。");
      for (const value of page.tools) {
        if (tools.size >= maxTools) break;
        if (!isRecord(value) || typeof value.name !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(value.name) || !isRecord(value.inputSchema)) continue;
        tools.set(value.name, {
          name: value.name,
          description: typeof value.description === "string" ? value.description.slice(0, 500) : "",
          inputSchema: value.inputSchema,
        });
      }
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : "";
      if (cursor && (seen.has(cursor) || seen.size >= 15)) throw new Error("MCP 工具分页异常。");
      seen.add(cursor);
    } while (cursor && tools.size < maxTools);
    const call = async (name: string, args: Record<string, unknown>) => {
      if (!tools.has(name)) throw new Error("未找到指定的 MCP 工具。");
      const result = await rpc("tools/call", { name, arguments: args });
      if (result.isError) throw new Error("MCP 工具执行失败。");
      const content = Array.isArray(result.content) ? result.content.flatMap((item) => (isRecord(item) && item.type === "text" && typeof item.text === "string" ? [item.text] : [])) : [];
      const text = content.length ? content.join("\n") : JSON.stringify(result.structuredContent ?? null);
      // Do not pass a server-echoed bearer token or session id back to the model.
      return [credential, session].reduce((value, secret) => (secret ? value.replaceAll(secret, "[已隐藏]") : value), text).slice(0, 12000);
    };
    return { tools, call, close };
  } catch (error) {
    close();
    throw error;
  }
}
