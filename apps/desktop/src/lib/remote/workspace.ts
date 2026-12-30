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
export const sshEnvironments = ["dev", "stg", "prod"] as const;
export const sshTerminalTypes = ["xterm-256color", "xterm", "screen-256color", "vt100", "linux"] as const;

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
  environment?: typeof sshEnvironments[number];
  note?: string;
  connectTimeoutMs?: number;
  keepaliveIntervalMs?: number;
  terminalType?: typeof sshTerminalTypes[number];
  monitorOnConnect?: boolean;
  newSession?: boolean;
  sftpPath?: string;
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
  // Non-SSH port checks and Telnet sessions need only the endpoint. Desktop
  // logins use their own protocol-specific connection command.
  if (profile?.protocol && profile.protocol !== "ssh") return { host: profile.host, port: profile.port };
  return {
    host: profile?.host, port: profile?.port, username: profile?.username,
    authMethod: profile?.authMethod, keyPath: profile?.keyPath, password, passphrase,
    savedProfileId: useSaved ? profile?.id : undefined,
    ...(profile?.connectTimeoutMs !== undefined && { connectTimeoutMs: profile.connectTimeoutMs }),
    ...(profile?.keepaliveIntervalMs !== undefined && { keepaliveIntervalMs: profile.keepaliveIntervalMs }),
    ...(profile?.terminalType !== undefined && { terminalType: profile.terminalType }),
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
  mode?: number | null;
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
        const profile = parseProfile(candidate, true);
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
  return parseProfile(value, false);
}
function parseProfile(value: unknown, recoverStoredOptions: boolean): HostProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的主机配置。");
  const p = value as Record<string, unknown>;
  const id = profileText(p.id);
  const host = profileText(p.host);
  const protocol = p.protocol ?? "ssh";
  if (typeof protocol !== "string" || !Object.prototype.hasOwnProperty.call(hostProtocols, protocol)) throw new Error("不支持的连接协议。");
  const selected = protocol as HostProtocol;
  const port = p.port == null || p.port === "" ? hostProtocols[selected].port : typeof p.port === "number" || typeof p.port === "string" ? Number(p.port) : NaN;
  if (!id || !host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("无效的主机地址或端口。");
  // Reject invalid edits before saving. When reading old data, recover valid fields independently.
  function invalid(message: string) {
    if (!recoverStoredOptions) throw new Error(message);
  }
  // Persist an explicit allowlist: never serialize the connection form or secrets.
  const profile: HostProfile = {
    id, name: profileText(p.name, host), group: profileText(p.group, DEFAULT_HOST_GROUP), host, port,
    username: "", authMethod: "none", keyPath: "",
  };
  if (p.note !== undefined) {
    const note = typeof p.note === "string" ? p.note.replace(/\r\n?/g, "\n") : null;
    if (note === null || note.length > 1000 || /\p{Cc}/u.test(note.replace(/[\t\n]/g, ""))) invalid("主机备注最多 1000 个字符，不能包含特殊控制字符。");
    else if (note.trim()) profile.note = note;
  }
  if (selected !== "ssh") {
    profile.protocol = selected;
    if (selected === "rdp" || selected === "vnc") {
      profile.username = profileText(p.username);
      profile.authMethod = "password";
    }
    return profile;
  }
  profile.username = profileText(p.username, "root");
  profile.authMethod = hostAuthMethod(p.authMethod);
  profile.keyPath = profileText(p.keyPath);
  if (p.environment !== undefined && p.environment !== "") {
    const environment = sshEnvironments.find(value => value === p.environment);
    if (environment) profile.environment = environment;
    else invalid("请选择有效的环境标签。");
  }
  if (p.terminalType !== undefined && p.terminalType !== "") {
    const terminalType = sshTerminalTypes.find(value => value === p.terminalType);
    if (terminalType) profile.terminalType = terminalType;
    else invalid("请选择有效的终端类型。");
  }
  if (p.sftpPath !== undefined && p.sftpPath !== "" && p.sftpPath !== ".") {
    if (typeof p.sftpPath === "string" && p.sftpPath.startsWith("/") && p.sftpPath.length <= 4096 && !/\p{Cc}/u.test(p.sftpPath)) profile.sftpPath = p.sftpPath;
    else invalid("SFTP 默认路径应为以 / 开头的绝对路径，留空使用主目录。");
  }
  const { connectTimeoutMs, keepaliveIntervalMs } = p;
  if (connectTimeoutMs !== undefined && connectTimeoutMs !== "") {
    if (typeof connectTimeoutMs === "number" && Number.isInteger(connectTimeoutMs) && connectTimeoutMs >= 1000 && connectTimeoutMs <= 120000) profile.connectTimeoutMs = connectTimeoutMs;
    else invalid("连接超时应为 1000–120000 毫秒的整数。");
  }
  if (keepaliveIntervalMs !== undefined && keepaliveIntervalMs !== "") {
    if (keepaliveIntervalMs === 0 || (typeof keepaliveIntervalMs === "number" && Number.isInteger(keepaliveIntervalMs) && keepaliveIntervalMs >= 1000 && keepaliveIntervalMs <= 300000)) profile.keepaliveIntervalMs = keepaliveIntervalMs;
    else invalid("保活间隔应为 1000–300000 毫秒的整数，填 0 关闭。");
  }
  for (const key of ["monitorOnConnect", "newSession"] as const) {
    if (p[key] === true) profile[key] = true;
    else if (p[key] !== undefined && p[key] !== false) invalid("请选择有效的会话设置。");
  }
  return profile;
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

function withoutLocalSettings({ note: _note, monitorOnConnect: _monitor, ...host }: HostProfile): HostProfile {
  return { ...host, keyPath: "" };
}
export function hostWorkspaceForSync(): HostWorkspace {
  const profiles = readHostProfiles().map(withoutLocalSettings);
  return { profiles, groups: readHostGroups(profiles) };
}

export function restoreSyncedHostWorkspace(value: HostWorkspace) {
  const local = readHostProfiles();
  const profiles = new Map(local.map((host) => [host.id, host]));
  for (const raw of value.profiles.slice(0, 1000)) {
    try {
      const host = withoutLocalSettings(sanitizeProfile(raw));
      const existing = profiles.get(host.id);
      if (existing && existing.host === host.host && existing.port === host.port && existing.username === host.username
          && existing.authMethod === host.authMethod && existing.protocol === host.protocol) {
        host.keyPath = existing.keyPath;
        if (existing.note) host.note = existing.note;
        if (existing.monitorOnConnect) host.monitorOnConnect = true;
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
  const { protocol } = profile;
  const desktop = protocol === "rdp" || protocol === "vnc";
  return {
    profileId: profile.id,
    host: profile.host.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase()),
    port: Number(profile.port),
    username: profile.username.trim(),
    authMethod: desktop ? protocol : profile.authMethod,
    keyPath: !desktop && usesKey(profile.authMethod) ? profile.keyPath.trim() : "",
  };
}
