import { afterEach, describe, expect, it, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import { observeTerminalDirectory } from "./terminalDirectory";

const terminals: Terminal[] = [];
afterEach(() => terminals.splice(0).forEach(t => t.dispose()));

function session(home?: string, cols = 80) {
  const term = new Terminal({ allowProposedApi: true, cols, rows: 6 });
  terminals.push(term);
  const report = vi.fn();
  const stop = observeTerminalDirectory(term, () => home, report);
  function write(data: string | Uint8Array) {
    return new Promise<void>(resolve => {
      const listener = term.onWriteParsed(() => { listener.dispose(); resolve(); });
      term.write(data);
    });
  }
  return { write, report, stop, paths: () => report.mock.calls.map(([path]) => path) };
}

const root = "[root@server ~]# ";
describe("SSH terminal directory reports with xterm", () => {
  it("follows pwd and confirmed basename changes without jumping on typing or a failed cd", async () => {
    const { write, report, paths } = session();
    await write("Welcome\r\n" + root);
    expect(report).toHaveBeenLastCalledWith(".", true);
    await write("pwd\r\n/root\r\n" + root);
    expect(report).toHaveBeenLastCalledWith("/root", false);
    await write("cd /var/log");
    await write("\r\n");
    expect(paths()).toEqual([".", "/root"]);
    await write("[root@server log]# ");
    await write("cd ..\r\n[root@server var]# ");
    await write("cd /missing\r\n-bash: cd: /missing: No such file or directory\r\n[root@server var]# ");
    await write("echo /opt\r\n/opt\r\n[root@server var]# ");
    expect(paths()).toEqual([".", "/root", "/var/log", "/var"]);
  });

  it("resolves quoted and escaped paths, cd -, tilde, and home-relative directories", async () => {
    const { write, paths } = session("/home/me");
    await write(root);
    await write("cd '中文 目录'\r\n[root@server 中文 目录]# ");
    await write("cd ../a\\ b\r\n[root@server a b]# ");
    await write("cd -\r\n/home/me/中文 目录\r\n[root@server 中文 目录]# ");
    await write("cd ~\r\n" + root);
    await write('cd -- "/opt/test dir"\r\n[root@server test dir]# ');
    await write("cd\r\n" + root);
    expect(paths()).toEqual(["/home/me", "/home/me/中文 目录", "/home/me/a b", "/home/me/中文 目录", "/home/me", "/opt/test dir", "/home/me"]);
  });

  it("uses a full prompt from an alias and resyncs explicit pwd even after manual SFTP navigation", async () => {
    const { write, paths } = session("/home/me");
    await write("\x1b[32mme@host:~/app\x1b[0m$ ");
    await write("jump\r\nme@host:/srv/app$ ");
    await write("pwd -P\r\n/srv/app\r\nme@host:/srv/app$ ");
    await write("ls\r\n/unrelated\r\nme@host:/srv/app$ ");
    await write("cd nope\r\nbash: cd: nope: Permission denied\r\nme@host:/srv/app$ ");
    expect(paths()).toEqual(["/home/me/app", "/srv/app", "/srv/app"]);
  });

  it("resolves multiple relative cd prompts in a single batch, including wrapped commands", async () => {
    const { write, paths } = session(undefined, 21);
    await write(root + "cd /var/log\r\n[root@server log]# cd ..\r\n[root@server var]# ");
    await write("cd -- very-long-directory\r\n[root@server very-long-directory]# ");
    expect(paths()).toEqual(["/var", "/var/very-long-directory"]);
  });

  it("does not resolve a relative cd using a stale base after an unknown directory change", async () => {
    const { write, paths, report } = session("/root");
    await write(root);
    await write("cd /srv/$PROJECT\r\n[root@server test]# ");
    await write("cd log\r\n[root@server log]# ");
    expect(paths()).toEqual(["/root"]);
    await write("pwd\r\n/srv/test/log\r\n[root@server log]# ");
    await write("jump\r\n[root@server app]# cd logs\r\n[root@server logs]# ");
    expect(paths()).toEqual(["/root", "/srv/test/log"]);
    await write("jump\r\nroot@server:/var$ ");
    expect(report).toHaveBeenLastCalledWith("/var", false);
    await write("cd log\r\n[root@server log]# ");
    expect(report).toHaveBeenLastCalledWith("/var/log", false);
  });

  it("pauses for a different prompt host, resumes on return and permits OSC hostname aliases", async () => {
    const { write, paths } = session("/root");
    await write(root);
    await write("ssh bob@another\r\n\x1b]7;file://another/home/bob/desk\x07bob@another:~/desk$ ");
    await write("pwd\r\n/home/bob/desk\r\nbob@another:~/desk$ ");
    await write("cd /tmp\r\n\x1b]1337;CurrentDir=/tmp\x07bob@another:/tmp$ ");
    expect(paths()).toEqual(["/root"]);
    await write("exit\r\nConnection closed.\r\n" + root);
    await write("cd /var\r\n[root@server var]# ");
    await write("\x1b]7;file://192.0.2.1/alias\x07");
    expect(paths()).toEqual(["/root", "/var", "/alias"]);
  });

  it("ignores other commands, mismatched names, shell expansions, and the alternate screen", async () => {
    const { write, paths } = session();
    await write(root);
    await write("cd /etc\r\n[root@server apps]# ");
    await write("cd /home/$USER/log\r\n[root@server log]# ");
    await write("cd /tmp; cd /var\r\n[root@server var]# ");
    await write("\x1b[?1049h\x1b[2J\x1b[Hme@host:/editor$ \x1b]7;file:///bad\x07");
    await write("\x1b[?1049l");
    expect(paths()).toEqual(["."]);
  });

  it("accepts fragmented OSC 7 and raw OSC 1337 paths once, ignoring malformed data and foreign schemes", async () => {
    const { write, paths, stop } = session();
    await write("\x1b]7;file://server/srv/%E6%B5");
    await write("%8B%E8%AF%95%20data%252F\x1b");
    await write("\\");
    for (const url of ["https://server/other", "file:///bad%0Apath", "file:///bad%ZZ", "file:///bad%00"]) {
      await write("\x1b]7;" + url + "\x07");
    }
    const bytes = new TextEncoder().encode("\x1b]1337;CurrentDir=/数据/100%\x07");
    await write(bytes.slice(0, -6));
    await write(bytes.slice(-6));
    await write("\x1b]1337;CurrentDir=../bad\x07");
    stop();
    await write("\x1b]7;file:///ignored\x07");
    expect(paths()).toEqual(["/srv/测试 data%2F", "/数据/100%"]);
  });

  it("keeps two streams separate and gives OSC priority over a stale prompt", async () => {
    const first = session();
    const second = session();
    await first.write("me@host:/old$ jump\r\n\x1b]7;file:///actual\x07me@host:/stale$ ");
    await second.write("user@server:/another$ ");
    expect(first.paths()).toEqual(["/actual"]);
    expect(second.paths()).toEqual(["/another"]);
  });
});
