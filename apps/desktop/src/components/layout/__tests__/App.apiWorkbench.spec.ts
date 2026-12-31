// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";
import MilierX from "@/App.vue";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";

const lazy = vi.hoisted(() => {
  let finish!: () => void;
  const ready = new Promise<void>((resolve) => { finish = resolve; });
  return { ready, finish, started: vi.fn() };
});

vi.mock("@/components/apiWorkbench/ApiWorkbench.vue", async (importOriginal) => {
  const component = await importOriginal<typeof import("@/components/apiWorkbench/ApiWorkbench.vue")>();
  lazy.started();
  await lazy.ready;
  return component;
});

let app: App | undefined;
afterEach(async () => {
  lazy.finish();
  app?.unmount();
  await vi.dynamicImportSettled();
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("routes actions to the active workbench, retaining the API editor and discarding stale startup clicks", async () => {
  vi.stubGlobal("EventSource", class extends EventTarget { close = vi.fn(); });
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, window.location.href).pathname;
    if (path === "/api/layout/sidebar") return Response.json(null);
    if (path === "/api/saved-sql") return Response.json({ files: [], folders: [] });
    if (path === "/api/version") return Response.json({ version: "1.0.0" });
    if (path === "/api/changelog/index") return Response.json({ releases: [] });
    return Response.json([]);
  }));
  const pinia = createPinia();
  setActivePinia(pinia);
  const settings = useSettingsStore();
  await settings.initEditorSettings();
  settings.editorSettings.autoUpdateApp = false;
  const root = document.createElement("div");
  document.body.append(root);
  app = createApp(MilierX, { startupAuthentication: { required: false, authenticated: true, setup_required: false } }).use(pinia).use(i18n);
  app.mount(root);
  await nextTick();
  const nav = [...root.querySelectorAll<HTMLButtonElement>('nav[aria-label="主菜单"] button')];
  const go = async (index: number) => {
    nav[index].click();
    await nextTick();
    expect(nav[index].getAttribute("aria-current")).toBe("page");
  };
  const action = (kind: string) => root.querySelector<HTMLButtonElement>(`[data-api-action="${kind}"]`)!.click();
  const shortcut = (key: string, options?: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true, ...options });
    document.body.dispatchEvent(event);
    return event.defaultPrevented;
  };
  expect(nav.map(button => button.textContent?.trim())).toEqual(["数据库工作台", "终端工作台", "接口工作台", "AI 工作台"]);
  expect(nav.map(button => button.getAttribute("aria-controls"))).toEqual(["database-workbench", "terminal-workbench", "api-workbench", "ai-workbench"]);
  expect(lazy.started).not.toHaveBeenCalled();
  await go(2);
  await vi.waitFor(() => expect(lazy.started).toHaveBeenCalledOnce(), { timeout: 5000 });
  action("export");
  await go(1);
  expect(root.querySelector("[data-api-action]")).toBeNull();
  await go(2);
  expect(root.querySelector("#database-workbench")?.hasAttribute("inert")).toBe(true);
  action("environments");
  expect(root.querySelector("[data-api-url]")).toBeNull();
  lazy.finish();
  const dismiss = async (label: string) => {
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain(label));
    document.querySelector<HTMLButtonElement>('[role="dialog"] [data-slot="dialog-close"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  };
  await dismiss("环境管理");
  action("import");
  await dismiss("导入集合");
  action("export");
  await dismiss("导出集合");
  const url = () => root.querySelector<HTMLInputElement>("[data-api-url]")!;
  const draft = "https://example.invalid/unsent";
  url().value = draft;
  url().dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  expect(shortcut("t")).toBe(true);
  await nextTick();
  expect(url().value).toBe("");
  expect(root.querySelectorAll("[data-current-tab]")).toHaveLength(2);
  expect(shortcut("f")).toBe(true);
  await nextTick();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("搜索接口");
  expect(shortcut("w")).toBe(true);
  await nextTick();
  expect(url().value).toBe(draft);
  expect(root.querySelectorAll("[data-current-tab]")).toHaveLength(1);
  expect(shortcut("t", { repeat: true })).toBe(true);
  expect(shortcut("t", { isComposing: true })).toBe(false);
  expect(shortcut(",")).toBe(false);
  expect(shortcut("s")).toBe(true);
  await dismiss("保存请求");
  const field = url();
  const api = root.querySelector<HTMLElement>("#api-workbench")!;
  await go(0);
  expect(api.style.display).toBe("none");
  expect(root.querySelector("#database-workbench")?.hasAttribute("inert")).toBe(false);
  expect(root.querySelector("[data-api-action]")).toBeNull();
  await go(2);
  expect(api.style.display).not.toBe("none");
  expect(url()).toBe(field);
  expect(url().value).toBe(draft);
  action("new");
  await nextTick();
  expect(root.querySelectorAll("[data-current-tab]")).toHaveLength(2);

  await go(1);
  expect(api.style.display).toBe("none");
  expect(root.querySelector("[data-api-action]")).toBeNull();
  await go(2);
  expect(root.querySelectorAll("[data-current-tab]")).toHaveLength(2);
  await go(3);
  expect(root.querySelector("[data-api-action], [data-toolbar-item=driverManager]")).toBeNull();
  expect(root.querySelectorAll("[data-ai-action]")).toHaveLength(5);
  root.querySelector<HTMLButtonElement>("[data-ai-action=library]")!.click();
  await vi.waitFor(() => expect(root.querySelector("#ai-workbench [aria-label=个人资料库]")).toBeTruthy(), { timeout: 5000 });
  expect(shortcut("w")).toBe(true);
  await nextTick();
  expect(root.querySelector("#ai-workbench [aria-label=个人资料库]")).toBeNull();
  expect(shortcut("f")).toBe(true);
  await nextTick();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("搜索会话");
  await go(2);
  expect(root.querySelectorAll("[data-current-tab]")).toHaveLength(2);
  expect(root.querySelector("[data-ai-action]")).toBeNull();
}, 15000);
