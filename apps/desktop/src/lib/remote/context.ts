export interface RemoteSessionContext {
  sessionId: string;
  name: string;
  kind: "local" | "ssh";
  shell?: string;
  host?: string;
  username?: string;
  status: "connecting" | "connected" | "ended";
  sftpAvailable: boolean;
}

export interface TerminalSnapshot {
  text: string;
  cursor: number;
  truncated: boolean;
  ended: boolean;
}
