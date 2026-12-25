import { ref, shallowRef } from "vue";
import { uuid } from "@/lib/common/utils";
import { parseCommandTemplate } from "./commandTemplate";

export type LibraryKind = "command" | "note";
export interface LibraryGroup {
  id: string;
  name: string;
  parentId: string | null;
  icon: string;
}
export interface LibraryEntry {
  id: string;
  groupId: string;
  name: string;
  content: string;
  remark: string;
  updatedAt: number;
  pinned: boolean;
}
export interface LibraryData {
  groups: LibraryGroup[];
  entries: LibraryEntry[];
}
type GroupDraft = Omit<LibraryGroup, "id"> & { id?: string };
type EntryDraft = Pick<LibraryEntry, "groupId" | "name" | "content" | "remark"> & { id?: string; pinned?: boolean };

export const terminalLibraryLimits = {
  name: 128, remark: 2000, command: 16384, note: 131072,
  groups: 256, entries: 2000, depth: 6, bytes: 2 * 1024 * 1024,
} as const;
const limits = terminalLibraryLimits;
const icons = new Set(["folder", "terminal", "server", "code", "book", "star"]);

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("分组或条目格式无效。");
  return value as Record<string, unknown>;
}
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[\w-]{1,80}$/.test(value)) throw new Error("分组或条目标识无效。");
  return value;
}
function label(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > limits.name || /[\p{Cc}\p{Bidi_Control}]/u.test(value)) {
    throw new Error("名称应为 1–128 个字符，不能包含换行或控制字符。");
  }
  return value.trim();
}
function body(value: unknown, kind: LibraryKind | "remark"): string {
  const title = { command: "命令", note: "笔记内容", remark: "备注" }[kind];
  if (typeof value !== "string" || value.length > limits[kind]) throw new Error(title + "应为不超过 " + limits[kind] + " 个字符的文本。");
  if (kind !== "remark" && !value.trim()) throw new Error("请填写" + title + "。");
  if (kind === "command") parseCommandTemplate(value);
  else if (/\p{Cc}/u.test(value.replace(/[\r\n\t]/g, ""))) {
    throw new Error(title + "包含不可用的控制字符。");
  }
  return value;
}

// Use the same schema for local edits, restored snapshots and imported groups.
// Copy only declared fields so preview substitutions and transient editor state cannot leak into storage.
function validateData(kind: LibraryKind, value: unknown): LibraryData {
  const raw = record(value);
  if (!Array.isArray(raw.groups) || !raw.groups.length || raw.groups.length > limits.groups) throw new Error("每个库支持 1–256 个分组。");
  if (!Array.isArray(raw.entries) || raw.entries.length > limits.entries) throw new Error("每个库最多可保存 2000 条记录。");
  const ids = new Set<string>();
  const groupNames = new Set<string>();
  const groups = raw.groups.map((item): LibraryGroup => {
    const group = record(item);
    const id = identifier(group.id);
    const parentId = group.parentId === null ? null : identifier(group.parentId);
    const name = label(group.name);
    const key = (parentId ?? "") + ":" + name;
    if (ids.has(id)) throw new Error("分组标识重复。");
    if (groupNames.has(key)) throw new Error("同级分组中已存在该名称。");
    if (typeof group.icon !== "string" || !icons.has(group.icon)) throw new Error("请选择有效的分组图标。");
    ids.add(id);
    groupNames.add(key);
    return { id, parentId, name, icon: group.icon };
  });
  const byId = new Map(groups.map(group => [group.id, group]));
  for (const group of groups) {
    const seen = new Set([group.id]);
    let parentId = group.parentId;
    while (parentId !== null) {
      if (seen.has(parentId)) throw new Error("不能把分组移到自身或其子分组中。");
      const parent = byId.get(parentId);
      if (!parent) throw new Error("上级分组不存在。");
      seen.add(parentId);
      if (seen.size > limits.depth) throw new Error("分组最多支持 6 层。");
      parentId = parent.parentId;
    }
  }
  const entries = raw.entries.map((item): LibraryEntry => {
    const entry = record(item);
    const id = identifier(entry.id);
    const groupId = identifier(entry.groupId);
    if (ids.has(id)) throw new Error("分组或条目标识重复。");
    ids.add(id);
    if (!byId.has(groupId)) throw new Error("条目所属分组不存在。");
    const { pinned, updatedAt } = entry;
    if (typeof pinned !== "boolean" || typeof updatedAt !== "number" || !Number.isSafeInteger(updatedAt) || updatedAt < 0 || updatedAt > 8.64e15) {
      throw new Error("条目的置顶状态或更新时间无效。");
    }
    return { id, groupId, name: label(entry.name), content: body(entry.content, kind), remark: body(entry.remark, "remark"), pinned, updatedAt };
  });
  return { groups, entries };
}
function checkSize(json: string) {
  if (json.length > limits.bytes || new TextEncoder().encode(json).length > limits.bytes) throw new Error("每个库和单个导入文件不得超过 2 MiB。");
}
function parse(kind: LibraryKind, json: string) {
  checkSize(json);
  let value: unknown;
  try { value = JSON.parse(json); } catch { throw new Error("无法解析 JSON 文件。"); }
  const raw = record(value);
  if (raw.version !== 1 || raw.kind !== kind) throw new Error("请选择匹配的 MilierX " + (kind === "command" ? "命令" : "笔记") + "分组文件。");
  return validateData(kind, raw);
}
function serialize(kind: LibraryKind, data: LibraryData) {
  const json = JSON.stringify({ version: 1, kind, groups: data.groups, entries: data.entries });
  checkSize(json);
  return json;
}
function importedName(name: string, groups: LibraryGroup[]): string {
  const taken = new Set(groups.filter(group => group.parentId === null).map(group => group.name));
  let candidate = name;
  for (let index = 2; taken.has(candidate); index++) {
    const suffix = "（" + index + "）";
    candidate = name.slice(0, limits.name - suffix.length).replace(/[\uD800-\uDBFF]$/, "") + suffix;
  }
  return candidate;
}

export function useTerminalLibrary(kind: LibraryKind) {
  const key = "milierx.terminal-" + kind + ".v1";
  const error = ref("");
  const data = shallowRef<LibraryData>({ groups: [], entries: [] });
  let source: string | null = null;
  try {
    source = localStorage.getItem(key);
    if (source === null) {
      data.value = {
        groups: [{ id: uuid(), name: kind === "command" ? "常用命令" : "我的笔记", parentId: null, icon: kind === "command" ? "terminal" : "book" }],
        entries: [],
      };
    } else {
      data.value = parse(kind, source);
    }
  } catch {
    error.value = source === null ? "无法读取本机存储，请检查存储权限后重新打开。" : "本机数据损坏或版本不兼容，已停止写入并保留原数据。";
  }

  function commit(next: LibraryData) {
    if (error.value) throw new Error(error.value);
    const clean = validateData(kind, next);
    const json = serialize(kind, clean);
    // Reject stale editors instead of overwriting the changes made in another window.
    let latest: string | null;
    try { latest = localStorage.getItem(key); } catch { throw new Error("无法核对本机数据，本次更改未保存。"); }
    if (latest !== source) {
      error.value = "本机数据已在其他窗口修改，请重新打开后再编辑。";
      throw new Error(error.value);
    }
    try { localStorage.setItem(key, json); } catch { throw new Error("本次更改未保存，请检查本机存储权限和剩余空间。"); }
    source = json;
    data.value = clean;
    return clean;
  }

  function saveGroup(input: GroupDraft): LibraryGroup {
    const { groups, entries } = data.value;
    const index = input.id === undefined ? groups.length : groups.findIndex(group => group.id === input.id);
    if (index < 0) throw new Error("该分组已不存在。");
    const next = groups.slice();
    next[index] = { id: input.id ?? uuid(), name: input.name, parentId: input.parentId, icon: input.icon };
    return commit({ groups: next, entries }).groups[index]!;
  }
  function removeGroup(id: string) {
    const { groups, entries } = data.value;
    if (!groups.some(group => group.id === id)) throw new Error("该分组已不存在。");
    if (groups.some(group => group.parentId === id) || entries.some(entry => entry.groupId === id)) {
      throw new Error("请先移走或删除分组中的条目和子分组，清空后再删除。");
    }
    if (groups.length === 1) throw new Error("请至少保留一个分组。");
    commit({ groups: groups.filter(group => group.id !== id), entries });
  }
  function saveEntry(input: EntryDraft): LibraryEntry {
    const { groups, entries } = data.value;
    const index = input.id === undefined ? entries.length : entries.findIndex(entry => entry.id === input.id);
    if (index < 0) throw new Error("该条目已不存在。");
    const next = entries.slice();
    next[index] = {
      id: input.id ?? uuid(), groupId: input.groupId, name: input.name, content: input.content, remark: input.remark,
      pinned: input.pinned ?? entries[index]?.pinned ?? false, updatedAt: Date.now(),
    };
    return commit({ groups, entries: next }).entries[index]!;
  }
  function removeEntry(id: string) {
    const { groups, entries } = data.value;
    if (!entries.some(entry => entry.id === id)) throw new Error("该条目已不存在。");
    commit({ groups, entries: entries.filter(entry => entry.id !== id) });
  }

  function exportGroup(id: string): string {
    const { groups, entries } = data.value;
    const root = groups.find(group => group.id === id);
    if (!root) throw new Error("该分组已不存在。");
    const selected: LibraryGroup[] = [{ ...root, parentId: null }];
    const ids = new Set([id]);
    for (const group of selected) {
      for (const child of groups) {
        if (child.parentId !== group.id) continue;
        selected.push(child);
        ids.add(child.id);
      }
    }
    return serialize(kind, { groups: selected, entries: entries.filter(entry => ids.has(entry.groupId)) });
  }
  function importGroup(json: string): LibraryGroup {
    const incoming = parse(kind, json);
    const roots = incoming.groups.filter(group => group.parentId === null);
    if (roots.length !== 1) throw new Error("导入文件必须包含且仅包含一个根分组。");
    const root = roots[0]!;
    const { groups, entries } = data.value;
    const ids = new Map(incoming.groups.map(group => [group.id, uuid()]));
    const imported = incoming.groups.map(group => ({
      ...group, id: ids.get(group.id)!, parentId: group.parentId === null ? null : ids.get(group.parentId)!,
      name: group === root ? importedName(group.name, groups) : group.name,
    }));
    const added = incoming.entries.map(entry => ({ ...entry, id: uuid(), groupId: ids.get(entry.groupId)! }));
    const result = commit({ groups: [...groups, ...imported], entries: [...entries, ...added] });
    return result.groups.find(group => group.id === ids.get(root.id))!;
  }
  return { data, error, saveGroup, removeGroup, saveEntry, removeEntry, exportGroup, importGroup };
}
