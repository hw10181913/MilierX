import { beforeEach, describe, expect, it, vi } from "vitest";
import { VncTransport } from "./vncTransport";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  Channel: class<T> {
    constructor(public onmessage: (value: T) => void) {}
  },
}));

const sessionId = "vnc-test";
const host = "desktop.example.test";
const port = 5901;
const chunkSize = 256 * 1024; // Native MAX_WRITE
const calls = (command: string) => invoke.mock.calls.filter(([name]) => name === "milierx_vnc_" + command);
const drain = () => new Promise<void>(resolve => setTimeout(resolve, 0));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function start() {
  const report = vi.fn();
  const transport = new VncTransport(sessionId, report);
  transport.onopen = vi.fn();
  transport.onclose = vi.fn();
  transport.onmessage = vi.fn();
  const connecting = transport.connect(host, port);
  const { onData, onClose } = calls("open")[0][1] as {
    onData: { onmessage: (value: ArrayBuffer) => void };
    onClose: { onmessage: (value: string) => void };
  };
  return { transport, report, connecting, onData, onClose };
}

beforeEach(() => { invoke.mockReset().mockResolvedValue(undefined); });

describe("VNC native transport", () => {
  it("opens at most one native connection per transport even while a previous open is pending", async () => {
    const native = deferred();
    invoke.mockReturnValueOnce(native.promise);
    const { transport, connecting } = start();
    await transport.connect(host, port);
    native.resolve();
    await connecting;
    await transport.connect(host, port);
    transport.close();
    await transport.connect(host, port);
    expect(calls("open")).toHaveLength(1);
    expect(transport.onopen).toHaveBeenCalledTimes(1);
    expect(transport.readyState).toBe("closed");
  });

  it("opens before delivering an early greeting and acknowledges each consumed buffer once", async () => {
    const native = deferred();
    invoke.mockReturnValueOnce(native.promise);
    const { transport, connecting, onData, onClose } = start();
    expect(invoke).toHaveBeenCalledExactlyOnceWith("milierx_vnc_open", { sessionId, host, port, onData, onClose });
    expect(transport.readyState).toBe("connecting");
    const greeting = new TextEncoder().encode("RFB 003.008\n").buffer;
    onData.onmessage(greeting);
    expect(transport.readyState).toBe("open");
    expect(transport.onopen).toHaveBeenCalledBefore(vi.mocked(transport.onmessage));
    expect(transport.onmessage).toHaveBeenCalledWith({ data: greeting });
    expect(invoke).toHaveBeenLastCalledWith("milierx_vnc_ack", { sessionId });
    native.resolve();
    await connecting;
    onData.onmessage(new ArrayBuffer(4));
    expect(transport.onopen).toHaveBeenCalledTimes(1);
    expect(transport.onmessage).toHaveBeenCalledTimes(2);
    expect(calls("ack")).toHaveLength(2);
  });

  it("copies noVNC's reusable view and serializes binary IPC chunks without interleaving messages", async () => {
    const { transport, connecting } = start();
    transport.send(new Uint8Array([1]));
    await connecting;
    const first = deferred();
    invoke.mockReturnValueOnce(first.promise);
    const reusable = new Uint8Array(chunkSize + 4);
    reusable[1] = 1;
    reusable[chunkSize] = 2;
    reusable[chunkSize + 1] = 3;
    transport.send(reusable.subarray(1, chunkSize + 2));
    reusable.fill(4);
    transport.send(reusable.subarray(0, 2));
    reusable.fill(5);
    transport.send(new Uint8Array());
    await drain();
    expect(calls("write")).toHaveLength(1);
    first.resolve();
    await drain();
    const writes = calls("write");
    expect(writes).toHaveLength(3);
    for (const [, data, options] of writes) {
      expect(data).toBeInstanceOf(Uint8Array);
      expect(options).toEqual({ headers: { "x-session-id": sessionId } });
    }
    const chunk = writes[0][1] as Uint8Array;
    expect(chunk).toHaveLength(chunkSize);
    expect([chunk[0], chunk[chunkSize - 1]]).toEqual([1, 2]);
    expect(writes[1][1]).toEqual(new Uint8Array([3]));
    expect(writes[2][1]).toEqual(new Uint8Array([4, 4]));
  });

  it("releases a late native open after cancellation without delivering late callbacks", async () => {
    const native = deferred();
    invoke.mockReturnValueOnce(native.promise);
    const { transport, connecting, onData, onClose, report } = start();
    transport.close();
    transport.close();
    expect(calls("close")).toEqual([["milierx_vnc_close", { sessionId }]]);
    onData.onmessage(new ArrayBuffer(4));
    onClose.onmessage("stale");
    native.resolve();
    await connecting;
    expect(transport.readyState).toBe("closed");
    expect(transport.onopen).not.toHaveBeenCalled();
    expect(transport.onmessage).not.toHaveBeenCalled();
    expect(calls("ack")).toHaveLength(0);
    expect(report).not.toHaveBeenCalled();
    expect(transport.onclose).toHaveBeenCalledExactlyOnceWith({ code: 1000 });
    expect(invoke).toHaveBeenLastCalledWith("milierx_vnc_close", { sessionId });
  });

  it("stops writing the remaining chunks and queued messages when a user disconnects", async () => {
    const { transport, connecting } = start();
    await connecting;
    const first = deferred();
    invoke.mockReturnValueOnce(first.promise);
    transport.send(new Uint8Array(chunkSize + 1));
    transport.send(new Uint8Array([5]));
    await drain();
    transport.close();
    first.resolve();
    await drain();
    expect(calls("write")).toHaveLength(1);
    expect(transport.onclose).toHaveBeenCalledExactlyOnceWith({ code: 1000 });
  });

  it.each([["", 1000], ["连接中断", 1006]] as const)("handles remote close %j exactly once", async (reason, code) => {
    const { transport, connecting, onClose, report } = start();
    await connecting;
    onClose.onmessage(reason);
    onClose.onmessage("duplicate");
    transport.close();
    await drain();
    expect(transport.onclose).toHaveBeenCalledExactlyOnceWith({ code });
    if (reason) expect(report).toHaveBeenCalledExactlyOnceWith(reason);
    else expect(report).not.toHaveBeenCalled();
    expect(calls("close")).toHaveLength(0); // Server-side EOF already released the session.
  });

  it("reports a failed open without reporting an open event", async () => {
    invoke.mockRejectedValueOnce("连接超时");
    const { transport, connecting, report } = start();
    await connecting;
    expect(report).toHaveBeenCalledExactlyOnceWith("连接超时");
    expect(transport.onopen).not.toHaveBeenCalled();
    expect(transport.onclose).toHaveBeenCalledExactlyOnceWith({ code: 1006 });
  });

  it.each(["parser", "ack", "write", "overflow"])("releases the native session on %s failure", async source => {
    const { transport, connecting, onData, report } = start();
    await connecting;
    if (source === "parser") {
      transport.onmessage = () => { throw new Error("invalid frame"); };
      onData.onmessage(new ArrayBuffer(3));
      expect(calls("ack")).toHaveLength(0);
    } else if (source === "ack") {
      invoke.mockRejectedValueOnce("无法确认");
      onData.onmessage(new ArrayBuffer(2));
    } else if (source === "write") {
      invoke.mockRejectedValueOnce("写入错误");
      transport.send(new Uint8Array([1]));
      transport.send(new Uint8Array([2]));
    } else {
      transport.send(new Uint8Array(4 * 1024 * 1024));
      expect(transport.readyState).toBe("open");
      transport.send(new Uint8Array(1));
    }
    await drain();
    expect(transport.readyState).toBe("closed");
    expect(report).toHaveBeenCalledTimes(1);
    expect(transport.onclose).toHaveBeenCalledExactlyOnceWith({ code: 1006 });
    expect(calls("close")).toEqual([["milierx_vnc_close", { sessionId }]]);
    expect(calls("write")).toHaveLength(source === "write" ? 1 : 0);
  });
});
