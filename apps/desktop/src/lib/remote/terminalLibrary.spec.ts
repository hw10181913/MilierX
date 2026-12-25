// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { terminalLibraryLimits as limits, useTerminalLibrary, type LibraryData } from "./terminalLibrary";

const key = "milierx.terminal-command.v1";
const group = (name: string, parentId: string | null = null) => ({ name, icon: "folder", parentId });
const command = (groupId: string) => ({ groupId, name: "查看项目", content: "  echo ${{项目}}\n", remark: "保留空白\n模板" });
function fixture() {
  const library = useTerminalLibrary("command");
  const main = library.data.value.groups[0]!;
  const branch = library.saveGroup(group("开发", main.id));
  const nested = library.saveGroup(group("查看", branch.id));
  const entry = library.saveEntry({ ...command(nested.id), pinned: true });
  return { library, main, branch, nested, entry };
}
beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("terminal commands and notes", () => {
  it("starts with one editable group per library and no preloaded content", () => {
    const commands = useTerminalLibrary("command");
    const notes = useTerminalLibrary("note");
    expect(commands.data.value).toEqual({ groups: [expect.objectContaining({ name: "常用命令" })], entries: [] });
    expect(notes.data.value).toEqual({ groups: [expect.objectContaining({ name: "我的笔记" })], entries: [] });
    expect(localStorage.length).toBe(0);
    const renamed = commands.saveGroup({ ...commands.data.value.groups[0]!, name: "  项目  ", icon: "server" });
    expect(renamed.name).toBe("项目");
    commands.saveEntry(command(renamed.id));
    notes.saveEntry({ groupId: notes.data.value.groups[0]!.id, name: "值班记录", content: "# 今日\n- 版本 1.2", remark: "" });
    expect(localStorage.length).toBe(2);
    expect(useTerminalLibrary("command").data.value).toEqual(commands.data.value);
    expect(useTerminalLibrary("note").data.value).toEqual(notes.data.value);
    expect(notes.data.value.entries[0]!.content).toBe("# 今日\n- 版本 1.2");
  });

  it("edits, pins, moves and deletes entries without storing preview-only fields", () => {
    const { library, main, branch, nested, entry } = fixture();
    expect(entry.content).toBe("  echo ${{项目}}\n");
    const next = { ...command(main.id), id: entry.id, name: "新名称", variableValues: { project: "preview-only" } };
    const edited = library.saveEntry(next);
    expect(edited).toMatchObject({ name: "新名称", groupId: main.id, pinned: true });
    expect(library.data.value.entries).toHaveLength(1);
    expect(localStorage.getItem(key)).not.toContain("preview-only");
    expect(library.saveEntry({ ...edited, pinned: false }).pinned).toBe(false);
    library.removeGroup(nested.id);
    library.removeGroup(branch.id);
    library.removeEntry(entry.id);
    expect(useTerminalLibrary("command").data.value).toEqual({ groups: [main], entries: [] });
    expect(() => library.removeEntry(entry.id)).toThrow("不存在");
    expect(() => library.saveEntry(edited)).toThrow("不存在");
    expect(() => library.removeGroup(branch.id)).toThrow("不存在");
    expect(() => library.saveGroup(branch)).toThrow("不存在");
    expect(() => library.removeGroup(main.id)).toThrow("保留");
  });

  it("rejects nonempty deletions, duplicate siblings, orphaned rows and cycles atomically", () => {
    const { library, main, branch, nested } = fixture();
    const previous = localStorage.getItem(key);
    expect(() => library.removeGroup(main.id)).toThrow("清空");
    expect(() => library.removeGroup(nested.id)).toThrow("清空");
    expect(() => library.saveGroup(group(" 开发 ", main.id))).toThrow("同级");
    expect(() => library.saveGroup(group("分组", "missing"))).toThrow("上级");
    expect(() => library.saveGroup({ ...main, parentId: nested.id })).toThrow("子分组");
    expect(() => library.saveGroup({ ...main, parentId: main.id })).toThrow("自身");
    expect(() => library.saveEntry(command("missing"))).toThrow("所属分组");
    expect(localStorage.getItem(key)).toBe(previous);
    expect(library.saveGroup(group("开发")).parentId).toBeNull();
    expect(library.saveGroup({ ...branch, name: "集成" }).name).toBe("集成");
  });

  it("checks descendant depth when moving an existing branch", () => {
    const { library, branch } = fixture();
    let parent = library.saveGroup(group("工作台"));
    for (let i = 1; i < limits.depth - 1; i++) parent = library.saveGroup(group("子组", parent.id));
    expect(() => library.saveGroup({ ...branch, parentId: parent.id })).toThrow("6 层");
    const last = library.saveGroup(group("最后一层", parent.id));
    expect(() => library.saveGroup(group("越界", last.id))).toThrow("6 层");
  });

  it("checks field lengths and disallows invisible terminal control sequences", () => {
    const library = useTerminalLibrary("command");
    const draft = command(library.data.value.groups[0]!.id);
    for (const name of [" ", "a\nb", "a".repeat(limits.name + 1)]) expect(() => library.saveEntry({ ...draft, name })).toThrow("名称");
    for (const content of ["  \t", "a".repeat(limits.command + 1), "\x1b[31m", "a\u202eb"]) {
      expect(() => library.saveEntry({ ...draft, content })).toThrow();
    }
    expect(() => library.saveEntry({ ...draft, remark: "x".repeat(limits.remark + 1) })).toThrow("备注");
    expect(() => library.saveGroup({ ...group("图标"), icon: "untrusted" })).toThrow("图标");
    expect(localStorage.getItem(key)).toBeNull();
    const notes = useTerminalLibrary("note");
    const note = { ...command(notes.data.value.groups[0]!.id), content: "文".repeat(limits.note) };
    expect(notes.saveEntry(note).content).toBe(note.content);
    expect(() => notes.saveEntry({ ...note, content: note.content + "字" })).toThrow("笔记内容");
  });

  it("preserves storage and memory on quota failures and permits retry", () => {
    const { library, entry } = fixture();
    const snapshot = library.data.value;
    const previous = localStorage.getItem(key);
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new DOMException("quota", "QuotaExceededError"); });
    expect(() => library.removeEntry(entry.id)).toThrow("未保存");
    expect(library.data.value).toBe(snapshot);
    expect(localStorage.getItem(key)).toBe(previous);
    library.removeEntry(entry.id);
    expect(library.data.value.entries).toHaveLength(0);
  });

  it("does not let an older editor replace a newer snapshot", () => {
    const { library, main } = fixture();
    const other = useTerminalLibrary("command");
    library.saveGroup({ ...main, name: "最新版本" });
    expect(() => other.saveGroup({ ...main, name: "另一个窗口" })).toThrow("其他窗口");
    expect(other.error.value).toContain("其他窗口");
    expect(useTerminalLibrary("command").data.value).toEqual(library.data.value);
  });

  it("refuses to overwrite corrupt or unreadable data", () => {
    for (const broken of ["", "{", "null", '{"version":1,"kind":"command","groups":[],"entries":[]}']) {
      localStorage.setItem(key, broken);
      const library = useTerminalLibrary("command");
      expect(library.error.value).toContain("损坏");
      expect(() => library.saveGroup(group("保留原数据"))).toThrow("损坏");
      expect(localStorage.getItem(key)).toBe(broken);
    }
    vi.spyOn(localStorage, "getItem").mockImplementationOnce(() => { throw new DOMException("denied", "SecurityError"); });
    const blocked = useTerminalLibrary("command");
    expect(blocked.error.value).toContain("无法读取");
    expect(() => blocked.saveGroup(group("不应保存"))).toThrow("无法读取");
  });
});

describe("terminal group file exchange", () => {
  it("exports only the selected subtree and imports a renamed copy with fresh references", () => {
    const { library, main, branch, nested, entry } = fixture();
    library.saveEntry({ ...command(main.id), name: "不要导出" });
    const json = library.exportGroup(branch.id);
    const data: LibraryData = JSON.parse(json);
    expect(data.groups).toEqual([{ ...branch, parentId: null }, nested]);
    expect(data.entries).toEqual([entry]);
    expect(json).not.toContain("不要导出");
    expect(() => library.exportGroup("unknown")).toThrow("不存在");
    const imported = library.importGroup(json);
    expect(imported).toMatchObject({ name: branch.name, parentId: null });
    expect(imported.id).not.toBe(branch.id);
    const importedChild = library.data.value.groups.find(row => row.parentId === imported.id)!;
    expect(importedChild.id).not.toBe(nested.id);
    expect(library.data.value.entries.find(row => row.groupId === importedChild.id)).toMatchObject({
      id: expect.not.stringMatching(entry.id), name: entry.name, content: entry.content, pinned: true,
    });
    expect(library.importGroup(json).name).toBe("开发（2）");
    expect(library.importGroup(json).name).toBe("开发（3）");
    expect(useTerminalLibrary("command").data.value).toEqual(library.data.value);
  });

  it("does not retain undeclared fields from imported groups and rows", () => {
    const { library, main } = fixture();
    const input = JSON.parse(library.exportGroup(main.id));
    input.groups[0].variables = "session-only";
    input.entries[0].resolved = "session-only";
    const imported = library.importGroup(JSON.stringify(input));
    expect(library.exportGroup(imported.id)).not.toContain("session-only");
    expect(localStorage.getItem(key)).not.toContain("session-only");
  });

  it("rejects wrong types, malformed records and oversized UTF-8 exports without partial writes", () => {
    const { library, main } = fixture();
    const json = library.exportGroup(main.id);
    const original = localStorage.getItem(key);
    expect(() => useTerminalLibrary("note").importGroup(json)).toThrow("笔记");
    for (const transform of [
      (data: LibraryData) => { data.groups[0]!.parentId = "unknown"; },
      (data: LibraryData) => { data.groups[1]!.parentId = null; },
      (data: LibraryData) => { data.groups[0]!.parentId = data.groups[1]!.id; },
      (data: LibraryData) => { data.groups.push(data.groups[1]!); },
      (data: LibraryData) => { data.entries.push(data.entries[0]!); },
      (data: LibraryData) => { data.entries[0]!.updatedAt = -10; },
      (data: LibraryData) => { data.entries[0]!.content = "\x00"; },
      (data: LibraryData) => { data.entries[0]!.content = "echo ${{未结束"; },
      (data: LibraryData) => { data.entries[0]!.groupId = "unknown"; },
    ]) {
      const input = JSON.parse(json);
      transform(input);
      expect(() => library.importGroup(JSON.stringify(input))).toThrow();
    }
    expect(() => library.importGroup("{")).toThrow("JSON");
    expect(() => library.importGroup("文".repeat(Math.ceil(limits.bytes / 3)))).toThrow("2 MiB");
    expect(localStorage.getItem(key)).toBe(original);
  });
});
