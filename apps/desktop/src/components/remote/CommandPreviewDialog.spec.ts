// @vitest-environment happy-dom
import { createApp, h, nextTick, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CommandPreviewDialog from "./CommandPreviewDialog.vue";

const copy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: copy }));

let app: App;
let root: HTMLElement;
const onSend = vi.fn();
const onClose = vi.fn();
const target = ref<{ id: string; name: string }>();
async function flush() {
  for (let i = 0; i < 6; i++) await nextTick();
}
async function mount(content: string) {
  app = createApp(() => h(CommandPreviewDialog, { name: "查看日志", content, target: target.value, onSend, onClose }));
  app.mount(root);
  await flush();
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
function button(label: string) {
  const node = [...dialog().querySelectorAll("button")].find(el => el.textContent?.trim() === label);
  if (!node) throw new Error("找不到按钮 " + label);
  return node;
}
async function fill(value: string) {
  const input = dialog().querySelector<HTMLInputElement>('input[aria-label="目录"]')!;
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await flush();
}

beforeEach(() => {
  vi.resetAllMocks();
  target.value = { id: "one", name: "开发机" };
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(async () => {
  app.unmount();
  root.remove();
  await flush();
});

describe("terminal command preview", () => {
  it("fills a single-line command with only the manually entered variables and no Enter", async () => {
    await mount("echo ${{目录}} ${{目录}}");
    expect(button("填入终端").disabled).toBe(true);
    expect(button("复制命令").disabled).toBe(true);
    expect(dialog().querySelectorAll("input")).toHaveLength(1);
    await fill("demo");
    expect(dialog().querySelector("pre")?.textContent).toBe("echo demo demo");
    expect(onSend).not.toHaveBeenCalled();
    button("填入终端").click();
    await flush();
    expect(onSend).toHaveBeenCalledExactlyOnceWith("one", "echo demo demo", false);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("never fills multiple lines and requires explicit execution confirmation", async () => {
    await mount("pwd\r\ndate");
    expect(button("填入终端").disabled).toBe(true);
    button("执行命令").click();
    await flush();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("开发机");
    button("返回修改").click();
    await flush();
    expect(onSend).not.toHaveBeenCalled();
    button("执行命令").click();
    await flush();
    button("确认执行").click();
    button("确认执行").click();
    await flush();
    expect(onSend).toHaveBeenCalledExactlyOnceWith("one", "pwd\ndate", true);
  });

  it("permanently invalidates an approval if its target is disconnected or replaced", async () => {
    await mount("pwd");
    button("执行命令").click();
    await flush();
    target.value = { id: "two", name: "其他终端" };
    await flush();
    target.value = { id: "one", name: "开发机" };
    await flush();
    expect(button("执行命令").disabled).toBe(true);
    expect(button("填入终端").disabled).toBe(true);
    expect(dialog().textContent).not.toContain("确认执行");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("allows local preview and copying without a session, with visible failure and retry", async () => {
    target.value = undefined;
    await mount("echo ${{目录}}");
    await fill("temp");
    expect(button("执行命令").disabled).toBe(true);
    expect(button("填入终端").disabled).toBe(true);
    copy.mockRejectedValueOnce(new Error("unavailable"));
    button("复制命令").click();
    await flush();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("复制失败");
    button("复制命令").click();
    await flush();
    expect(copy).toHaveBeenLastCalledWith("echo temp");
    expect(button("已复制")).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("disables all actions for invalid commands and surfaces failed sends", async () => {
    await mount("echo ${{目录}}");
    await fill("test\u001b");
    expect(button("执行命令").disabled).toBe(true);
    expect(button("填入终端").disabled).toBe(true);
    expect(button("复制命令").disabled).toBe(true);
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("控制字符");
    await fill("src");
    onSend.mockRejectedValueOnce(new Error("会话已结束"));
    button("执行命令").click();
    await flush();
    button("确认执行").click();
    await flush();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("会话已结束");
    expect(dialog().textContent).not.toContain("确认执行");
    expect(onClose).not.toHaveBeenCalled();
  });
});
