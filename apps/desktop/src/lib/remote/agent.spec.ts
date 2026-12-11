import { describe, expect, it } from "vitest";
import { parseRemoteAgentReply, remoteAgentContext, remoteAgentSystemPrompt, sameConnectedRemoteSession, terminalObservation, terminalTextForAi } from "@/lib/remote/agent";
import type { RemoteSessionContext } from "@/lib/remote/context";

const context = { sessionId: "session-a", name: "PowerShell", kind: "local", shell: "powershell", status: "connected", sftpAvailable: false } satisfies RemoteSessionContext;

describe("remote terminal agent protocol", () => {
  it("accepts a whole command action while leaving prose and code blocks non-actionable", () => {
    expect(parseRemoteAgentReply('{"type":"command","command":" Get-Date ","reason":"检查时间"}')).toEqual({ type: "command", command: "Get-Date", reason: "检查时间" });
    expect(parseRemoteAgentReply('```json\n{"type":"command","command":"pwd"}\n```')).toEqual({ type: "command", command: "pwd", reason: "" });
    expect(parseRemoteAgentReply("建议执行：\n```sh\nrm -rf /tmp/demo\n```").type).toBe("answer");
    expect(parseRemoteAgentReply('说明 {"type":"command","command":"pwd"}').type).toBe("answer");
  });

  it.each(["", "\x1b[2Jwhoami", "\x00ls", "echo harmless\rwhoami", "echo \x9b2Jhidden", "echo \x9dtitle", "echo \u202ehidden", "echo \u2066hidden", "a".repeat(16385)])("rejects invalid or hidden terminal input", (command) => {
    expect(() => parseRemoteAgentReply(JSON.stringify({ type: "command", command }))).toThrow();
  });

  it("serializes only selected safe session metadata", () => {
    const profile = { ...context, password: "secret", passphrase: "phrase", keyPath: "C:/private/key", profile: { password: "nested" } };
    const selected = remoteAgentContext(profile);
    expect(selected).toEqual({ name: "PowerShell", kind: "local", shell: "powershell", status: "connected" });
    expect(JSON.stringify(selected)).not.toMatch(/secret|phrase|private|nested|session-a/);
    expect(remoteAgentSystemPrompt(profile)).toContain("powershell");
    expect(remoteAgentContext(null)).toBeNull();
  });

  it("gates a captured command on the exact live connected session", () => {
    expect(sameConnectedRemoteSession(context, "session-a")).toBe(true);
    expect(sameConnectedRemoteSession({ ...context, sessionId: "session-b" }, "session-a")).toBe(false);
    expect(sameConnectedRemoteSession({ ...context, status: "ended" }, "session-a")).toBe(false);
    expect(sameConnectedRemoteSession(null, "session-a")).toBe(false);
  });

  it("bounds observations and explicitly avoids inventing process completion", () => {
    const observation = terminalObservation({ text: "x".repeat(13000), cursor: 1, truncated: true, ended: false });
    expect(observation).toContain("未获取退出码");
    expect(observation).toContain("前文已截断");
    expect(observation.length).toBeLessThan(12200);
    expect(terminalObservation({ text: "", cursor: 1, truncated: false, ended: true })).toContain("终端会话已结束");
  });

  it("turns real PowerShell cursor/color/title controls into readable Unicode observations", () => {
    const raw = "\x1b]0;Administrator: Windows PowerShell\x07\x1b[?25l\x1b[93mPS C:\\验收> \x1b[0mWrite-Output '你好 🌍'\r\n\x1b[?25h你好 🌍\r\n\x1b[32m\t状态: OK\x1b[0m\r\n";
    const snapshot = { text: raw, cursor: 9, truncated: false, ended: false };
    const readable = "PS C:\\验收> Write-Output '你好 🌍'\n你好 🌍\n\t状态: OK\n";
    expect(terminalTextForAi(raw)).toBe(readable);
    expect(terminalObservation(snapshot)).toContain(readable);
    expect(terminalObservation(snapshot)).not.toContain("Administrator: Windows PowerShell");
    expect(snapshot.text).toBe(raw);
  });

  it("strips OSC hyperlinks and C1 controls while preserving their visible text and line boundaries", () => {
    const raw = "\x1b]8;;https://example.test/private-title\x1b\\文档\x1b]8;;\x1b\\\t已连接\x9b?25h\r进度 100%\x07\x00\x7f\n";
    expect(terminalTextForAi(raw)).toBe("文档\t已连接\n进度 100%\n");
    expect(terminalTextForAi("\x1bPgraphics payload\x1b\\实际文本")).toBe("实际文本");
  });
});
