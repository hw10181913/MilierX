import { invoke } from "@tauri-apps/api/core";

export const sshAuthMethods = ["password", "key", "key+password", "agent", "keyboard-interactive", "none"] as const;
export type HostAuthMethod = typeof sshAuthMethods[number];
export function hostAuthMethod(value: unknown): HostAuthMethod {
  return sshAuthMethods.find((method) => method === value) ?? "password";
}
export const usesPassword = (method: HostAuthMethod) => method === "password" || method === "key+password";
export const usesKey = (method: HostAuthMethod) => method === "key" || method === "key+password";

export const hostProtocols = {
  ssh: { label: "SSH", port: 22 },
  rdp: { label: "RDP", port: 3389 },
  telnet: { label: "Telnet", port: 23 },
  vnc: { label: "VNC", port: 5900 },
} as const;
export type HostProtocol = keyof typeof hostProtocols;
export type TerminalKind = "local" | "ssh" | "telnet";

export interface HostProfile {
  id: string;
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  authMethod: HostAuthMethod;
  keyPath: string;
  protocol?: HostProtocol;
}
export interface HostGroup {
  name: string;
  collapsed: boolean;
}
export interface HostWorkspace {
  profiles: HostProfile[];
  groups: HostGroup[];
}
export const DEFAULT_HOST_GROUP = "默认分组";

export function terminalConnectionFields(profile?: HostProfile, password = "", passphrase = "", useSaved = false) {
  return {
    host: profile?.host, port: profile?.port, username: profile?.username,
    authMethod: profile?.authMethod, keyPath: profile?.keyPath, password, passphrase,
    savedProfileId: useSaved ? profile?.id : undefined,
  };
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
export interface DirectoryListing {
  path: string;
  entries: RemoteEntry[];
}
export interface TransferEvent {
  sessionId: string;
  transferId: string;
  transferred: number;
  total: number;
  state: "running" | "completed" | "canceled" | "failed";
  message?: string;
}
const PROFILE_KEY = "milierx.host-profiles.v1";
const WORKSPACE_KEY = "milierx.host-workspace.v2";
export const HOST_WORKSPACE_RESTORED = "milierx:host-workspace-restored";
function profileText(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() || fallback : fallback;
}
export function readHostProfiles(): HostProfile[] {
  try {
    const workspace = localStorage.getItem(WORKSPACE_KEY);
    const stored = workspace ? (JSON.parse(workspace) as { profiles?: unknown }) : undefined;
    const parsed: unknown = stored?.profiles ?? JSON.parse(localStorage.getItem(PROFILE_KEY) || "[]");
    if (!Array.isArray(parsed)) return [];
    const profiles: HostProfile[] = [];
    const ids = new Set<string>();
    for (const candidate of parsed.slice(0, 1000)) {
      try {
        const profile = sanitizeProfile(candidate);
        if (!ids.has(profile.id)) {
          profiles.push(profile);
          ids.add(profile.id);
        }
      } catch {
        /* A malformed record must not discard the remaining valid hosts. */
      }
    }
    return profiles;
  } catch {
    return [];
  }
}
export function sanitizeProfile(value: unknown): HostProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的主机配置。");
  const p = value as Record<string, unknown>;
  const id = profileText(p.id);
  const host = profileText(p.host);
  const protocol = p.protocol ?? "ssh";
  if (typeof protocol !== "string" || !Object.prototype.hasOwnProperty.call(hostProtocols, protocol)) throw new Error("不支持的连接协议。");
  const selected = protocol as HostProtocol;
  const port = p.port == null || p.port === "" ? hostProtocols[selected].port : typeof p.port === "number" || typeof p.port === "string" ? Number(p.port) : NaN;
  if (!id || !host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("无效的主机地址或端口。");
  // Persist an explicit allowlist: never serialize the connection form or secrets.
  if (selected !== "ssh") {
    return { id, name: profileText(p.name, host), group: profileText(p.group, DEFAULT_HOST_GROUP), host, port, protocol: selected, username: "", authMethod: "none", keyPath: "" };
  }
  return { id, name: profileText(p.name, host), group: profileText(p.group, "默认分组"), host, port, username: profileText(p.username, "root"), authMethod: hostAuthMethod(p.authMethod), keyPath: profileText(p.keyPath) };
}
export function saveHostProfiles(profiles: HostProfile[]) {
  const clean = profiles.map(sanitizeProfile);
  // Preserve the original storage API for older callers, while keeping an
  // already migrated workspace authoritative and synchronized.
  if (localStorage.getItem(WORKSPACE_KEY)) {
    saveHostWorkspace({ profiles: clean, groups: readHostGroups(clean) });
  } else {
    localStorage.setItem(PROFILE_KEY, JSON.stringify(clean));
  }
}
export function hostGroupName(value: string): string {
  const name = profileText(value);
  if (!name || name.length > 128) throw new Error("分组名称应为 1–128 个字符，不能包含控制字符。");
  return name;
}
export function normalizeHostGroups(groups: readonly HostGroup[], profiles: readonly HostProfile[] = []): HostGroup[] {
  const result: HostGroup[] = [];
  const names = new Set<string>();
  const add = (name: string, collapsed = false) => {
    if (!names.has(name)) {
      result.push({ name, collapsed });
      names.add(name);
    }
  };
  add(DEFAULT_HOST_GROUP, groups.find((group) => group?.name === DEFAULT_HOST_GROUP)?.collapsed === true);
  for (const group of groups.slice(0, 1000)) {
    if (!group || typeof group.name !== "string") continue;
    try {
      add(hostGroupName(group.name), group.collapsed === true);
    } catch {
      /* Ignore corrupt group metadata. */
    }
  }
  for (const profile of profiles) add(profile.group || DEFAULT_HOST_GROUP);
  return result;
}
export function readHostGroups(profiles = readHostProfiles()): HostGroup[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(WORKSPACE_KEY) || "null");
    const groups = parsed && typeof parsed === "object" && "groups" in parsed ? (parsed as { groups?: unknown }).groups : undefined;
    return normalizeHostGroups(Array.isArray(groups) ? groups : [], profiles);
  } catch {
    return normalizeHostGroups([], profiles);
  }
}
export function saveHostWorkspace(workspace: HostWorkspace): void {
  const profiles = workspace.profiles.map(sanitizeProfile);
  const groups = normalizeHostGroups(workspace.groups, profiles);
  // One write commits hosts and group changes together. A quota/security
  // failure cannot leave a renamed group and its hosts in different states.
  localStorage.setItem(WORKSPACE_KEY, JSON.stringify({ version: 2, profiles, groups }));
}

export function hostWorkspaceForSync(): HostWorkspace {
  const profiles = readHostProfiles().map((profile) => ({ ...profile, keyPath: "" }));
  return { profiles, groups: readHostGroups(profiles) };
}

export function restoreSyncedHostWorkspace(value: HostWorkspace) {
  const local = readHostProfiles();
  const profiles = new Map(local.map((host) => [host.id, host]));
  for (const raw of value.profiles.slice(0, 1000)) {
    try {
      const host = sanitizeProfile(raw);
      const existing = profiles.get(host.id);
      if (existing && existing.host === host.host && existing.port === host.port && existing.username === host.username
          && existing.authMethod === host.authMethod && existing.protocol === host.protocol) {
        host.keyPath = existing.keyPath;
      } else {
        host.keyPath = "";
      }
      profiles.set(host.id, host);
    } catch {
      // Ignore a malformed remote host without dropping existing entries.
    }
  }
  const knownGroups = readHostGroups(local);
  saveHostWorkspace({ profiles: [...profiles.values()].slice(0, 1000), groups: [...knownGroups, ...value.groups] });
  window.dispatchEvent(new Event(HOST_WORKSPACE_RESTORED));
}
export function addHostGroup(workspace: HostWorkspace, value: string): HostWorkspace {
  const name = hostGroupName(value);
  const groups = normalizeHostGroups(workspace.groups, workspace.profiles);
  if (groups.some((group) => group.name === name)) throw new Error("已存在同名分组。");
  return { profiles: workspace.profiles, groups: [...groups, { name, collapsed: false }] };
}
export function renameHostGroup(workspace: HostWorkspace, previous: string, value: string): HostWorkspace {
  if (previous === DEFAULT_HOST_GROUP) throw new Error("默认分组不能重命名。");
  const name = hostGroupName(value);
  const groups = normalizeHostGroups(workspace.groups, workspace.profiles);
  if (!groups.some((group) => group.name === previous)) throw new Error("该分组已不存在。");
  if (name !== previous && groups.some((group) => group.name === name)) throw new Error("已存在同名分组。");
  return {
    profiles: workspace.profiles.map((profile) => (profile.group === previous ? { ...profile, group: name } : profile)),
    groups: groups.map((group) => (group.name === previous ? { ...group, name } : group)),
  };
}
export function deleteHostGroup(workspace: HostWorkspace, name: string): HostWorkspace {
  if (name === DEFAULT_HOST_GROUP) throw new Error("默认分组不能删除。");
  return {
    profiles: workspace.profiles.map((profile) => (profile.group === name ? { ...profile, group: DEFAULT_HOST_GROUP } : profile)),
    groups: normalizeHostGroups(workspace.groups, workspace.profiles).filter((group) => group.name !== name),
  };
}
export function remoteJoin(parent: string, name: string): string {
  if (!name || name === "." || name === ".." || /[\\/\0]/.test(name)) throw new Error("请输入有效的文件名，不能包含斜杠。");
  return `${parent.replace(/\/$/, "")}/${name}`;
}
export function remoteParent(path: string): string {
  const parts = path.split("/").filter(Boolean);
  parts.pop();
  return `/${parts.join("/")}`;
}
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}
export function base64ToBytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}
export const remoteInvoke = <T>(command: string, args: Record<string, unknown> = {}) => invoke<T>(`milierx_${command}`, args);

export type CredentialStatus = { password: boolean; passphrase: boolean };
export function credentialScope(profile: HostProfile) {
  return {
    profileId: profile.id,
    host: profile.host.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase()),
    port: Number(profile.port),
    username: profile.username.trim(),
    authMethod: profile.authMethod,
    keyPath: usesKey(profile.authMethod) ? profile.keyPath.trim() : "",
  };
}
