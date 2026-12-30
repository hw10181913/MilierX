declare module "@novnc/novnc" {
  export interface Credentials { username?: string; password?: string; target?: string }
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, transport: import("../lib/remote/vncTransport").VncTransport, options: { credentials: Credentials; shared: boolean });
    scaleViewport: boolean;
    viewOnly: boolean;
    showDotCursor: boolean;
    focus(): void;
    blur(): void;
    disconnect(): void;
    sendCtrlAltDel(): void;
    sendCredentials(credentials: Credentials): void;
    approveServer(): void;
  }
}
