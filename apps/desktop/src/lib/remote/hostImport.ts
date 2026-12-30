import { uuid } from "@/lib/common/utils";
import { hostProtocols, sanitizeProfile, usesPassword, type HostProfile, type HostProtocol } from "./workspace";

export const maxImportBytes = 1024 * 1024;
export const maxHosts = 1000;
export type ImportFormat = "xterminal" | "xshell" | "rdp";
export interface HostImportResult {
  profiles: HostProfile[];
  sshPasswords: Map<string, string>;
  skipped: number;
}
type Fields = Record<string, unknown>;

function text(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }

function endpoint(value: unknown): { host: string; port?: string } {
  const address = text(value);
  const pair = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(address);
  const host = (pair?.[1] ?? address).replace(/^\[([^\]]+)\]$/, "$1");
  return { host, port: pair?.[2] };
}

function keyValueFields(line: string): Fields | null {
  const fields: Fields = Object.create(null);
  const items = /\s*([a-z][\w-]*)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s"']+))(?=\s|$)/giy;
  let offset = 0;
  for (let match = items.exec(line); match; match = items.exec(line)) {
    const [, key, double, single, bare] = match;
    fields[key!.toLowerCase()] = (double ?? single)?.replace(/\\(["'\\])/g, "$1") ?? bare;
    offset = items.lastIndex;
  }
  return offset === line.length ? fields : null;
}

function xterminalRows(content: string): unknown[] {
  if (/^(?:\{|\[\s*(?:[{"\]]|$))/.test(content)) {
    let parsed: unknown;
    try { parsed = JSON.parse(content); }
    catch { throw new Error("XTerminal JSON 格式有误，请检查复制内容。"); }
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === "object") {
      const object = parsed as Fields;
      for (const key of ["items", "list", "data", "connections"]) {
        if (Array.isArray(object[key])) return object[key];
      }
      return [parsed];
    }
    return [];
  }
  return content.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !/^(#|\/\/)/.test(line)).map((line) => {
    if (/^[a-z][\w-]*\s*=/i.test(line)) return keyValueFields(line);
    const [address, user, password, title] = line.split("|").map((value) => value.trim());
    if (!address) return null;
    const at = address.lastIndexOf("@");
    return { host: address.slice(at + 1), user: user || (at >= 0 ? address.slice(0, at) : ""), password, title };
  });
}

function xshellRow(content: string): Fields {
  const fields: Fields = Object.create(null);
  let section = "";
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) section = header[1]!.toLowerCase();
    const option = /^(host|port|protocol|username|method)\s*=(.*)$/i.exec(line);
    if (option && ["connection", "connection:authentication", "authentication"].includes(section)) {
      fields[option[1]!.toLowerCase()] = option[2]!.trim();
    }
  }
  const protocol = text(fields.protocol).toLowerCase();
  const mode = text(fields.method).toLowerCase();
  return { ...fields, protocol: protocol === "" || /^ssh[12]?$/.test(protocol) ? "ssh" : protocol, auth: mode === "publickey" ? "privateKey" : undefined };
}

function rdpRow(content: string): Fields {
  const fields: Fields = Object.create(null);
  for (const line of content.split(/\r?\n/)) {
    const option = /^(full address:s|server port:i|username:s|domain:s):(.*)$/i.exec(line.trim());
    if (option) fields[option[1]!.toLowerCase()] = option[2];
  }
  const address = endpoint(fields["full address:s"]);
  const user = text(fields["username:s"]);
  const domain = text(fields["domain:s"]);
  const username = user && domain && !/[\\@]/.test(user) ? `${domain}\\${user}` : user;
  return { host: address.host, port: address.port ?? fields["server port:i"], protocol: "rdp", username };
}

function importProfile(value: unknown, fallback: HostProtocol, group: string, name: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的记录");
  const fields = Object.fromEntries(Object.entries(value).map(([key, item]) => [key.toLowerCase(), item])) as Fields;
  const address = endpoint(fields.host ?? fields.address);
  if (!address.host || !/^(?:[a-z\d_.-]+|[a-f\d:.]+(?:%[\w.-]+)?)$/i.test(address.host)) throw new Error("无效的主机地址");
  const protocol = text(fields.protocol).toLowerCase() || fallback;
  const auth = text(fields.auth ?? fields.authtype).toLowerCase();
  const authMethod = auth === "privatekey" || auth === "key" ? "key" : auth === "keyboard" || auth === "keyboard-interactive" ? "keyboard-interactive" : "password";
  const profile = sanitizeProfile({
    id: uuid(), protocol, host: address.host, port: fields.port ?? address.port,
    username: fields.username || fields.user, name: fields.title || fields.name || name, group, authMethod,
  });
  const password = [fields.password, fields.pass].find((item): item is string => typeof item === "string" && item.length > 0);
  return { profile, password };
}

export function parseHostImport(input: string, format: ImportFormat, protocol: HostProtocol, group: string, filename = ""): HostImportResult {
  if (input.length > maxImportBytes || new TextEncoder().encode(input).length > maxImportBytes) throw new Error("单份导入内容不能超过 1 MB。");
  const content = input.trim();
  const result: HostImportResult = { profiles: [], sshPasswords: new Map(), skipped: 0 };
  if (!content) return result;
  const rows = format === "xterminal" ? xterminalRows(content) : [format === "xshell" ? xshellRow(content) : rdpRow(content)];
  if (rows.length > maxHosts) throw new Error(`一次最多导入 ${maxHosts} 条连接。`);
  for (const row of rows) {
    try {
      const { profile, password } = importProfile(row, protocol, group, filename.replace(/\.(xsh|rdp)$/i, ""));
      result.profiles.push(profile);
      if (format === "xterminal" && (profile.protocol ?? "ssh") === "ssh" && usesPassword(profile.authMethod) && password) {
        result.sshPasswords.set(profile.id, password);
      }
    } catch { result.skipped++; }
  }
  return result;
}

export async function readHostImportFile(file: File) {
  if (file.size > maxImportBytes) throw new Error("单份导入文件不能超过 1 MB。");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return new TextDecoder("gb18030", { fatal: true }).decode(bytes); }
}

export function planHostImport(existing: readonly HostProfile[], source: HostImportResult, allowPasswords: boolean) {
  const key = (profile: HostProfile) => JSON.stringify([
    profile.group, profile.protocol ?? "ssh", profile.host.toLowerCase().replace(/^\[|\]$/g, ""), profile.port, profile.username,
  ]);
  const byIdentity = new Map<string, HostProfile>();
  for (const profile of existing) {
    const identity = key(profile);
    if (!byIdentity.has(identity)) byIdentity.set(identity, profile);
  }
  const additions: HostProfile[] = [];
  const passwords = new Map<string, { profile: HostProfile; password: string }>();
  for (const profile of source.profiles) {
    const identity = key(profile);
    let target = byIdentity.get(identity);
    if (!target) {
      target = profile;
      byIdentity.set(identity, target);
      additions.push(target);
    }
    const password = allowPasswords ? source.sshPasswords.get(profile.id) : undefined;
    if (password && target.authMethod === profile.authMethod && !passwords.has(target.id)) {
      passwords.set(target.id, { profile: target, password });
    }
  }
  return { additions, passwords };
}

export const importFormats = {
  xterminal: { label: "XTerminal（文本 / JSON）", extensions: ".txt,.json" },
  xshell: { label: "Xshell（.xsh）", extensions: ".xsh" },
  rdp: { label: "Windows 远程桌面（.rdp）", extensions: ".rdp" },
} satisfies Record<ImportFormat, { label: string; extensions: string }>;

export const importedProtocols = Object.keys(hostProtocols) as HostProtocol[];
