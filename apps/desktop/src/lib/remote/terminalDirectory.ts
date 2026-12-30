import type { IBuffer, Terminal } from "@xterm/xterm";

// Only SFTP paths on the existing connection are accepted. No shell input is
// recorded or generated, even for shells that don't support directory reports.
function valid(value: string) {
  return value.length <= 4096 && !/[\p{Cc}\p{Bidi_Control}\uFFFD]/u.test(value);
}

function oscDirectory(code: number, data: string): string | undefined {
  let path: string;
  if (code === 7) {
    const file = /^file:\/\/[^/?#]*(\/[^?#]*)$/.exec(data);
    if (!file) return;
    try { path = decodeURIComponent(file[1]); } catch { return; }
  } else {
    if (!data.startsWith("CurrentDir=")) return;
    path = data.slice("CurrentDir=".length);
  }
  if (path.startsWith("/") && valid(path)) return path;
}

// Use rendered lines so that ANSI colors, line editing and fragmented UTF-8
// have already been handled by xterm. Only inspect a bounded tail at a prompt.
function logicalLine(buffer: IBuffer, end: number) {
  let text = "";
  for (let row = end; row >= 0 && row > end - 64; row--) {
    const line = buffer.getLine(row);
    if (!line) break;
    text = line.translateToString(row === end) + text;
    if (text.length > 8192) break;
    if (!line.isWrapped) return { text, previous: row - 1 };
  }
}

function prompt(line: string) {
  // Red Hat / OpenCloudOS often show only the last component (\W).
  const match = /^\[([^\s\]]+@[^ \]]+) (.+?)\][#$%](?:\s+(.*))?$/.exec(line)
    ?? /^(?:\([^)]*\) )?([^\s:]+):([~/].*?)[#$%](?:\s+(.*))?$/.exec(line);
  if (match) {
    const host = match[1].split("@")[1]?.toLowerCase();
    return { host, dir: match[2], command: match[3]?.trim() ?? "" };
  }
  const bare = /^(?:-?(?:bash|sh|zsh)(?:-[\d.]+)?)?[#$%](?:\s+(.*))?$/.exec(line);
  if (bare) return { host: undefined, dir: "", command: bare[1]?.trim() ?? "" };
}

function expandHome(value: string, home: string) {
  if (value === "~" || value.startsWith("~/")) return home + value.slice(1);
  return value.startsWith("/") ? value : undefined;
}

// Recognize one literal directory argument only. Never evaluate variables,
// substitutions, globs or compound commands from terminal output.
function cdTarget(argument: string, base: string | undefined, home: string) {
  const arg = argument.replace(/^--(?:\s+|$)/, "");
  if (!arg || arg === "$HOME") return home;
  if (arg === "-") return;
  const token = /^(?:'([^']*)'|"([^"$\x60\\]*)"|((?:\\.|[^\s\\'"$;&|<>\x60()*?[\]{}])+))$/u.exec(arg);
  if (!token) return;
  const value = token[1] ?? token[2] ?? token[3].replace(/\\(.)/gu, "$1");
  if (!value) return;
  const absolute = token[3] ? expandHome(value, home) : undefined;
  const path = absolute ?? (value.startsWith("/") ? value : base && base + "/" + value);
  if (!path || !valid(path)) return;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.length && parts[parts.length - 1] !== "..") parts.pop();
    else if (!path.startsWith("/")) parts.push("..");
  }
  return path.startsWith("/") ? "/" + parts.join("/") : [".", ...parts].join("/");
}

function confirmedPath(dir: string, command: string, output: string | undefined, cwd: string | undefined, home: string) {
  if (output?.startsWith("/") && valid(output) && /^(?:pwd(?:\s+-[LP])?|cd\s+(?:--\s+)?-)$/.test(command)) return output;
  if (output !== undefined && /^(?:pwd|cd)(?:\s|$)/.test(command)) return;
  const shown = expandHome(dir, home);
  if (shown && valid(shown)) return shown;
  // An intervening diagnostic or a mismatched basename is not a successful cd.
  if (output !== undefined || !/^cd(?:\s|$)/.test(command)) return;
  const target = cdTarget(command.slice(2).trim(), cwd, home);
  if (target && (!dir || target.split("/").pop() === dir || /^\.(?:\/\.\.)+$/.test(target))) return target;
}

export function observeTerminalDirectory(terminal: Terminal, homeDirectory: () => string | undefined, report: (path: string, initial: boolean) => void) {
  let cwd: string | undefined;
  let reported = false;
  let shellHost: string | undefined;
  let nestedHost = false;
  let reportedHome: string | undefined;
  let lineFeeds = 0;
  let consumed = false;
  let osc: string | undefined;
  const subscriptions = [7, 1337].map(code => terminal.parser.registerOscHandler(code, data => {
    if (terminal.buffer.active.type === "normal") osc = oscDirectory(code, data) ?? osc;
    return false;
  }));
  subscriptions.push(terminal.onLineFeed(() => {
    if (terminal.buffer.active.type !== "normal") return;
    consumed = false;
    lineFeeds = Math.min(12, lineFeeds + 1);
  }));
  subscriptions.push(terminal.onWriteParsed(() => {
    const buffer = terminal.buffer.active;
    if (buffer.type !== "normal" || (consumed && !osc)) return;
    const current = logicalLine(buffer, buffer.baseY + buffer.cursorY);
    const last = current && prompt(current.text);
    if ((!last || !current) && !osc) return;
    // SSH within the shell changes the prompt host, not the attached SFTP
    // connection. Compare prompts only: OSC 7 may use an IP or another alias.
    if (last?.host) {
      shellHost ??= last.host;
      nestedHost = last.host !== shellHost;
    }
    if (nestedHost) {
      osc = undefined;
      consumed = true;
      lineFeeds = 0;
      return;
    }
    const home = reportedHome || homeDirectory() || ".";
    if (cwd === ".") cwd = home;
    let next = cwd;
    let explicit = false;
    if (current && last) {
      // Several fast commands can arrive in one write. Resolve them in order,
      // but notify the file pane of the final directory only.
      const lines = [current.text];
      let row = current.previous;
      while (lines.length <= lineFeeds && row >= 0) {
        const prior = logicalLine(buffer, row);
        if (!prior) break;
        lines.unshift(prior.text);
        row = prior.previous;
      }
      for (let i = cwd && lines.length > 1 ? 1 : 0; i < lines.length; i++) {
        const at = prompt(lines[i]);
        if (!at || (at.host && shellHost && at.host !== shellHost)) continue;
        // Don't treat prompt-like text inside e.g. a log listing as navigation.
        if (i > 0 && i < lines.length - 1 && !/^(?:cd|pwd)(?:\s|$)/.test(at.command)) continue;
        const before = i > 0 ? prompt(lines[i - 1]) : undefined;
        const previous = before ?? (i > 1 ? prompt(lines[i - 2]) : undefined);
        const command = previous?.host && previous.host !== shellHost ? "" : previous?.command ?? "";
        const path = confirmedPath(at.dir, command, before ? undefined : lines[i - 1], next, home);
        if (path) {
          next = path;
          if (at.dir === "~" && path.startsWith("/")) reportedHome = path;
        } else if (at.dir && !expandHome(at.dir, home) && at.dir !== next?.split("/").pop()) {
          // An alias or expansion changed the basename without revealing
          // its full path. Do not resolve a later relative cd against stale data.
          next = undefined;
        }
        if (path && /^(?:pwd|cd)(?:\s|$)/.test(command)) explicit = true;
      }
    }
    next = osc ?? next;
    osc = undefined;
    consumed = true;
    lineFeeds = 0;
    if (!next) { cwd = undefined; return; }
    if (next === cwd && !explicit) return;
    report(next, !reported && !explicit);
    reported = true;
    cwd = next;
  }));
  return () => subscriptions.forEach(item => item.dispose());
}
