// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import type { LibraryEntry, LibraryKind } from "@/lib/remote/terminalLibrary";
import LibraryEntryDialog from "./LibraryEntryDialog.vue";

let app: App;
let root: HTMLElement;
const save = vi.fn();
const close = vi.fn();
const groups = [{ id: "g1", name: "默认" }, { id: "g2", name: "测试" }];
const entry: LibraryEntry = { id: "sample", groupId: "g2", name: "测试条目", content: "hello", remark: "仅测试", updatedAt: 0, pinned: true };
async function flush() {
  for (let i = 0; i < 5; i++) await nextTick();
}
async function mount(kind: LibraryKind, item?: LibraryEntry) {
  app = createApp(() => h(LibraryEntryDialog, { kind, entry: item, groupId: "g1", groups, onSave: save, onClose: close }));
  app.mount(root);
  await flush();
}
function field(label: string) {
  return document.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('[aria-label="' + label + '"]')!;
}
function button(text: string) {
  const button = [...document.querySelectorAll("button")].find(el => el.textContent?.trim() === text || el.getAttribute("aria-label") === text);
  if (!button) throw new Error("找不到按钮 " + text);
  return button;
}
function input(label: string, value: string) {
  const el = field(label);
  el.value = value;
  el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
}
beforeEach(() => {
  save.mockReset(); close.mockReset();
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(async () => {
  app.unmount();
  root.remove();
  await flush();
});

describe("terminal command and note editor", () => {
  it("shows syntax help and saves unchanged multiline template text without resolving placeholders", async () => {
    await mount("command");
    expect(document.querySelector('[role=dialog]')?.getAttribute("aria-label")).toBe("新建命令");
    button("支持变量").click();
    await flush();
    expect(button("支持变量").getAttribute("aria-expanded")).toBe("true");
    expect(document.body.textContent).toContain("${{date:YYYYMMDD}}");
    const content = "echo ${{项目}}\necho ${{date:YYYYMMDD}}";
    input("分组", "g2");
    input("名称", "  项目日期  ");
    input("命令", content);
    input("备注", "分支说明");
    button("保存").click();
    expect(save).toHaveBeenCalledExactlyOnceWith({ name: "项目日期", groupId: "g2", content, remark: "分支说明" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps blank drafts and invalid templates in the editor with inline errors", async () => {
    await mount("command");
    button("保存").click();
    await flush();
    expect(field("名称").getAttribute("aria-invalid")).toBe("true");
    input("名称", "显示日期");
    input("命令", "echo ${{date");
    button("保存").click();
    await flush();
    expect(field("命令").getAttribute("aria-invalid")).toBe("true");
    expect(document.querySelector('[role=alert]')?.textContent).toContain("变量");
    expect(save).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it("allows correcting a save failure without losing edits or overwriting the original entry", async () => {
    await mount("command", entry);
    expect(field("分组").value).toBe("g2");
    save.mockImplementationOnce(() => { throw new Error("存储空间不足"); });
    input("命令", "echo test");
    button("保存").click();
    await flush();
    expect(close).not.toHaveBeenCalled();
    expect(document.querySelector('[role=alert]')?.textContent).toBe("存储空间不足");
    expect(field("命令").value).toBe("echo test");
    expect(entry.content).toBe("hello");
    button("保存").click();
    expect(save).toHaveBeenLastCalledWith({ name: entry.name, id: entry.id, groupId: entry.groupId, content: "echo test", remark: entry.remark });
    expect(close).toHaveBeenCalledOnce();
  });

  it("previews only safe note text and structural elements and does not parse command placeholders", async () => {
    await mount("note");
    const text = "# 测试\n\n**重点**\n\n- 条目\n\n[外部链接](https://example.test)\n\n![图片](https://example.test/image.png)\n\n<img src='untrusted'>\n\n${{...}}";
    input("标题", "部署记录");
    input("正文", text);
    button("预览").click();
    await flush();
    const article = document.querySelector("article")!;
    expect(article.querySelector("h1")?.textContent).toBe("测试");
    expect(article.querySelector("li")?.textContent).toBe("条目");
    expect(article.querySelector("strong")?.textContent).toBe("重点");
    expect(article.querySelector("img, a, iframe, script, [src], [href]")).toBeNull();
    expect(article.textContent).toContain("外部链接");
    expect(article.textContent).toContain("<img src='untrusted'>");
    button("编辑").click();
    await flush();
    expect(field("正文").value).toBe(text);
    field("正文").dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(save).toHaveBeenCalledExactlyOnceWith({ name: "部署记录", groupId: "g1", content: text, remark: "" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("protects unsaved drafts on cancel or closing, and permits resuming and discarding", async () => {
    await mount("note", entry);
    input("正文", "新内容");
    button("关闭编辑笔记").click();
    await flush();
    expect(close).not.toHaveBeenCalled();
    button("继续编辑").click();
    await flush();
    expect(field("正文").value).toBe("新内容");
    button("取消").click();
    await flush();
    button("放弃更改").click();
    expect(close).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
  });

  it("closes unmodified entries without prompting", async () => {
    await mount("note", entry);
    button("取消").click();
    expect(close).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
  });
});
