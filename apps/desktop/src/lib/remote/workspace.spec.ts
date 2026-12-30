// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { addHostGroup, base64ToBytes, bytesToBase64, credentialScope, DEFAULT_HOST_GROUP, deleteHostGroup, hostWorkspaceForSync, readHostGroups, readHostProfiles, remoteJoin, remoteParent, renameHostGroup, restoreSyncedHostWorkspace, sanitizeProfile, saveHostProfiles, saveHostWorkspace, terminalConnectionFields } from "./workspace";

const key = "milierx.host-profiles.v1";
const profile = { id: "host-one", host: "dev.example.test", name: "开发机", group: "开发", port: 22, username: "tester", authMethod: "password" as const, keyPath: "" };
beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("MilierX host metadata storage", () => {
  it("syncs host metadata and preserves device key paths only for the same local SSH identity", () => {
    const local = { ...profile, authMethod: "key" as const, keyPath: "C:/keys/local" };
    saveHostProfiles([local, { ...local, id: "other-local", port: 2222 }]);
    expect(hostWorkspaceForSync().profiles.every((host) => host.keyPath === "")).toBe(true);
    restoreSyncedHostWorkspace({
      profiles: [
        { ...local, name: "已改名", keyPath: "remote-key" },
        { ...local, id: "new-cloud", keyPath: "remote-key" },
      ],
      groups: [{ name: "云端分组", collapsed: true }],
    });
    expect(readHostProfiles()).toEqual([
      { ...local, name: "已改名" },
      { ...local, id: "other-local", port: 2222 },
      { ...local, id: "new-cloud", keyPath: "" },
    ]);
    expect(readHostGroups()).toContainEqual({ name: "云端分组", collapsed: true });
  });

  it("writes only connection metadata even when the form contains secrets or nested credentials", () => {
    const form = { ...profile, password: "do-not-store", passphrase: "private-key-secret", token: "secret-token", connection_secrets: { password: "nested-secret" }, profile: { password: "another-secret" } };
    saveHostProfiles([form]);
    const stored = localStorage.getItem(key)!;
    expect(JSON.parse(stored)).toEqual([profile]);
    expect(stored).not.toMatch(/do-not-store|private-key-secret|secret-token|nested-secret|another-secret/);
  });

  it("preserves valid hosts when unrelated stored records are corrupt", () => {
    localStorage.setItem(key, JSON.stringify([null, false, "host", [], { ...profile, id: "" }, { ...profile, id: "bad-port", port: 65536 }, profile, { ...profile, id: "host-two", port: "2222", name: { password: "unexpected" }, group: [1], username: 42 }]));
    expect(readHostProfiles()).toEqual([profile, { ...profile, id: "host-two", port: 2222, name: profile.host, group: "默认分组", username: "root" }]);
  });

  it("removes duplicate identities and strips secrets while reading older metadata", () => {
    localStorage.setItem(
      key,
      JSON.stringify([
        { ...profile, password: "legacy-secret" },
        { ...profile, name: "duplicate" },
      ]),
    );
    expect(readHostProfiles()).toEqual([profile]);
    expect(Object.keys(readHostProfiles()[0]!)).not.toContain("password");
  });

  it("falls back safely for broken JSON or blocked local storage", () => {
    localStorage.setItem(key, "{broken json");
    expect(readHostProfiles()).toEqual([]);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(readHostProfiles()).toEqual([]);
  });

  it.each([0, -1, 65536, 1.2, Infinity, true, {}, "invalid"])("rejects invalid persisted port %s", (port) => {
    expect(() => sanitizeProfile({ ...profile, port })).toThrow();
  });

  it("rejects control characters in identity or destination before persisting", () => {
    expect(() => sanitizeProfile({ ...profile, host: "dev\0.example.test" })).toThrow();
    expect(() => sanitizeProfile({ ...profile, id: "host\nother" })).toThrow();
    expect(localStorage.getItem(key)).toBeNull();
  });

  it("does not replace existing metadata when a save contains invalid destinations", () => {
    saveHostProfiles([profile]);
    expect(() => saveHostProfiles([{ ...profile, port: 70000 }])).toThrow();
    expect(readHostProfiles()).toEqual([profile]);
  });
});

describe("remote desktop identities", () => {
  it.each(["rdp", "vnc"] as const)("keeps the %s username and scopes stored passwords by protocol", protocol => {
    const form = { ...profile, protocol, username: "  OFFICE\\operator  ", authMethod: "key" as const,
      keyPath: "private-key-path", password: "entered-secret", passphrase: "key-secret", credentials: { password: "nested-secret" } };
    saveHostWorkspace({ profiles: [form], groups: [] });
    const expected = { ...profile, protocol, username: "OFFICE\\operator" };
    expect(readHostProfiles()).toEqual([expected]);
    expect(hostWorkspaceForSync().profiles).toEqual([expected]);
    expect(localStorage.getItem("milierx.host-workspace.v2")).not.toMatch(/secret|private-key-path/);
    expect(credentialScope(form)).toEqual({ ...credentialScope(profile), authMethod: protocol, username: expected.username, keyPath: "" });
    expect(credentialScope(expected)).not.toEqual(credentialScope({ ...expected, protocol: "ssh" }));
  });

  it.each(["rdp", "vnc"] as const)("opens a legacy %s profile without inventing a login", protocol => {
    localStorage.setItem(key, JSON.stringify([{ ...profile, protocol, authMethod: "none", username: "" }]));
    expect(readHostProfiles()).toEqual([{ ...profile, protocol, username: "" }]);
  });

  it.each(["rdp", "vnc", "telnet"] as const)("passes only the endpoint to the %s port test", protocol => {
    const form = { ...profile, protocol, keyPath: "private-key-path", note: "仅保存在本机" };
    expect(terminalConnectionFields(form, "secret", "phrase", true)).toStrictEqual({ host: profile.host, port: profile.port });
    if (protocol === "telnet") expect(sanitizeProfile(form)).toMatchObject({ username: "", keyPath: "", authMethod: "none" });
  });
});

describe("local host notes", () => {
  it.each(["rdp", "vnc", "telnet"] as const)("keeps %s notes on the device and restores them only for the same endpoint", protocol => {
    const host = sanitizeProfile({ ...profile, protocol });
    saveHostWorkspace({ profiles: [{ ...host, note: "机房一\r\n维护时间" }], groups: [] });
    const local = { ...host, note: "机房一\n维护时间" };
    expect(readHostProfiles()).toStrictEqual([local]);
    expect(credentialScope(local)).toStrictEqual(credentialScope(host));
    expect(hostWorkspaceForSync().profiles).toStrictEqual([host]);
    restoreSyncedHostWorkspace({ profiles: [{ ...host, name: "新名称", note: "云端备注" }], groups: [] });
    expect(readHostProfiles()).toStrictEqual([{ ...local, name: "新名称" }]);
    const other = protocol === "telnet" ? { ...host, port: 2323 } : { ...host, username: "another" };
    restoreSyncedHostWorkspace({ profiles: [{ ...other, note: "云端备注" }], groups: [] });
    expect(readHostProfiles()).toStrictEqual([other]);
  });

  it.each(["rdp", "vnc", "telnet"] as const)("clears blank %s notes and recovers hosts with malformed stored notes", protocol => {
    const host = sanitizeProfile({ ...profile, protocol });
    saveHostProfiles([{ ...host, note: "维护时间" }]);
    expect(() => saveHostProfiles([{ ...host, note: "bad\0note" }])).toThrow("主机备注");
    expect(readHostProfiles()[0]?.note).toBe("维护时间");
    saveHostProfiles([{ ...host, note: "   \n" }]);
    expect(readHostProfiles()).toStrictEqual([host]);
    localStorage.setItem(key, JSON.stringify([{ ...host, note: { password: "invalid" } }]));
    expect(readHostProfiles()).toStrictEqual([host]);
  });
});

describe("SSH connection preferences", () => {
  const transport = { connectTimeoutMs: 120000, keepaliveIntervalMs: 0, terminalType: "screen-256color" as const };
  const advanced = { ...profile, ...transport, environment: "prod" as const, note: "第一行\n第二行", monitorOnConnect: true, newSession: true, sftpPath: "/目录/with space" };

  it("round-trips SSH settings and passes only the transport fields to both connection commands", () => {
    saveHostWorkspace({ profiles: [advanced], groups: [] });
    const [saved] = readHostProfiles();
    expect(saved).toEqual(advanced);
    expect(credentialScope(saved!)).toEqual(credentialScope(profile));
    expect(terminalConnectionFields(saved)).toStrictEqual({ ...terminalConnectionFields(profile), ...transport });
    expect(sanitizeProfile({ ...advanced, keepaliveIntervalMs: 1000, connectTimeoutMs: 1000 })).toMatchObject({ keepaliveIntervalMs: 1000, connectTimeoutMs: 1000 });
    expect(sanitizeProfile({ ...advanced, keepaliveIntervalMs: 300000 }).keepaliveIntervalMs).toBe(300000);
  });

  it("retains implicit SSH defaults on existing and cleared profiles", () => {
    expect(sanitizeProfile({ ...profile, note: "", environment: "", newSession: false, monitorOnConnect: false, terminalType: "", sftpPath: ".", connectTimeoutMs: "", keepaliveIntervalMs: "" })).toStrictEqual(profile);
    expect(sanitizeProfile({ ...profile, note: "一\r\n二", sftpPath: "/" })).toStrictEqual({ ...profile, note: "一\n二", sftpPath: "/" });
    expect(terminalConnectionFields(profile)).not.toHaveProperty("connectTimeoutMs");
    expect(terminalConnectionFields()).not.toHaveProperty("terminalType");
  });

  it.each(["telnet", "rdp", "vnc"] as const)("drops all SSH-specific settings when switching to %s", protocol => {
    const other = { ...advanced, protocol };
    expect(sanitizeProfile(other)).toStrictEqual({ ...sanitizeProfile({ ...profile, protocol }), note: advanced.note });
    expect(terminalConnectionFields(other)).not.toHaveProperty("keepaliveIntervalMs");
    expect(terminalConnectionFields(other)).not.toHaveProperty("connectTimeoutMs");
    expect(terminalConnectionFields(other)).not.toHaveProperty("terminalType");
  });

  it.each([
    { environment: "unknown" }, { note: "a".repeat(1001) }, { note: "bad\0note" }, { note: { password: "secret" } },
    { connectTimeoutMs: 999 }, { connectTimeoutMs: 120001 }, { connectTimeoutMs: 2000.5 },
    { keepaliveIntervalMs: -1 }, { keepaliveIntervalMs: 1 }, { keepaliveIntervalMs: 300001 }, { keepaliveIntervalMs: false },
    { terminalType: "xterm\n" }, { sftpPath: "relative/path" }, { sftpPath: "/x\0" },
    { monitorOnConnect: "true" }, { newSession: 1 },
  ])("rejects invalid SSH form values but recovers the other settings in damaged storage ($#)", invalid => {
    const candidate = { ...profile, sftpPath: "/valid", environment: "dev", ...invalid };
    expect(() => sanitizeProfile(candidate)).toThrow();
    localStorage.setItem(key, JSON.stringify([candidate]));
    const [saved] = readHostProfiles();
    expect(saved).toMatchObject(profile);
    expect(saved).not.toHaveProperty(Object.keys(invalid)[0]!);
    if (!("sftpPath" in invalid)) expect(saved!.sftpPath).toBe("/valid");
    if (!("environment" in invalid)) expect(saved!.environment).toBe("dev");
  });

  it("keeps notes and monitoring consent local to the same identity on sync and restore", () => {
    saveHostProfiles([advanced]);
    const [synced] = hostWorkspaceForSync().profiles;
    expect(synced).not.toHaveProperty("note");
    expect(synced).not.toHaveProperty("monitorOnConnect");
    expect(synced).toMatchObject({ ...transport, environment: "prod" });
    restoreSyncedHostWorkspace({ profiles: [{ ...synced!, name: "云端改名", note: "忽略", monitorOnConnect: false }], groups: [] });
    expect(readHostProfiles()).toEqual([{ ...advanced, name: "云端改名" }]);
    restoreSyncedHostWorkspace({ profiles: [{ ...advanced, port: 2222 }, { ...advanced, id: "other" }], groups: [] });
    expect(readHostProfiles()).toEqual([{ ...synced, port: 2222 }, { ...synced, id: "other" }]);
  });
});

describe("persistent host groups", () => {
  it("migrates legacy hosts and discovers their existing groups without rewriting secrets", () => {
    localStorage.setItem(
      key,
      JSON.stringify([
        { ...profile, password: "legacy-secret" },
        { ...profile, id: "default", group: "" },
      ]),
    );
    expect(readHostGroups()).toEqual([
      { name: DEFAULT_HOST_GROUP, collapsed: false },
      { name: "开发", collapsed: false },
    ]);
    const workspace = { profiles: readHostProfiles(), groups: readHostGroups() };
    saveHostWorkspace(workspace);
    expect(readHostProfiles()).toEqual([profile, { ...profile, id: "default", group: DEFAULT_HOST_GROUP }]);
    expect(localStorage.getItem("milierx.host-workspace.v2")).not.toContain("legacy-secret");
  });

  it("keeps empty groups and collapse preferences after storage reload", () => {
    const workspace = addHostGroup({ profiles: [], groups: [] }, "生产环境");
    saveHostWorkspace({ ...workspace, groups: workspace.groups.map((group) => ({ ...group, collapsed: true })) });
    expect(readHostGroups()).toEqual([
      { name: DEFAULT_HOST_GROUP, collapsed: true },
      { name: "生产环境", collapsed: true },
    ]);
    expect(readHostProfiles()).toEqual([]);
  });

  it("preserves valid groups when one stored group record is corrupt", () => {
    localStorage.setItem("milierx.host-workspace.v2", JSON.stringify({ version: 2, profiles: [profile], groups: [null, 7, { name: "", collapsed: true }, { name: "空分组", collapsed: true }] }));
    expect(readHostGroups()).toEqual([
      { name: DEFAULT_HOST_GROUP, collapsed: false },
      { name: "空分组", collapsed: true },
      { name: "开发", collapsed: false },
    ]);
  });

  it("renames a group together with all of its hosts and preserves collapsed state", () => {
    const workspace = renameHostGroup({ profiles: [profile], groups: [{ name: "开发", collapsed: true }] }, "开发", "测试环境");
    saveHostWorkspace(workspace);
    expect(readHostProfiles()[0]?.group).toBe("测试环境");
    expect(readHostGroups()).toContainEqual({ name: "测试环境", collapsed: true });
    expect(readHostGroups().some((group) => group.name === "开发")).toBe(false);
  });

  it("deleting a group moves hosts to the default group without removing metadata", () => {
    saveHostWorkspace(deleteHostGroup({ profiles: [profile], groups: [{ name: "开发", collapsed: false }] }, "开发"));
    expect(readHostProfiles()).toEqual([{ ...profile, group: DEFAULT_HOST_GROUP }]);
    expect(readHostGroups()).toEqual([{ name: DEFAULT_HOST_GROUP, collapsed: false }]);
  });

  it("rejects duplicate, reserved and invalid group operations", () => {
    const workspace = { profiles: [profile], groups: [{ name: "开发", collapsed: false }] };
    expect(() => addHostGroup(workspace, " 开发 ")).toThrow("同名");
    expect(() => addHostGroup(workspace, " ")).toThrow();
    expect(() => addHostGroup(workspace, "坏\n分组")).toThrow();
    expect(() => renameHostGroup(workspace, "开发", DEFAULT_HOST_GROUP)).toThrow("同名");
    expect(() => renameHostGroup(workspace, DEFAULT_HOST_GROUP, "新名字")).toThrow("默认");
    expect(() => deleteHostGroup(workspace, DEFAULT_HOST_GROUP)).toThrow("默认");
    expect(workspace.profiles[0]?.group).toBe("开发");
  });

  it("keeps a group rename atomic when storage rejects the write", () => {
    saveHostWorkspace({ profiles: [profile], groups: [{ name: "开发", collapsed: false }] });
    const next = renameHostGroup({ profiles: readHostProfiles(), groups: readHostGroups() }, "开发", "生产");
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    expect(() => saveHostWorkspace(next)).toThrow();
    expect(readHostProfiles()[0]?.group).toBe("开发");
    expect(readHostGroups().some((group) => group.name === "生产")).toBe(false);
  });

  it("keeps legacy saveHostProfiles callers synchronized after migration", () => {
    saveHostWorkspace({ profiles: [profile], groups: [{ name: "空分组", collapsed: true }] });
    saveHostProfiles([{ ...profile, name: "新名称", password: "do-not-store" } as typeof profile]);
    expect(readHostProfiles()[0]?.name).toBe("新名称");
    expect(readHostGroups()).toContainEqual({ name: "空分组", collapsed: true });
    expect(localStorage.getItem("milierx.host-workspace.v2")).not.toContain("do-not-store");
  });
});

describe("SFTP paths", () => {
  it("preserves Unicode file names and handles the remote root", () => {
    expect(remoteJoin("/", "中文 数据.csv")).toBe("/中文 数据.csv");
    expect(remoteJoin("/home/test/", "data.csv")).toBe("/home/test/data.csv");
    expect(remoteParent("/home/test/")).toBe("/home");
    expect(remoteParent("/")).toBe("/");
  });
  it.each(["", ".", "..", "../etc", "nested/name", "nested\\name", "bad\0name"])("rejects file name that escapes the selected entry: %s", (name) => {
    expect(() => remoteJoin("/home/test", name)).toThrow();
  });
});

describe("terminal byte transport", () => {
  it("preserves every byte including NUL and ANSI bytes", () => {
    const bytes = Uint8Array.from({ length: 65536 }, (_, index) => index % 256);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
    expect(base64ToBytes(bytesToBase64(new Uint8Array()))).toEqual(new Uint8Array());
  });
  it("keeps a UTF-8 character split across output events intact", () => {
    const bytes = new TextEncoder().encode("终端\x1b[31m中文\x1b[0m");
    const decoder = new TextDecoder();
    const first = decoder.decode(base64ToBytes(bytesToBase64(bytes.subarray(0, 2))), { stream: true });
    const second = decoder.decode(base64ToBytes(bytesToBase64(bytes.subarray(2))));
    expect(first + second).toBe("终端\x1b[31m中文\x1b[0m");
  });
});
