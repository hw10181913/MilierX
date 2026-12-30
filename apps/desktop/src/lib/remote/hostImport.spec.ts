import { describe, expect, it } from "vitest";
import { maxImportBytes, parseHostImport, planHostImport, readHostImportFile } from "./hostImport";

describe("terminal session imports", () => {
  it("keeps supported XTerminal passwords separate from profiles and excludes scripts and private keys", () => {
    const input = [
      '# XTerminal',
      'host=dev.example.test port=2222 user=operator authType=privateKey title="Dev Server" password="secret" privateKey="C:\\test\\key" initScript="ignored"',
      'qa@[2001:db8::5]:2223 | | secret | 测试机 | 备注',
      '[2001:db8::6]:2224 | qa | | IPv6',
      'host=bad.example.test port=0 protocol=ssh',
      'host=bad.example.test protocol=tunnel',
    ].join("\n");
    const { profiles, sshPasswords, skipped } = parseHostImport(input, "xterminal", "ssh", "运维");
    expect(skipped).toBe(2);
    expect(profiles).toMatchObject([
      { host: "dev.example.test", port: 2222, username: "operator", name: "Dev Server", group: "运维", authMethod: "key", keyPath: "" },
      { host: "2001:db8::5", port: 2223, username: "qa", name: "测试机" },
      { host: "2001:db8::6", port: 2224, username: "qa", name: "IPv6" },
    ]);
    expect(JSON.stringify(profiles)).not.toMatch(/secret|initScript|privateKey|\\\\test/);
    expect([...sshPasswords]).toEqual([[profiles[1]!.id, "secret"]]);
    expect(parseHostImport("[2001:db8::6]:2224 | qa", "xterminal", "ssh", "运维").profiles[0]?.port).toBe(2224);
  });

  it("supports JSON envelopes, protocol defaults and group-local duplicate detection", () => {
    const input = JSON.stringify({ connections: [
      { address: "viewer.example.test", protocol: "vnc", title: "Console" },
      { host: "VIEWER.example.test", protocol: "VNC", title: "Duplicate" },
      { host: "desktop.example.test:3391", title: "Desk" },
      { host: "desktop.example.test", port: "mismatch" },
    ] });
    const parsed = parseHostImport(input, "xterminal", "rdp", "团队");
    expect(parsed.skipped).toBe(1);
    expect(planHostImport([], parsed, true).additions).toMatchObject([
      { host: "viewer.example.test", protocol: "vnc", port: 5900 },
      { host: "desktop.example.test", protocol: "rdp", port: 3391 },
    ]);
    expect(planHostImport(parsed.profiles, parsed, true).additions).toHaveLength(0);
    expect(planHostImport([{ ...parsed.profiles[0]!, group: "其他" }], parsed, true).additions).toHaveLength(2);
  });

  it("supplements a matching existing SSH profile and preserves quoted passwords verbatim", () => {
    const parsed = parseHostImport([
      'host=server.example.test user=operator authType=password password="  demo \\"pw\\"  "',
      'host=SERVER.example.test user=operator password=duplicate',
    ].join("\n"), "xterminal", "ssh", "团队");
    const existing = { ...parsed.profiles[0]!, id: "existing-profile" };
    const plan = planHostImport([existing], parsed, true);
    expect(plan.additions).toHaveLength(0);
    expect([...plan.passwords]).toEqual([[existing.id, { profile: existing, password: '  demo "pw"  ' }]]);
    expect(planHostImport([existing], parsed, false).passwords.size).toBe(0);
    expect(planHostImport([{ ...existing, authMethod: "agent" }], parsed, true).passwords.size).toBe(0);
    const other = parseHostImport('[{"host":"server.example.test","pass":"demo","protocol":"rdp"}]', "xterminal", "ssh", "团队");
    expect(other.sshPasswords.size).toBe(0);
    const json = parseHostImport('[{"host":"server.example.test","pass":" demo "}]', "xterminal", "ssh", "团队");
    expect([...json.sshPasswords.values()]).toEqual([" demo "]);
  });

  it("reads Xshell and BOM-encoded Windows Remote Desktop files", async () => {
    const xshell = '[CONNECTION]\r\nHost=ops.example.test\r\nPort=2301\r\nProtocol=SSH\r\n[CONNECTION:AUTHENTICATION]\r\nUserName=operator\r\nPassword=ignored';
    expect(parseHostImport(xshell, "xshell", "ssh", "团队", "运维机.xsh").profiles).toMatchObject([
      { host: "ops.example.test", port: 2301, username: "operator", name: "运维机" },
    ]);
    const rdp = "full address:s:[2001:db8::3]:3390\r\npassword 51:b:ignored";
    const utf16 = Uint8Array.from([0xff, 0xfe, ...Array.from(rdp).flatMap((char) => [char.charCodeAt(0), 0])]);
    const source = { size: utf16.byteLength, arrayBuffer: async () => utf16.buffer } as File;
    expect(parseHostImport(await readHostImportFile(source), "rdp", "ssh", "团队", "远程桌面.rdp").profiles).toMatchObject([
      { host: "2001:db8::3", protocol: "rdp", port: 3390, name: "远程桌面" },
    ]);
    expect(parseHostImport("[CONNECTION]\nProtocol=SERIAL\nHost=example.test", "xshell", "ssh", "团队").skipped).toBe(1);
  });

  it("rejects broken JSON and oversized content", () => {
    expect(() => parseHostImport('[{"host":', "xterminal", "ssh", "团队")).toThrow("JSON 格式有误");
    expect(() => parseHostImport("a".repeat(maxImportBytes + 1), "xterminal", "ssh", "团队")).toThrow("1 MB");
  });

  it.each([
    ["operator", "OFFICE\\operator"], ["LAB\\operator", "LAB\\operator"], ["user@example.test", "user@example.test"], ["", ""],
  ])("preserves RDP login %s and ignores saved credentials and unrelated fields", (user, expected) => {
    const input = ["full address:s:desktop.example.test", "domain:s:OFFICE", "username:s:" + user, "password 51:b:ignored", "gatewayusername:s:ignored"].join("\r\n");
    const result = parseHostImport(input, "rdp", "ssh", "团队");
    expect(result.profiles).toMatchObject([{ protocol: "rdp", username: expected, authMethod: "password", keyPath: "" }]);
    expect(result.sshPasswords.size).toBe(0);
    expect(JSON.stringify(result.profiles)).not.toContain("ignored");
  });

  it("keeps different VNC logins separately without treating their passwords as SSH passwords", () => {
    const input = JSON.stringify(["alice", "bob", "alice", ""].map(username => ({ host: "viewer.example.test", username, protocol: "vnc", password: "ignored" })));
    const result = parseHostImport(input, "xterminal", "ssh", "团队");
    const plan = planHostImport([], result, true);
    expect(plan.additions.map(profile => profile.username)).toEqual(["alice", "bob", ""]);
    expect(plan.passwords.size).toBe(0);
    expect(JSON.stringify(result.profiles)).not.toContain("ignored");
  });
});
