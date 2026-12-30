// Adapted from Hoppscotch WSConnection and SSEConnection. Local callbacks only.
export type Message = { time: number; type: "in" | "out" | "info"; message: string };
export type StreamState = "connecting" | "connected" | "closed";
export function connectStream(url: string, isWS: boolean, option: string, onState: (state: StreamState) => void, onMessage: (event: Message) => void) {
  const socket = isWS
    ? new WebSocket(
        url,
        option
          .split(",")
          .map((p) => p.trim())
          .filter(Boolean),
      )
    : null;
  const stream = isWS ? null : new EventSource(url, { withCredentials: false });
  const connection = socket ?? stream!;
  let closed = false;
  const log = (message: string, type: Message["type"] = "info") => {
    if (!closed) onMessage({ time: Date.now(), type, message: message.length > 32768 ? message.slice(0, 32768) + "…（已截断）" : message });
  };
  const close = (reason = "已断开") => {
    if (closed) return;
    log(reason);
    closed = true;
    connection.close();
    onState("closed");
  };
  const timer = setTimeout(() => close("建立连接超时"), 30000);
  connection.onopen = () => {
    clearTimeout(timer);
    if (!closed) {
      onState("connected");
      log("已连接");
    }
  };
  connection.onerror = () => {
    clearTimeout(timer);
    close("连接中断，请检查服务地址、证书或跨域设置。");
  };
  const receive = (e: MessageEvent) => log(typeof e.data === "string" ? e.data : "[二进制消息 " + e.data.size + " B]", "in");
  if (socket) {
    socket.onclose = (e) => {
      clearTimeout(timer);
      close("连接已关闭 · " + e.code);
    };
    socket.onmessage = receive;
  } else {
    stream!.addEventListener(option.trim() || "message", receive as EventListener);
  }
  return {
    close() {
      clearTimeout(timer);
      close();
    },
    send(message: string) {
      if (closed || !socket || socket.readyState !== WebSocket.OPEN) throw new Error("请先连接 WebSocket。");
      if (socket.bufferedAmount > 1024 * 1024 || message.length > 1024 * 1024) throw new Error("消息过大或仍有待发送的数据。");
      socket.send(message);
      log(message, "out");
    },
  };
}
