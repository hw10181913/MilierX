import { Channel, invoke } from "@tauri-apps/api/core";

// noVNC accepts a WebSocket-compatible binary channel. Its send buffer is
// reused immediately, so copy each write before queueing it for native IPC.
export class VncTransport {
  readonly protocol = "";
  binaryType = "arraybuffer";
  readyState: "connecting" | "open" | "closed" = "connecting";
  onmessage = (_event: { data: ArrayBuffer }) => {};
  onopen = () => {};
  onclose = (_event: { code: number }) => {};
  onerror = () => {};
  private writes = Promise.resolve();
  private queued = 0;
  private opening = false;

  constructor(private sessionId: string, private report: (message: string) => void) {}

  async connect(host: string, port: number) {
    const initialState = this.readyState;
    if (this.opening || initialState !== "connecting") return;
    const sessionId = this.sessionId;
    const onData = new Channel<ArrayBuffer>(data => {
      if (this.readyState === "closed") return;
      // The server greeting can race the return value of vnc_open.
      try {
        this.opened();
        this.onmessage({ data });
        void invoke("milierx_vnc_ack", { sessionId }).catch(() => this.fail("VNC 数据接收中断。"));
      } catch {
        this.fail("无法解析 VNC 服务器的数据。");
      }
    });
    const onClose = new Channel<string>(reason => this.finish(reason));
    this.opening = true;
    try {
      await invoke("milierx_vnc_open", { host, port, sessionId, onData, onClose });
      if (this.readyState === "closed") this.release();
      else this.opened();
    } catch (error) {
      this.finish(String(error));
    }
  }

  private opened() {
    if (this.readyState !== "connecting") return;
    this.readyState = "open";
    this.onopen();
  }

  send(data: Uint8Array) {
    if (this.readyState !== "open" || !data.length) return;
    if (this.queued + data.length > 4 * 1024 * 1024) return this.fail("VNC 发送积压，请重新连接。");
    this.queued += data.length;
    const copy = data.slice();
    this.writes = this.writes.then(async () => {
      for (let offset = 0; offset < copy.length && this.readyState === "open"; offset += 262144) {
        await invoke("milierx_vnc_write", copy.subarray(offset, offset + 262144), { headers: { "x-session-id": this.sessionId } });
      }
    }).catch(error => this.fail(String(error))).finally(() => { this.queued -= copy.length; });
  }

  private finish(reason = "") {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    if (reason) this.report(reason);
    queueMicrotask(() => this.onclose({ code: reason ? 1006 : 1000 }));
  }

  private release() {
    if (this.opening) void invoke("milierx_vnc_close", { sessionId: this.sessionId }).catch(() => {});
  }

  private fail(message: string) {
    if (this.readyState === "closed") return;
    this.finish(message);
    this.release();
  }

  close() {
    if (this.readyState === "closed") return;
    this.finish();
    this.release();
  }
}
