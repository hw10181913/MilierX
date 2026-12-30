// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SftpPane from "./SftpPane.vue";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), open: vi.fn(), save: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open, save: mocks.save }));

let root: HTMLDivElement;
let app: App;
const file = (name: string, isDir = false) => ({ name, isDir, size: 12, isSymlink: false, modified: null });
const list = (path: string) => ({
  path: path === "." ? "/home" : path,
  entries: path === "." ? [file("bin", true), file("test.txt")] : [file("nested", true), file("test.txt"), file("child.log")],
});
async function flush() {
  for (let i = 0; i < 4; i++) await nextTick();
}
function button(label: string) {
  return root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"], button[title="${label}"]`)!;
}
function select(path: string) {
  root.querySelector<HTMLButtonElement>(`[data-file-path="${path}"] button:last-child`)!.click();
}
function input(label: string, value: string) {
  const element = root.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  element.value = value;
  element.dispatchEvent(new Event("input"));
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.invoke.mockImplementation(async (name, args) => name === "milierx_sftp_list" ? list(args.path) : undefined);
  root = document.createElement("div");
  document.body.append(root);
});
async function mount(sftpPath?: string, terminalDirectory?: string) {
  const terminal = reactive({ terminalDirectory, terminalDirectoryRevision: 0 });
  const onHomeDirectory = vi.fn();
  app = createApp(() => h(SftpPane, { sessionId: "sftp-fixture", sftpPath, ...terminal, onHomeDirectory }));
  app.mount(root);
  await flush();
  return { terminal, onHomeDirectory };
}
afterEach(() => { app.unmount(); root.remove(); });

describe("SFTP starting directory", () => {
  it("lists the SSH profile's starting path without sending a terminal command", async () => {
    await mount("/srv/测试 数据");
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_sftp_list", { sessionId: "sftp-fixture", path: "/srv/测试 数据" });
    expect(root.querySelector('[data-file-path="/srv/测试 数据/child.log"]')).toBeTruthy();
    expect(button("上传文件").disabled).toBe(false);
    button("主目录").click();
    await flush();
    expect(root.querySelector('[data-file-path="/home/bin"]')).toBeTruthy();
  });

  it("uses the home directory when the configured path is blank", async () => {
    await mount("  ");
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_sftp_list", { sessionId: "sftp-fixture", path: "." });
  });

  it("lets the user correct a relative starting directory before the first request", async () => {
    await mount("relative/path");
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("绝对路径");
    input("远程路径", "/srv");
    button("刷新目录").click();
    await flush();
    expect(root.querySelector('[data-file-path="/srv/child.log"]')).toBeTruthy();
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it("keeps a failed path retryable and prevents writing until a directory is open", async () => {
    mocks.invoke.mockRejectedValueOnce("权限不足");
    await mount("/restricted");
    const alert = root.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("无法打开 /restricted");
    expect(alert.textContent).toContain("权限不足");
    expect(root.querySelector<HTMLInputElement>('input[aria-label="远程路径"]')?.value).toBe("/restricted");
    expect(button("上传文件").disabled).toBe(true);
    expect(button("新建文件夹").disabled).toBe(true);
    alert.querySelector("button")!.click();
    await flush();
    expect(mocks.invoke).toHaveBeenLastCalledWith("milierx_sftp_list", { sessionId: "sftp-fixture", path: "." });
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(button("新建文件夹").disabled).toBe(false);
  });

  it("ignores an initial listing that arrives after a manual navigation", async () => {
    let resolve!: (result: unknown) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    await mount("/slow");
    button("主目录").click();
    await flush();
    resolve(list("/slow"));
    await flush();
    expect(root.querySelector('[data-file-path="/home/bin"]')).toBeTruthy();
    expect(root.querySelector('[data-file-path="/slow/child.log"]')).toBeNull();
  });
});

describe("SFTP follows the current terminal directory", () => {
  const currentPath = () => root.querySelector<HTMLInputElement>('input[aria-label="远程路径"]')!.value;
  it("prefers the terminal directory, reports home and deduplicates unchanged listings", async () => {
    const { terminal, onHomeDirectory } = await mount("/initial", "/root");
    expect(button("跟随终端目录").getAttribute("aria-pressed")).toBe("true");
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_sftp_list", { sessionId: "sftp-fixture", path: "/root" });
    terminal.terminalDirectory = ".";
    await flush();
    expect(onHomeDirectory).toHaveBeenCalledWith("/home");
    terminal.terminalDirectory = "/home";
    await flush();
    terminal.terminalDirectoryRevision++;
    await flush();
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    button("上级目录").click();
    await flush();
    expect(currentPath()).toBe("/");
    terminal.terminalDirectoryRevision++;
    await flush();
    expect(currentPath()).toBe("/home");
    expect(mocks.invoke).toHaveBeenCalledTimes(4);
  });

  it("pauses mid-request, preserves manual navigation and catches up when re-enabled", async () => {
    const { terminal } = await mount();
    let resolve!: (result: unknown) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    terminal.terminalDirectory = "/slow";
    await flush();
    button("跟随终端目录").click();
    await flush();
    expect(button("跟随终端目录").getAttribute("aria-pressed")).toBe("false");
    resolve(list("/slow"));
    await flush();
    expect(currentPath()).toBe("/home");
    button("上级目录").click();
    await flush();
    terminal.terminalDirectory = "/srv/文 件";
    await flush();
    expect(currentPath()).toBe("/");
    expect(mocks.invoke).toHaveBeenCalledTimes(3);
    button("跟随终端目录").click();
    await flush();
    expect(root.querySelector('[data-file-path="/srv/文 件/child.log"]')).toBeTruthy();
  });

  it("discards a stale response on a quick return to the current directory and preserves the last good listing on denial", async () => {
    const { terminal } = await mount();
    let resolve!: (result: unknown) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    terminal.terminalDirectory = "/slow";
    await flush();
    terminal.terminalDirectory = "/home";
    await flush();
    resolve(list("/slow"));
    await flush();
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(currentPath()).toBe("/home");
    mocks.invoke.mockRejectedValueOnce("权限不足");
    terminal.terminalDirectory = "/restricted";
    await flush();
    expect(currentPath()).toBe("/home");
    expect(root.querySelector('[data-file-path="/home/bin"]')).toBeTruthy();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("无法打开 /restricted");
    terminal.terminalDirectoryRevision++;
    await flush();
    expect(currentPath()).toBe("/restricted");
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it("resolves a home-relative path on SFTP once and ignores invalid paths", async () => {
    const { terminal } = await mount("/initial");
    mocks.invoke.mockResolvedValueOnce(list("/home/项目"));
    terminal.terminalDirectory = "./项目";
    await flush();
    expect(mocks.invoke).toHaveBeenLastCalledWith("milierx_sftp_list", { sessionId: "sftp-fixture", path: "./项目" });
    terminal.terminalDirectoryRevision++;
    await flush();
    for (const value of ["unsafe", "/bad\npath", "/bad\0path", ""]) {
      terminal.terminalDirectory = value;
      await flush();
    }
    expect(currentPath()).toBe("/home/项目");
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
  });

  it("defers navigation while editing a path and keeps a rename tied to its source directory", async () => {
    const { terminal } = await mount();
    input("远程路径", "/still typing");
    terminal.terminalDirectory = "/next";
    await flush();
    expect(currentPath()).toBe("/still typing");
    root.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flush();
    expect(currentPath()).toBe("/next");
    select("/next/test.txt");
    await flush();
    button("重命名").click();
    await flush();
    terminal.terminalDirectory = "/final";
    await flush();
    expect(currentPath()).toBe("/next");
    input("新名称", "new.txt");
    root.querySelector("form[role=dialog]")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(mocks.invoke).toHaveBeenCalledWith("milierx_sftp_mutate", expect.objectContaining({ path: "/next/test.txt", target: "/next/new.txt" }));
    expect(currentPath()).toBe("/final");
  });

  it("resumes at the newest terminal location after leaving the path bar", async () => {
    const { terminal } = await mount();
    const field = root.querySelector<HTMLInputElement>('input[aria-label="远程路径"]')!;
    field.focus();
    input("远程路径", "/typing");
    terminal.terminalDirectory = "/first";
    await flush();
    terminal.terminalDirectory = "/second";
    await flush();
    expect(currentPath()).toBe("/typing");
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    field.blur();
    await flush();
    expect(currentPath()).toBe("/second");
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
  });

  it("uses the original upload target even if the shell changes directory during file selection", async () => {
    const { terminal } = await mount();
    let pick!: (result: string) => void;
    mocks.open.mockImplementationOnce(() => new Promise(done => { pick = done; }));
    button("上传文件").click();
    terminal.terminalDirectory = "/new";
    await flush();
    expect(currentPath()).toBe("/home");
    pick("fixture/example.txt");
    await flush();
    expect(mocks.invoke).toHaveBeenCalledWith("milierx_sftp_transfer", expect.objectContaining({ remotePath: "/home/example.txt" }));
    expect(currentPath()).toBe("/new");
  });
});

describe("SFTP directory navigation", () => {
  beforeEach(async () => { await mount(); });

  it("only expands requested folders, filters visible descendants and clears hidden selections", async () => {
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("milierx_sftp_list", { sessionId: "sftp-fixture", path: "." });
    button("展开 bin").click();
    await flush();
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    input("筛选文件", "child");
    await flush();
    expect(root.querySelectorAll("[data-file-path]")).toHaveLength(2);
    select("/home/bin/child.log");
    await flush();
    expect(button("下载文件").disabled).toBe(false);
    button("折叠 bin").click();
    await flush();
    expect(button("下载文件").disabled).toBe(true);
    input("筛选文件", "");
    button("列表视图").click();
    await flush();
    expect(button("展开 bin")).toBeNull();
    expect(root.textContent).toContain("大小");
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
  });

  it("uses full nested paths when downloading, uploading and renaming", async () => {
    button("展开 bin").click();
    await flush();
    select("/home/bin/test.txt");
    await flush();
    mocks.save.mockResolvedValue("fixture/download.txt");
    button("下载文件").click();
    await flush();
    expect(mocks.invoke).toHaveBeenCalledWith("milierx_sftp_transfer", expect.objectContaining({ remotePath: "/home/bin/test.txt", direction: "download" }));
    button("重命名").click();
    await flush();
    input("新名称", "new.txt");
    root.querySelector("form[role=dialog]")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(mocks.invoke).toHaveBeenCalledWith("milierx_sftp_mutate", expect.objectContaining({ path: "/home/bin/test.txt", target: "/home/bin/new.txt" }));
    select("/home/bin");
    await flush();
    mocks.open.mockResolvedValue("fixture/upload.txt");
    button("上传文件").click();
    await flush();
    expect(mocks.invoke).toHaveBeenCalledWith("milierx_sftp_transfer", expect.objectContaining({ remotePath: "/home/bin/upload.txt", overwrite: false }));
  });

  it("discards a stale branch after collapse and keeps a failed folder retryable", async () => {
    let resolve!: (result: unknown) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    button("展开 bin").click();
    await flush();
    button("折叠 bin").click();
    await flush();
    mocks.invoke.mockRejectedValueOnce("权限不足");
    button("展开 bin").click();
    await flush();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("权限不足");
    button("展开 bin").click();
    await flush();
    resolve({ path: "/home/bin", entries: [file("stale")] });
    await flush();
    expect(root.textContent).toContain("child.log");
    expect(root.textContent).not.toContain("stale");
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it("cancels stale path results and clears the old tree after navigation", async () => {
    button("展开 bin").click();
    await flush();
    let resolve!: (result: unknown) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    input("远程路径", "/late");
    button("刷新目录").click();
    await flush();
    input("远程路径", "/next");
    button("刷新目录").click();
    await flush();
    resolve(list("/late"));
    await flush();
    expect(root.querySelector('[data-file-path="/next/child.log"]')).toBeTruthy();
    expect(root.querySelector('[data-file-path="/home/bin/child.log"]')).toBeNull();
  });
});
