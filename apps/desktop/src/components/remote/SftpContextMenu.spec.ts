// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localFileName, shellPath } from "@/lib/remote/sftpActions";
import SftpPane from "./SftpPane.vue";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(), open: vi.fn(), save: vi.fn(), clipboard: vi.fn(), send: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open, save: mocks.save }));
vi.mock("@tauri-apps/api/path", () => ({ desktopDir: async () => "D:/Desktop", join: async (...parts: string[]) => parts.join("/") }));
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: mocks.clipboard }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

let app: App;
let root: HTMLDivElement;
let session: { active: boolean; terminalDirectory: string };
const file = "demo.txt";
const folder = "子目录";
function entry(name: string, isDir = false) {
  return { name, isDir, mode: isDir ? 0o750 : 0o640, isSymlink: false, size: 3, modified: null };
}
const listing = (path: string) => ({ path, entries: path === "/home" ? [entry(file), entry(folder, true)] : [entry("nested.txt")] });
const requests = (name: string) => mocks.invoke.mock.calls.filter(([cmd]) => cmd === "milierx_sftp_" + name).map(([, args]) => args);
const list = () => root.querySelector<HTMLElement>('[aria-label="远程文件列表"]')!;
const row = (name: string) => root.querySelector<HTMLButtonElement>('[data-file-path="/home/' + name + '"] button:last-child')!;
const menuItem = (label: string) => document.querySelector<HTMLElement>('[role="menuitem"][aria-label="' + label + '"]');
const dialog = () => root.querySelector<HTMLFormElement>('[role="dialog"]');
async function show(name?: string) {
  const target = name ? row(name) : list();
  target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 30, clientY: 210 }));
  await vi.waitFor(() => expect(menuItem("刷新")).toBeTruthy());
}
async function choose(label: string, group?: string) {
  if (group) {
    menuItem(group)!.click();
    await vi.waitFor(() => expect(menuItem(label)).toBeTruthy());
  }
  menuItem(label)!.click();
  await vi.waitFor(() => expect(menuItem("刷新")).toBeNull());
}
function key(element: HTMLElement, key: string, extra: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, ...extra });
  element.dispatchEvent(event);
  return event.defaultPrevented;
}
function confirm(value?: string) {
  if (value !== undefined) {
    const input = dialog()!.querySelector("input")!;
    input.value = value;
    input.dispatchEvent(new Event("input"));
  }
  dialog()!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}
beforeEach(async () => {
  vi.resetAllMocks();
  mocks.invoke.mockImplementation(async (command, args) => command === "milierx_sftp_list" ? listing(args.path) : undefined);
  root = document.createElement("div");
  document.body.append(root);
  session = reactive({ active: true, terminalDirectory: "/home" });
  app = createApp(() => h(SftpPane, { sessionId: "isolated", sendCommand: mocks.send, ...session }));
  app.mount(root);
  await vi.waitFor(() => expect(row(file)).toBeTruthy());
});
afterEach(() => {
  app.unmount();
  root.remove();
});

describe("SFTP right-click actions", () => {
  it("selects the item under the pointer, not a previously selected folder", async () => {
    row(folder).click();
    await show(file);
    expect(row(file).getAttribute("aria-pressed")).toBe("true");
    expect(row(folder).getAttribute("aria-pressed")).toBe("false");
    await choose("复制路径");
    expect(mocks.clipboard).toHaveBeenLastCalledWith("/home/demo.txt");
    await show(folder);
    await choose("复制文件名", "其他");
    expect(mocks.clipboard).toHaveBeenLastCalledWith(folder);
    expect(requests("mutate")).toHaveLength(0);
  });

  it("clears selection on blank space and only offers directory actions", async () => {
    row(file).click();
    await show();
    expect(menuItem("其他")).toBeNull();
    expect(menuItem("删除")).toBeNull();
    expect(menuItem("粘贴")?.hasAttribute("data-disabled")).toBe(true);
    await choose("文件", "新建");
    confirm("报告.txt");
    expect(requests("mutate")).toEqual([{ operation: "createFile", path: "/home/报告.txt", sessionId: "isolated", target: null }]);
  });

  it("keeps a folder target in list view while a later terminal path is waiting", async () => {
    root.querySelector<HTMLButtonElement>('button[aria-label="列表视图"]')!.click();
    await nextTick();
    await show(folder);
    session.terminalDirectory = "/later";
    await nextTick();
    expect(requests("list")).toHaveLength(1);
    await choose("文件夹", "新建");
    confirm("new");
    expect(requests("mutate")[0]).toMatchObject({ operation: "mkdir", path: "/home/子目录/new" });
    await vi.waitFor(() => expect(requests("list").slice(-1)[0]?.path).toBe("/later"));
  });

  it("uses the clicked folder for folder uploads and supports a desktop download without replacement", async () => {
    mocks.open.mockResolvedValue("D:/data/new");
    await show(folder);
    await choose("文件夹", "上传");
    expect(requests("transfer")[0]).toMatchObject({ direction: "uploadDir", localPath: "D:/data/new", remotePath: "/home/子目录/new", overwrite: false });
    await show(file);
    await choose("下载到桌面", "其他");
    await vi.waitFor(() => expect(requests("transfer")[1]).toMatchObject({
      direction: "download", remotePath: "/home/demo.txt", localPath: "D:/Desktop/demo.txt", overwrite: false,
    }));
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("downloads a directory into a selected parent and never merges existing folders", async () => {
    mocks.open.mockResolvedValue("D:/temp");
    await show(folder);
    await choose("下载");
    await vi.waitFor(() => expect(requests("transfer")[0]).toMatchObject({
      direction: "downloadDir", remotePath: "/home/子目录", localPath: "D:/temp/子目录", overwrite: false,
    }));
  });

  it("validates octal permissions before invoking SFTP", async () => {
    await show(file);
    await choose("修改权限", "其他");
    expect(dialog()!.querySelector("input")!.value).toBe("640");
    confirm("789");
    await nextTick();
    expect(requests("mutate")).toEqual([]);
    expect(dialog()!.textContent).toContain("八进制");
    confirm("0644");
    expect(requests("mutate")[0]).toMatchObject({ operation: "chmod", path: "/home/demo.txt", target: "0644" });
  });

  it("ends the popup when its pane is no longer active", async () => {
    await show(file);
    session.active = false;
    await vi.waitFor(() => expect(menuItem("刷新")).toBeNull());
    expect(key(row(file), "Delete")).toBe(false);
    expect(requests("mutate")).toEqual([]);
  });

  it("handles Shift+F10, keyboard copy and paste without dispatching clipboard shortcuts to the app", async () => {
    expect(key(row(file), "F10", { shiftKey: true })).toBe(true);
    await vi.waitFor(() => expect(menuItem("复制")).toBeTruthy());
    expect(key(menuItem("复制")!, "c", { ctrlKey: true })).toBe(true);
    await nextTick();
    expect(key(row(folder), "v", { ctrlKey: true })).toBe(true);
    expect(requests("mutate")).toEqual([{ sessionId: "isolated", operation: "copy", path: "/home/demo.txt", target: "/home/子目录/demo.txt" }]);
    expect(mocks.clipboard).not.toHaveBeenCalled();
  });

  it("cancels a deletion with Escape, then requires explicit confirmation on the intended item", async () => {
    key(row(folder), "Delete");
    await nextTick();
    expect(dialog()!.textContent).toContain("/home/子目录");
    key(dialog()!, "Escape");
    await nextTick();
    expect(dialog()).toBeNull();
    expect(requests("mutate")).toEqual([]);
    await show(file);
    await choose("删除");
    expect(requests("mutate")).toEqual([]);
    confirm();
    expect(requests("mutate")[0]).toMatchObject({ operation: "removeFile", path: "/home/demo.txt" });
  });

  it("keeps a refused archive name editable and does not drop the ZIP extension on retry", async () => {
    await show(folder);
    await choose("压缩", "其他");
    expect(dialog()!.querySelector("input")!.value).toBe("子目录.zip");
    mocks.invoke.mockRejectedValueOnce("已存在");
    confirm();
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("已存在"));
    confirm("另一个名称");
    expect(requests("mutate")[1]).toMatchObject({ operation: "compress", path: "/home/子目录", target: "/home/另一个名称.zip" });
  });

  it("avoids a transfer when the native directory picker is cancelled", async () => {
    mocks.open.mockResolvedValue(null);
    await show(folder);
    await choose("下载");
    await vi.waitFor(() => expect(mocks.open).toHaveBeenCalledOnce());
    expect(requests("transfer")).toEqual([]);
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it("quotes remote paths and fills the terminal without execution", async () => {
    await show(file);
    await choose("填入路径", "终端");
    expect(mocks.send).toHaveBeenLastCalledWith("'/home/demo.txt'", false);
    await show(folder);
    await choose("填入切换目录命令", "终端");
    expect(mocks.send).toHaveBeenLastCalledWith("cd -- '/home/子目录'", false);
    expect(shellPath("/home/a'b $file")).toBe("'/home/a'\\''b $file'");
    for (const path of ["/home/a\nb", "/home/\u001btest", "/home/\u202e"]) expect(() => shellPath(path)).toThrow();
  });

  it("refuses unsafe local file names", () => {
    for (const name of ["", ".", "..", "x\\y", "a:b", "a/b", "a.", "CON", "nul.txt", "COM2.log", "aux .csv"]) {
      expect(() => localFileName(name)).toThrow();
    }
    expect(localFileName("示例 数据.bin")).toBe("示例 数据.bin");
  });

  it("keeps cut data after a refused move and clears it after success", async () => {
    key(row(file), "x", { ctrlKey: true });
    mocks.invoke.mockRejectedValueOnce("同名项目");
    key(row(folder), "v", { ctrlKey: true });
    await vi.waitFor(() => expect(root.textContent).toContain("同名项目"));
    key(row(folder), "v", { ctrlKey: true });
    await vi.waitFor(() => expect(requests("list")).toHaveLength(2));
    key(row(folder), "v", { ctrlKey: true });
    expect(requests("mutate")).toHaveLength(2);
    expect(requests("mutate")[1]).toMatchObject({ operation: "rename", path: "/home/demo.txt", target: "/home/子目录/demo.txt" });
    expect(mocks.clipboard).not.toHaveBeenCalled();
  });

  it("prompts for a copy name in the original directory and protects the original", async () => {
    key(row(file), "c", { metaKey: true });
    key(list(), "v", { metaKey: true });
    await nextTick();
    expect(dialog()!.querySelector("input")!.value).toBe("demo - 副本.txt");
    confirm("demo.txt");
    await nextTick();
    expect(requests("mutate")).toEqual([]);
    confirm("second.txt");
    expect(requests("mutate")[0]).toMatchObject({ operation: "copy", path: "/home/demo.txt", target: "/home/second.txt" });
  });

  it("refuses recursive folder pastes and leaves ordinary text shortcuts alone", async () => {
    key(row(folder), "c", { ctrlKey: true });
    key(row(folder), "v", { ctrlKey: true });
    await vi.waitFor(() => expect(root.textContent).toContain("子目录。"));
    expect(requests("mutate")).toEqual([]);
    expect(key(root.querySelector("input")!, "c", { ctrlKey: true })).toBe(false);
    expect(key(root.querySelector("input")!, "Delete")).toBe(false);
  });
});
