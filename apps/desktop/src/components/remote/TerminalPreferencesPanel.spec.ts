// @vitest-environment happy-dom
import { createApp, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readTerminalAppearance, type TerminalDisplay } from "@/lib/remote/terminalThemes";
import RemoteWorkspace from "./RemoteWorkspace.vue";
import TerminalPreferencesPanel from "./TerminalPreferencesPanel.vue";

const invoke = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/components/remote/TerminalPane.vue", () => ({
  default: {
    props: ["display"], inheritAttrs: false,
    setup: (props: { display: TerminalDisplay }) => () => h("div", { "data-terminal-size": props.display.fontSize }),
  },
}));

let root: HTMLElement;
let app: App;
const key = "milierx.host-table.v1";
beforeEach(() => {
  invoke.mockClear();
  localStorage.clear();
  root = document.createElement("div");
  document.body.append(root);
  app = createApp(() => h("div", [h(RemoteWorkspace, { active: true }), h(TerminalPreferencesPanel)]));
  app.mount(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  app.unmount();
  root.remove();
  localStorage.clear();
});

function button(name: string, scope: ParentNode = root) {
  const found = [...scope.querySelectorAll("button")].find(el => el.textContent?.trim() === name || el.getAttribute("aria-label") === name);
  if (!found) throw new Error("Missing button " + name);
  return found;
}

describe("terminal preferences", () => {
  it("shares column, compact and monitoring changes with the workspace without opening a connection", async () => {
    const panel = root.querySelector('[data-settings-search-id="terminal-host-list"]')!;
    const [compact, monitor] = panel.querySelectorAll<HTMLButtonElement>('[role="switch"]');
    const info = panel.querySelector<HTMLInputElement>('[aria-label="显示信息列"]')!;
    const note = panel.querySelector<HTMLInputElement>('[aria-label="显示备注列"]')!;
    expect(localStorage.getItem(key)).toBeNull();
    button("显示主机信息").click();
    await nextTick();
    expect(monitor!.getAttribute("aria-checked")).toBe("true");
    compact!.click();
    note.click();
    info.click();
    await nextTick();
    expect(root.querySelector(".host-table.dense")).toBeTruthy();
    expect(root.querySelector(".note-column, .info-column")).toBeNull();
    expect(monitor!.disabled).toBe(true);
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ note: false, info: false, compact: true, monitoring: true });
    info.click();
    await nextTick();
    expect(button("显示主机信息").getAttribute("aria-checked")).toBe("true");
    button("恢复列表默认值").click();
    await nextTick();
    expect(root.querySelector(".host-table.dense")).toBeNull();
    expect(root.querySelector(".note-column")).toBeTruthy();
    expect(button("显示主机信息").getAttribute("aria-checked")).toBe("false");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("reports an unavailable preference store and clears the warning on a successful save", async () => {
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new Error("quota"); });
    const checkbox = root.querySelector<HTMLInputElement>('[aria-label="显示系统列"]')!;
    checkbox.click();
    await nextTick();
    expect(root.querySelector(".system-column")).toBeNull();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("无法保存列表设置");
    expect(localStorage.getItem(key)).toBeNull();
    checkbox.click();
    await nextTick();
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(JSON.parse(localStorage.getItem(key)!).system).toBe(true);
  });

  it.each(["取消", "保存配色"])("keeps the open terminal and applies display changes only on save (%s)", async action => {
    button("新建本地终端").click();
    await nextTick();
    const terminal = root.querySelector("[data-terminal-size]");
    expect(terminal?.getAttribute("data-terminal-size")).toBe("14");
    const panel = root.querySelector('[data-settings-search-id="terminal-display"]')!;
    button("调整配色与字体", panel).click();
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    const dialog = document.querySelector('[role="dialog"]')!;
    const size = dialog.querySelector<HTMLInputElement>('input[type="number"]')!;
    size.value = "19";
    size.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    expect(terminal?.getAttribute("data-terminal-size")).toBe("14");
    button(action, dialog).click();
    await nextTick();
    const expected = action === "取消" ? 14 : 19;
    expect(readTerminalAppearance().display.fontSize).toBe(expected);
    expect(panel.textContent).toContain(expected + " px");
    expect(root.querySelector("[data-terminal-size]")).toBe(terminal);
    expect(terminal?.getAttribute("data-terminal-size")).toBe(String(expected));
  });
});
