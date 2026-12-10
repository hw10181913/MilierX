// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { base64ToBytes, bytesToBase64, readHostProfiles, remoteJoin, remoteParent, sanitizeProfile, saveHostProfiles } from "./workspace";

const key = "milierx.host-profiles.v1";
const profile = { id: "host-one", host: "dev.example.test", name: "开发机", group: "开发", port: 22, username: "tester", authMethod: "password" as const, keyPath: "" };
beforeEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

describe("MilierX host metadata storage", () => {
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
    localStorage.setItem(key, JSON.stringify([{ ...profile, password: "legacy-secret" }, { ...profile, name: "duplicate" }]));
    expect(readHostProfiles()).toEqual([profile]);
    expect(Object.keys(readHostProfiles()[0]!)).not.toContain("password");
  });

  it("falls back safely for broken JSON or blocked local storage", () => {
    localStorage.setItem(key, "{broken json");
    expect(readHostProfiles()).toEqual([]);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("blocked", "SecurityError"); });
    expect(readHostProfiles()).toEqual([]);
  });

  it.each([0, -1, 65536, 1.2, Infinity, true, {}, "invalid"])("rejects invalid persisted port %s", port => {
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

describe("SFTP paths", () => {
  it("preserves Unicode file names and handles the remote root", () => {
    expect(remoteJoin("/", "中文 数据.csv")).toBe("/中文 数据.csv");
    expect(remoteJoin("/home/test/", "data.csv")).toBe("/home/test/data.csv");
    expect(remoteParent("/home/test/")).toBe("/home");
    expect(remoteParent("/")).toBe("/");
  });
  it.each(["", ".", "..", "../etc", "nested/name", "nested\\name", "bad\0name"])("rejects file name that escapes the selected entry: %s", name => {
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
