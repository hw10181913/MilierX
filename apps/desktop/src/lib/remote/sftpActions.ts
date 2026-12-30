import type { RemoteEntry } from "./workspace";

export type FileRow = RemoteEntry & { path: string; parent: string; depth: number };
export type SftpCommand =
  | "refresh" | "upload" | "uploadDir" | "mkdir" | "createFile" | "download" | "desktop"
  | "copyPath" | "copyName" | "copy" | "cut" | "paste" | "fillPath" | "fillCd"
  | "rename" | "chmod" | "compress" | "remove";

export function fileDestination(directory: string, row?: FileRow) {
  return row ? row.isDir ? row.path : row.parent : directory;
}

// File names are supplied by the remote server. A path filled into an SSH
// terminal must stay a single, literal POSIX argument, with no return key.
export function shellPath(path: string) {
  if (!path.startsWith("/") || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(path)) {
    throw new Error("路径包含无法安全填入终端的字符。");
  }
  return "'" + path.replaceAll("'", "'\\''") + "'";
}

// Never let a remote entry select a local directory, drive, device or stream.
export function localFileName(name: string) {
  if (!name || /[\\/:*?"<>|\p{Cc}\p{Bidi_Control}]/u.test(name) || /[. ]$/.test(name) ||
    /^(?:con|aux|prn|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(name)) {
    throw new Error("该名称无法安全保存到本机，请先重命名。");
  }
  return name;
}

export function duplicateName(row: FileRow) {
  const dot = row.isDir ? -1 : row.name.lastIndexOf(".");
  return dot > 0 ? row.name.slice(0, dot) + " - 副本" + row.name.slice(dot) : row.name + " - 副本";
}

export function fileShortcut(event: KeyboardEvent): SftpCommand | undefined {
  if (event.isComposing || event.altKey || event.shiftKey || event.repeat) return;
  if (event.ctrlKey || event.metaKey) {
    const keys: Record<string, SftpCommand> = { c: "copy", x: "cut", v: "paste" };
    return keys[event.key.toLowerCase()];
  }
  if (event.key === "Delete") return "remove";
  if (event.key === "F2") return "rename";
}
