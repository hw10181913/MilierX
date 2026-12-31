import { createServer } from "node:http";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { connectMcp } from "../mcp";

vi.mock("@/stores/settingsStore", () => ({ AI_PROVIDER_PRESETS: {} }));

it("negotiates two independent MCP HTTP sessions and reads finite SSE over the actual local transport", async () => {
  const calls: string[] = [];
  const fixture = createServer(async (req, res) => {
    const identity = req.url === "/docs" ? "docs" : "projects";
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const method = request.method || req.method;
    calls.push(identity + "/" + method);
    const respond = (result: unknown, sse = false) => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: request.id, result });
      res.setHeader("Content-Type", sse ? "text/event-stream" : "application/json");
      res.end(sse ? "event: message\ndata: " + body + "\n\n" : body);
    };
    if (method === "initialize") {
      res.setHeader("Mcp-Session-Id", identity + "_session");
      respond({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
      return;
    }
    if (req.headers["mcp-session-id"] !== identity + "_session" || req.headers["mcp-protocol-version"] !== "2025-06-18") {
      res.writeHead(400);
      res.end();
      return;
    }
    if (method === "tools/list") respond({ tools: [{ name: "lookup", inputSchema: { type: "object" } }] });
    else if (method === "tools/call") respond({ content: [{ type: "text", text: identity + "-" + request.params.arguments.id }] }, true);
    else {
      res.writeHead(method === "DELETE" ? 204 : 202);
      res.end();
    }
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  try {
    const endpoint = fixture.address();
    if (!endpoint || typeof endpoint === "string") throw new Error("missing loopback address");
    const controller = new AbortController();
    await Promise.all(
      ["docs", "projects"].map(async (name) => {
        const server = { id: "mcp-" + name, name, url: "http://127.0.0.1:" + endpoint.port + "/" + name, enabled: true };
        const mcp = await connectMcp("test", server, controller.signal);
        expect(await mcp.call("lookup", { id: "one" })).toBe(name + "-one");
        mcp.close();
      }),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(10));
    for (const service of ["docs", "projects"]) {
      expect(calls.filter((item) => item.startsWith(service + "/"))).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call", "DELETE"].map((method) => service + "/" + method));
    }
  } finally {
    fixture.closeAllConnections();
    fixture.close();
  }
});
