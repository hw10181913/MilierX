// @vitest-environment happy-dom
import { createApp, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveTextFile } from "@/lib/export/saveTextFile";
import { copyToClipboard } from "@/lib/common/clipboard";
import { useTerminalLibrary, type LibraryKind } from "@/lib/remote/terminalLibrary";
import TerminalLibraryPanel from "./TerminalLibraryPanel.vue";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: vi.fn() }));
vi.mock(import("@/lib/export/saveTextFile"), async original => ({
  ...await original(), saveTextFile: vi.fn(async () => true),
}));

const onSend = vi.fn<(_id: string, _text: string, _execute: boolean) => Promise<void>>();
let root: HTMLElement;
let app: App;
async function flush() {
  for (let i = 0; i < 6; i++) await nextTick();
}
async function mount(kind: LibraryKind = "command") {
  app = createApp(() => h(TerminalLibraryPanel, {
    kind, target: { id: "test-session", name: "测试终端" }, expanded: false, narrow: false, onSend,
  }));
  app.mount(root);
  await flush();
}
function button(label: string, scope: ParentNode = document) {
  const node = [...scope.querySelectorAll("button")].find(el => el.getAttribute("aria-label") === label || el.textContent?.trim() === label);
  if (!node) throw new Error("找不到按钮 " + label);
  return node;
}
async function click(label: string) {
  button(label).click();
  await flush();
}
function field(label: string) {
  const node = document.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('[aria-label="' + label + '"]');
  if (!node) throw new Error("找不到输入框 " + label);
  return node;
}
async function fill(label: string, value: string) {
  const input = field(label);
  input.value = value;
  input.dispatchEvent(new Event(input.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  await flush();
}
async function search(value: string) {
  const input = root.querySelector<HTMLInputElement>('input[type="search"]')!;
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await flush();
}
async function action(row: string, text: string) {
  await click("更多操作：" + row);
  await selectMenu(text);
}
async function selectMenu(text: string) {
  const menu = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent?.trim() === text);
  if (!menu) throw new Error("找不到菜单项 " + text);
  menu.click();
  await flush();
}
async function importFile(json: string) {
  const input = root.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [{ size: json.length, text: async () => json }] });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await flush();
}
function stored(kind: LibraryKind = "command") {
  return useTerminalLibrary(kind).data.value;
}
function seedCommands() {
  const library = useTerminalLibrary("command");
  const groupId = library.data.value.groups[0]!.id;
  library.saveEntry({ name: "显示项目", groupId, content: "echo ${{项目}}", remark: "摘要" });
  library.saveEntry({ name: "当前路径", groupId, content: "pwd", remark: "仓库目录" });
}
beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  onSend.mockReset().mockResolvedValue(undefined);
  localStorage.clear();
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(async () => {
  app?.unmount();
  root.remove();
  await flush();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("terminal library panel", () => {
  it("creates a subgroup from the group menu and edits and deletes an empty branch", async () => {
    await mount();
    await action("常用命令", "新建子分组");
    await fill("分组名称", "日常检查");
    await click("保存");
    const [parent, child] = stored().groups;
    expect(child).toMatchObject({ parentId: parent!.id, name: "日常检查" });
    await action("日常检查", "编辑分组");
    expect(field("上级分组").value).toBe(parent!.id);
    await fill("分组名称", "开发检查");
    await click("保存");
    expect(stored().groups[1]).toMatchObject({ id: child!.id, name: "开发检查" });
    await click("常用命令");
    expect(root.querySelector('[aria-label="开发检查"]')).toBeNull();
    await click("常用命令");
    await action("开发检查", "删除分组");
    expect(stored().groups).toHaveLength(2);
    await click("确认删除");
    expect(stored().groups).toEqual([parent]);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("creates a command, leaves variables ephemeral and sends only after explicit confirmation", async () => {
    await mount();
    await click("新建命令");
    await fill("名称", "当前项目");
    await fill("命令", "echo ${{项目}}");
    await fill("备注", "仅用于演示");
    await click("保存");
    const before = stored().entries;
    expect(before).toEqual([expect.objectContaining({ name: "当前项目", content: "echo ${{项目}}", remark: "仅用于演示" })]);
    await click("当前项目");
    expect(button("执行命令").disabled).toBe(true);
    await fill("项目", "demo-only");
    expect(document.querySelector("pre")?.textContent).toBe("echo demo-only");
    await click("执行命令");
    expect(onSend).not.toHaveBeenCalled();
    await click("确认执行");
    expect(onSend).toHaveBeenCalledExactlyOnceWith("test-session", "echo demo-only", true);
    expect(stored().entries).toEqual(before);
    expect(localStorage.getItem("milierx.terminal-command.v1")).not.toContain("demo-only");
  });

  it("combines content and remark filtering with pins without altering the underlying commands", async () => {
    seedCommands();
    await mount();
    await search("仓库目录");
    expect(root.querySelector('[aria-label="显示项目"]')).toBeNull();
    await action("当前路径", "置顶");
    expect(stored().entries.find(entry => entry.name === "当前路径")?.pinned).toBe(true);
    await search("");
    await click("仅看置顶");
    expect(root.querySelector('[aria-label="显示项目"]')).toBeNull();
    expect(button("当前路径")).toBeTruthy();
    await search("echo");
    expect(root.querySelector('[aria-label="当前路径"]')).toBeNull();
    await click("仅看置顶");
    expect(button("显示项目")).toBeTruthy();
    await search("");
    await action("当前路径", "取消置顶");
    expect(stored().entries).toHaveLength(2);
    expect(stored().entries.every(entry => !entry.pinned)).toBe(true);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("edits and deletes a note while leaving the command library untouched", async () => {
    seedCommands();
    const commands = stored();
    await mount("note");
    expect(root.textContent).not.toContain("显示项目");
    await click("新建笔记");
    await fill("标题", "联调记录");
    await fill("正文", "# 今日\n\n**完成**");
    await click("保存");
    const note = stored("note").entries[0]!;
    expect(note.name).toBe("联调记录");
    await action("联调记录", "导出 Markdown");
    expect(saveTextFile).toHaveBeenCalledExactlyOnceWith("# 今日\n\n**完成**", "联调记录.md", "Markdown", "md");
    await action("联调记录", "编辑笔记");
    expect(field("正文").value).toBe(note.content);
    await fill("正文", "已交接");
    await click("保存");
    expect(stored("note").entries).toEqual([expect.objectContaining({ id: note.id, content: "已交接" })]);
    await action("联调记录", "删除笔记");
    await click("取消");
    expect(stored("note").entries).toHaveLength(1);
    await action("联调记录", "删除笔记");
    await click("确认删除");
    expect(stored("note").entries).toHaveLength(0);
    expect(stored()).toEqual(commands);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("keeps a readable note beside the terminal and updates it after editing without sending input", async () => {
    const notes = useTerminalLibrary("note");
    notes.saveEntry({ groupId: notes.data.value.groups[0]!.id, name: "交接步骤", content: "## 进展\n\n**待核对**", remark: "" });
    await mount("note");
    await click("交接步骤");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(root.querySelector("article strong")?.textContent).toBe("待核对");
    await click("编辑笔记");
    await fill("正文", "# 已完成");
    await click("保存");
    expect(root.querySelector("article h1")?.textContent).toBe("已完成");
    await click("收起正文");
    expect(root.querySelector("article")).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("exports via the context menu and imports into a new group without overwriting existing commands", async () => {
    seedCommands();
    const before = stored();
    await mount();
    await action("显示项目", "复制命令模板");
    expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith("echo ${{项目}}");
    button("常用命令").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
    await flush();
    await selectMenu("导出分组");
    expect(saveTextFile).toHaveBeenCalledExactlyOnceWith(expect.any(String), "常用命令.json", "MilierX 命令分组", "json");
    await importFile(vi.mocked(saveTextFile).mock.calls[0]![0]);
    const after = stored();
    expect(after.groups[0]).toEqual(before.groups[0]);
    expect(after.entries.slice(0, 2)).toEqual(before.entries);
    expect(after.entries.slice(2).map(item => item.content)).toEqual(before.entries.map(item => item.content));
    expect(after.entries.slice(2).every(item => item.groupId === after.groups[1]!.id)).toBe(true);
    expect(button("常用命令（2）")).toBeTruthy();
    expect(toast).toHaveBeenCalledWith("已导入分组「常用命令（2）」");
    await importFile("{");
    expect(toast).toHaveBeenLastCalledWith(expect.any(String), 4500);
    expect(stored()).toEqual(after);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("keeps edits available for retry after a storage failure", async () => {
    seedCommands();
    await mount();
    await action("当前路径", "编辑命令");
    await fill("名称", "显示路径");
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new DOMException("quota", "QuotaExceededError"); });
    await click("保存");
    expect(document.querySelector('[role=alert]')?.textContent).toContain("未保存");
    expect(field("名称").value).toBe("显示路径");
    expect(stored().entries[1]!.name).toBe("当前路径");
    await click("保存");
    expect(stored().entries[1]!.name).toBe("显示路径");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("displays corrupt storage errors instead of silently resetting the library", async () => {
    const key = "milierx.terminal-command.v1";
    localStorage.setItem(key, "{");
    await mount();
    expect(root.textContent).toContain("损坏");
    expect(localStorage.getItem(key)).toBe("{");
    expect(onSend).not.toHaveBeenCalled();
  });
});
