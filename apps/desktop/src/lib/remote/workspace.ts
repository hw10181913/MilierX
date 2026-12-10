import { invoke } from "@tauri-apps/api/core";

export interface HostProfile {
  id: string;
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  authMethod: "password" | "key" | "agent";
  keyPath: string;
}
export interface TerminalEvent {
  sessionId: string;
  type: "data" | "exit" | "error";
  dataBase64?: string;
  exitCode?: number;
  message?: string;
}
export interface RemoteEntry {
  name: string;
  isDir: boolean;
  isSymlink: boolean;
  size: number;
  modified: number | null;
}
export interface DirectoryListing { path: string; entries: RemoteEntry[] }
export interface TransferEvent {
  sessionId: string;
  transferId: string;
  transferred: number;
  total: number;
  state: "running" | "completed" | "canceled" | "failed";
  message?: string;
}
const PROFILE_KEY = "milierx.host-profiles.v1";
function profileText(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() || fallback : fallback;
}
export function readHostProfiles(): HostProfile[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PROFILE_KEY) || "[]");
    if (!Array.isArray(parsed)) return [];
    const profiles: HostProfile[] = [];
    const ids = new Set<string>();
    for (const candidate of parsed.slice(0, 1000)) {
      try {
        const profile = sanitizeProfile(candidate);
        if (!ids.has(profile.id)) { profiles.push(profile); ids.add(profile.id); }
      } catch { /* A malformed record must not discard the remaining valid hosts. */ }
    }
    return profiles;
  } catch { return []; }
}
export function sanitizeProfile(value: unknown): HostProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的主机配置。");
  const p = value as Record<string, unknown>;
  const id = profileText(p.id);
  const host = profileText(p.host);
  const port = p.port == null || p.port === "" ? 22 : typeof p.port === "number" || typeof p.port === "string" ? Number(p.port) : NaN;
  if (!id || !host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("无效的主机地址或端口。");
  // Persist an explicit allowlist: never serialize the connection form or secrets.
  return { id, name: profileText(p.name, host), group: profileText(p.group, "默认分组"), host, port,
    username: profileText(p.username, "root"), authMethod: p.authMethod === "key" || p.authMethod === "agent" ? p.authMethod : "password", keyPath: profileText(p.keyPath) };
}
export function saveHostProfiles(profiles: HostProfile[]) {
  localStorage.setItem(PROFILE_KEY, JSON.stringify(profiles.map(sanitizeProfile)));
}
export function remoteJoin(parent: string, name: string): string {
  if (!name || name === "." || name === ".." || /[\\/\0]/.test(name)) throw new Error("请输入有效的文件名，不能包含斜杠。");
  return `${parent.replace(/\/$/, "")}/${name}`;
}
export function remoteParent(path: string): string {
  const parts = path.split("/").filter(Boolean); parts.pop(); return `/${parts.join("/")}`;
}
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}
export function base64ToBytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0));
}
export const remoteInvoke = <T>(command: string, args: Record<string, unknown> = {}) => invoke<T>(`milierx_${command}`, args);
