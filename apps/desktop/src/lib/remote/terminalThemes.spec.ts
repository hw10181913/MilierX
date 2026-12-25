// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import TerminalAppearanceDialog from "@/components/remote/TerminalAppearanceDialog.vue";
import { defaultTerminalDisplay, readTerminalAppearance, saveTerminalAppearance, terminalFonts, terminalPresets } from "./terminalThemes";

const key = "milierx.terminal-appearance.v1";
const display = { fontFamily: terminalFonts.Consolas, fontSize: 18, scrollback: 0, cursorBlink: false };
let app: App | undefined;
let root: HTMLDivElement;
beforeEach(() => {
  localStorage.clear();
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  app?.unmount();
  app = undefined;
  root.remove();
  localStorage.clear();
});

describe("terminal appearance", () => {
  it("migrates legacy colors without changing the current terminal defaults", () => {
    localStorage.setItem(key, JSON.stringify({ preset: "nord", customTheme: { red: "#a12345" } }));
    const saved = readTerminalAppearance();
    expect(saved.theme).toEqual(terminalPresets.nord.theme);
    expect(saved.customTheme?.red).toBe("#a12345");
    expect(saved.display).toEqual(defaultTerminalDisplay);
    saved.display.scrollback = 100;
    expect(readTerminalAppearance().display.scrollback).toBe(10000);
  });

  it("retains display options and zero scrollback when older callers change only colors", () => {
    saveTerminalAppearance({ ...readTerminalAppearance(), display });
    saveTerminalAppearance({ preset: "custom", theme: { ...terminalPresets.light.theme, red: "#ffaa44" } });
    expect(readTerminalAppearance()).toMatchObject({ preset: "custom", theme: { red: "#ffaa44" }, display });
  });

  it("validates corrupted fields independently, including arbitrary font values", () => {
    localStorage.setItem(key, JSON.stringify({ preset: "light", display: {
      fontFamily: "url(unsafe)", fontSize: 18.5, scrollback: 100001, cursorBlink: false,
    } }));
    expect(readTerminalAppearance()).toMatchObject({ preset: "light", display: { ...defaultTerminalDisplay, cursorBlink: false } });
    localStorage.setItem(key, "broken");
    expect(readTerminalAppearance().display).toEqual(defaultTerminalDisplay);
  });
});

async function openDialog() {
  root.querySelector("button")!.click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
  await nextTick();
  return document.querySelector<HTMLElement>('[role="dialog"]')!;
}
function button(dialog: HTMLElement, name: string) {
  const target = [...dialog.querySelectorAll("button")].find(button => button.textContent?.trim() === name);
  if (!target) throw new Error(`Missing button ${name}`);
  return target;
}
function change(element: HTMLInputElement | HTMLSelectElement, value: string) {
  element.value = value;
  element.dispatchEvent(new Event(element.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
}
describe("terminal appearance dialog", () => {
  it("previews changes in isolation and persists them together with a custom palette", async () => {
    const appearance = readTerminalAppearance();
    const onSaved = vi.fn();
    app = createApp({ render: () => h(TerminalAppearanceDialog, { appearance, onSaved }) });
    app.mount(root);
    const dialog = await openDialog();
    const [preset, font] = dialog.querySelectorAll("select");
    const [size, scrollback] = dialog.querySelectorAll<HTMLInputElement>('input[type="number"]');
    change(font!, display.fontFamily);
    change(size!, "18");
    change(scrollback!, "0");
    dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    change(preset!, "custom");
    await nextTick();
    change(dialog.querySelector<HTMLInputElement>('input[type="color"]')!, "#123456");
    change(preset!, "nord");
    await nextTick();
    change(preset!, "custom");
    await nextTick();
    expect(dialog.querySelector<HTMLElement>('[aria-label="配色预览"]')?.style.fontSize).toBe("18px");
    expect(appearance.display).toEqual(defaultTerminalDisplay);
    expect(localStorage.getItem(key)).toBeNull();
    button(dialog, "保存配色").click();
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ display, preset: "custom" }));
    expect(readTerminalAppearance()).toMatchObject({ display, theme: { background: "#123456" } });
  });

  it("blocks invalid settings, resets the display and keeps the dialog open if storage fails", async () => {
    const onSaved = vi.fn();
    app = createApp({ render: () => h(TerminalAppearanceDialog, { appearance: readTerminalAppearance(), onSaved }) });
    app.mount(root);
    const dialog = await openDialog();
    const [size, scrollback] = dialog.querySelectorAll<HTMLInputElement>('input[type="number"]');
    change(size!, "");
    change(scrollback!, "-1");
    await nextTick();
    expect(button(dialog, "保存配色").disabled).toBe(true);
    expect(dialog.querySelectorAll('[aria-invalid="true"]')).toHaveLength(2);
    button(dialog, "恢复显示默认值").click();
    await nextTick();
    expect(size!.value).toBe("14");
    expect(scrollback!.value).toBe("10000");
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new Error("storage full"); });
    button(dialog, "保存配色").click();
    await nextTick();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("无法保存");
    button(dialog, "取消").click();
    await nextTick();
    expect(onSaved).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBeNull();
  });
});
