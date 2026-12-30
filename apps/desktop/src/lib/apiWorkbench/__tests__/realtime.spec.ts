import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectStream } from "../realtime";

class Connection {
  static OPEN = 1;
  static last: Connection;
  readyState = 0;
  bufferedAmount = 0;
  onopen?: () => void;
  onmessage?: (msg: { data: string }) => void;
  onerror?: () => void;
  onclose?: (event: { code: number }) => void;
  close = vi.fn();
  send = vi.fn();
  addEventListener = vi.fn();
  constructor(
    public address: string,
    public options: unknown,
  ) {
    Connection.last = this;
  }
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", Connection);
  vi.stubGlobal("EventSource", Connection);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("sends only while open, logs inbound and outbound messages, and ignores late callbacks after closing", () => {
  const state = vi.fn(),
    log = vi.fn();
  const client = connectStream("ws://example.test/", true, "foo, bar,", state, log);
  const socket = Connection.last;
  expect(socket.options).toEqual(["foo", "bar"]);
  expect(() => client.send("before")).toThrow(/先连接/);
  socket.readyState = 1;
  socket.onopen?.();
  client.send("sample");
  socket.onmessage?.({ data: "ack" });
  expect(socket.send).toHaveBeenCalledWith("sample");
  expect(log.mock.calls.map(([event]) => [event.type, event.message])).toEqual([
    ["info", "已连接"],
    ["out", "sample"],
    ["in", "ack"],
  ]);
  socket.bufferedAmount = 2 * 1024 * 1024;
  expect(() => client.send("pending")).toThrow(/待发送/);
  client.close();
  client.close();
  socket.onmessage?.({ data: "late" });
  socket.onclose?.({ code: 1000 });
  socket.onopen?.();
  expect(log).toHaveBeenCalledTimes(4);
  expect(socket.close).toHaveBeenCalledOnce();
  expect(state.mock.calls).toEqual([["connected"], ["closed"]]);
  expect(vi.getTimerCount()).toBe(0);
});
it("uses a named SSE listener, limits previews and stops automatic reconnect on error", () => {
  const state = vi.fn(),
    log = vi.fn();
  connectStream("https://example.test/events", false, "change", state, log);
  const stream = Connection.last;
  expect(stream.options).toEqual({ withCredentials: false });
  expect(stream.addEventListener).toHaveBeenCalledWith("change", expect.any(Function));
  stream.onopen?.();
  stream.addEventListener.mock.calls[0][1]({ data: "A".repeat(40000) });
  expect(log.mock.calls[1][0].message).toMatch(/已截断/);
  stream.onerror?.();
  expect(stream.close).toHaveBeenCalledOnce();
  expect(state).toHaveBeenLastCalledWith("closed");
  expect(vi.getTimerCount()).toBe(0);
});
it.each([true, false])("times out opening stalled streams and closes exactly once (WS %s)", (ws) => {
  const state = vi.fn(),
    log = vi.fn();
  const client = connectStream(ws ? "ws://example.test" : "https://example.test", ws, "", state, log);
  vi.advanceTimersByTime(30000);
  expect(log.mock.calls[0][0].message).toMatch(/超时/);
  expect(state).toHaveBeenLastCalledWith("closed");
  client.close();
  expect(Connection.last.close).toHaveBeenCalledOnce();
});
