// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let mockIsTauriRuntime = false;

vi.mock("@/lib/backend/tauriRuntime", () => ({
  isTauriRuntime: () => mockIsTauriRuntime,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getAllWebviewWindows: vi.fn(async () => []),
  WebviewWindow: { getByLabel: vi.fn(async () => null) },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    isMaximized: async () => false,
    isFullscreen: async () => false,
    isAlwaysOnTop: async () => false,
    setAlwaysOnTop: async () => {},
    onResized: async () => () => {},
    onFocusChanged: async () => () => {},
    minimize: async () => {},
    toggleMaximize: async () => {},
  }),
}));

vi.mock("@/components/ui/button", () => ({
  Button: { name: "ButtonStub", props: ["ariaLabel"], template: `<button :aria-label="ariaLabel"><slot /></button>` },
}));
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: { name: "TooltipStub", template: `<span><slot /></span>` },
  TooltipTrigger: { name: "TooltipTriggerStub", template: `<span><slot /></span>` },
  TooltipContent: { name: "TooltipContentStub", template: `<span><slot /></span>` },
}));
vi.mock("@/components/ui/LightDropdown.vue", () => ({
  default: { name: "LightDropdownStub", props: ["items"], template: `<div :data-menu-values="items?.map(item => item.value).join(' ')" />` },
}));
vi.mock("@/components/layout/WindowControls.vue", () => ({
  default: { name: "WindowControlsStub", template: `<div />` },
}));
vi.mock("@/components/export/ExportProgressPopover.vue", () => ({
  default: { name: "ExportProgressPopoverStub", template: `<div />` },
}));
vi.mock("@/components/layout/ToolbarUpdateIcon.vue", () => ({
  default: { name: "ToolbarUpdateIconStub", template: `<span />` },
}));

import { useSettingsStore } from "@/stores/settingsStore";
import AppToolbar from "../AppToolbar.vue";
import { workbenches } from "../workbenchNavigation";

const defaultToolbarProps = {
  isDark: false,
  themeMode: "light" as const,
  showSidebarExpand: false,
  showAiPanel: false,
  activeAiRunCount: 0,
  awaitingAiRunCount: 0,
  showHistory: false,
  showSqlLibrary: false,
  sqlLibrarySaveFeedbackId: 0,
  showSqlFilePanel: false,
  showDriverStore: false,
  showPluginCenter: false,
  showSettingsPage: false,
  checkingUpdates: false,
  hasUpdateAvailable: false,
  isDownloadingUpdate: false,
  downloadProgress: null,
  updateReadyToInstall: false,
  updateReady: false,
  agentDriverUpdateCount: 0,
  hasMcpUpdateAvailable: false,
  hasConnections: false,
  canNewQuery: false,
  hasSqlFileConnections: false,
  immediateSyncing: false,
};

let pinia: ReturnType<typeof createPinia>;

function mount(props: Record<string, unknown> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp(AppToolbar, {
    ...defaultToolbarProps,
    ...props,
  });
  app.use(pinia);
  app.use(
    createI18n({
      legacy: false,
      locale: "en",
      missingWarn: false,
      fallbackWarn: false,
      messages: {
        en: {
          toolbar: {
            newConnection: "New Connection",
            newQuery: "New Query",
          },
        },
      },
    }),
  );
  app.mount(host);
  return {
    host,
    unmount: () => {
      app.unmount();
      host.remove();
    },
  };
}

describe("AppToolbar web branding (#8703, #11053)", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    localStorage.removeItem("dbx-right-toolbar-labels");
    mockIsTauriRuntime = false;
    pinia = createPinia();
    setActivePinia(pinia);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it.each([false, true])("uses host and terminal actions in the remote workspace and emits their events (desktop=%s)", async (desktop) => {
    mockIsTauriRuntime = desktop;
    const newHost = vi.fn();
    const newTerminal = vi.fn();
    const { host, unmount } = mount({ workspaceMode: "remote", canNewQuery: true, onNewConnection: newHost, onNewQuery: newTerminal });
    await nextTick();
    const hostAction = host.querySelector<HTMLButtonElement>('[data-toolbar-item="newConnection"]')!;
    const terminalAction = host.querySelector<HTMLButtonElement>('[data-toolbar-item="newQuery"]')!;
    const header = host.querySelector("[data-workspace-header]");
    const actionRow = header?.nextElementSibling;
    expect(actionRow?.getAttribute("data-workspace-actions")).toBe("remote");
    expect(actionRow?.contains(hostAction)).toBe(true);
    expect(actionRow?.contains(terminalAction)).toBe(true);
    expect(hostAction.textContent).toContain("新建主机");
    expect(terminalAction.textContent).toContain("新建终端");
    hostAction.click();
    terminalAction.click();
    await nextTick();
    expect(newHost).toHaveBeenCalledOnce();
    expect(newTerminal).toHaveBeenCalledOnce();
    unmount();
  });

  it.each([false, true])("isolates API actions while retaining shared tools and logout (desktop=%s)", async (desktop) => {
    mockIsTauriRuntime = desktop;
    const { toolbarItems, pluginShortcuts } = useSettingsStore(pinia).editorSettings;
    Object.assign(toolbarItems, {
      settings: desktop, newConnection: false, newQuery: false, pluginCenter: true, dataTransfer: true, driverManager: true,
      checkUpdates: true, theme: true, github: true, logout: true, immediateSync: true, pinnedMenuItems: ["mcpSettings", "openSql"],
    });
    Object.assign(pluginShortcuts, { enabled: true, position: "toolbar" });
    const onApiAction = vi.fn();
    const onOpenGithub = vi.fn();
    const onCheckUpdates = vi.fn();
    const onSetThemeMode = vi.fn();
    const { host, unmount } = mount({
      workspaceMode: "api", showSidebarExpand: true, canNewQuery: true, showLogout: !desktop, hasConnections: true,
      workspaceWindowLabel: "main", workspaceWindowTargets: [{ label: "other", title: "Other" }],
      onApiAction, onOpenGithub, onCheckUpdates, onSetThemeMode,
    });
    await nextTick();
    const row = host.querySelector<HTMLElement>('[data-workspace-actions="api"]')!;
    expect(row.getAttribute("aria-label")).toBe("接口工作台工具");
    const actions = [...row.querySelectorAll<HTMLButtonElement>("button[data-api-action]")];
    expect(actions.map(button => button.textContent?.trim())).toEqual(["新建请求", "导入集合", "导出集合", "环境管理", "运行集合"]);
    actions.forEach(button => button.click());
    expect(onApiAction.mock.calls).toEqual([["new"], ["import"], ["export"], ["environments"], ["runner"]]);
    for (const key of ["newConnection", "newQuery", "dataTransfer", "driverManager", "pluginCenter", "sqlLibrary", "sqlFileTree", "history", "ai", "exportProgress", "immediateSync", "settings"]) {
      expect(row.querySelector(`[data-toolbar-item="${key}"]`)).toBeNull();
    }
    expect(row.querySelector('[data-menu-values], [data-library], [data-workspace-window-menu], [data-plugin-shortcut-toolbar], button[aria-label="sidebar.expand"]')).toBeNull();
    const tool = (key: string) => row.querySelector<HTMLButtonElement>(`button[data-toolbar-item="${key}"]`);
    expect(!!tool("logout")).toBe(!desktop);
    tool("github")!.click();
    tool("checkUpdates")!.click();
    tool("theme")!.click();
    expect(onOpenGithub).toHaveBeenCalledOnce();
    expect(onCheckUpdates).toHaveBeenCalledOnce();
    expect(onSetThemeMode).toHaveBeenCalledWith("dark");
    unmount();
  });

  it("provides a dedicated toolbar for every workbench in menu order", async () => {
    expect(workbenches.map(({ id }) => id)).toEqual(["database-workbench", "terminal-workbench", "api-workbench", "ai-workbench"]);
    for (const { mode, label } of workbenches) {
      const { host, unmount } = mount({ workspaceMode: mode });
      await nextTick();
      const rows = host.querySelectorAll("[data-workspace-actions]");
      expect(rows).toHaveLength(1);
      expect(rows[0].getAttribute("data-workspace-actions")).toBe(mode);
      expect(rows[0].getAttribute("aria-label")).toBe(label + "工具");
      unmount();
    }
  });

  it("keeps application settings available in the terminal workbench", async () => {
    mockIsTauriRuntime = true;
    const onOpenSettings = vi.fn();
    const { host, unmount } = mount({ workspaceMode: "remote", onOpenSettings });
    await nextTick();
    const action = host.querySelector<HTMLButtonElement>('button[data-toolbar-item="settings"]');
    expect(action).not.toBeNull();
    expect(action?.disabled).toBe(false);
    action!.click();
    await nextTick();
    expect(onOpenSettings).toHaveBeenCalledOnce();
    unmount();
  });

  it("omits database tools from the terminal toolbar and its overflow with database options enabled", async () => {
    mockIsTauriRuntime = true;
    const settings = useSettingsStore(pinia);
    Object.assign(settings.editorSettings.toolbarItems, {
      dataTransfer: true, driverManager: true, pluginCenter: true, sqlFileTree: true, history: true,
      sqlLibrary: true, ai: true, recentClosedTabs: true, openSql: true, schemaDiff: true,
      dataCompare: true, databaseBackups: true, mcpSettings: true, immediateSync: true,
      settings: false,
    });
    const { host, unmount } = mount({ workspaceMode: "remote", hasConnections: true, hasClosedTabs: true, showSidebarExpand: true });
    await nextTick();
    for (const key of ["dataTransfer", "driverManager", "pluginCenter", "sqlLibrary", "sqlFileTree", "history", "ai", "exportProgress", "immediateSync"]) {
      expect(host.querySelector(`[data-toolbar-item="${key}"]`)).toBeNull();
    }
    expect(host.querySelector('button[aria-label="sidebar.expand"]')).toBeNull();
    const menu = [...host.querySelectorAll<HTMLElement>("[data-menu-values]")].flatMap((item) => item.dataset.menuValues?.split(" ") ?? []);
    expect(menu).toContain("settings");
    for (const item of ["bookmarks", "recent-closed-tabs", "open-sql-editor-file", "transfer", "driver-store", "plugin-center", "sql-file", "schema-diff", "data-compare", "database-backups", "mcp-settings"]) {
      expect(menu).not.toContain(item);
    }
    unmount();
  });

  it.each([
    [undefined, false],
    ["database", false],
    [undefined, true],
    ["database", true],
  ] as const)("preserves database action labels for workspace mode %s (desktop=%s)", async (workspaceMode, desktop) => {
    mockIsTauriRuntime = desktop;
    const { host, unmount } = mount({ workspaceMode, canNewQuery: true });
    await nextTick();
    expect(host.querySelector('[data-toolbar-item="newConnection"]')?.textContent).toContain("New Connection");
    expect(host.querySelector('[data-toolbar-item="newQuery"]')?.textContent).toContain("New Query");
    expect(host.textContent).not.toContain("新建主机");
    expect(host.textContent).not.toContain("新建终端");
    unmount();
  });

  it("renders the MilierX brand on the left without an upstream website link", async () => {
    mockIsTauriRuntime = false;
    const { host, unmount } = mount();
    await nextTick();

    const brandEl = host.querySelector('[data-testid="web-brand-logo"]');
    expect(brandEl).not.toBeNull();
    expect(brandEl?.getAttribute("href")).toBeNull();
    expect(brandEl?.getAttribute("target")).toBeNull();
    expect(brandEl?.textContent).toContain("MilierX");

    const logoImg = brandEl?.querySelector("img");
    expect(logoImg).not.toBeNull();
    expect(logoImg?.getAttribute("alt")).toBe("MilierX");

    // Located at the very start of toolbar (left position)
    const header = host.querySelector("[data-workspace-header]");
    expect(header?.firstElementChild).toBe(brandEl);

    unmount();
  });

  it("renders the MilierX brand logo on the right when configured (#11053)", async () => {
    mockIsTauriRuntime = false;
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ webLogoPosition: "right" });

    const { host, unmount } = mount();
    await nextTick();

    const brandEl = host.querySelector('[data-testid="web-brand-logo"]');
    expect(brandEl).not.toBeNull();
    expect(brandEl?.textContent).toContain("MilierX");
    expect(brandEl?.getAttribute("href")).toBeNull();

    const header = host.querySelector("[data-workspace-header]");
    expect(header?.lastElementChild).toBe(brandEl);
    expect(header?.nextElementSibling?.querySelector('[data-toolbar-item="settings"]')).not.toBeNull();

    unmount();
  });

  it("does not render the brand logo when webLogoPosition is hidden (#11053)", async () => {
    mockIsTauriRuntime = false;
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ webLogoPosition: "hidden" });

    const { host, unmount } = mount();
    await nextTick();

    const brandEl = host.querySelector('[data-testid="web-brand-logo"]');
    expect(brandEl).toBeNull();

    unmount();
  });

  it.each(["left", "right", "hidden"] as const)("keeps the desktop MilierX brand visible with web logo position %s", async (webLogoPosition) => {
    mockIsTauriRuntime = true;
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ webLogoPosition });

    const { host, unmount } = mount();
    await nextTick();

    const brandEl = host.querySelector('[data-testid="web-brand-logo"]');
    expect(brandEl).toBeNull();
    const desktopBrand = host.querySelector('[data-testid="desktop-brand-logo"]');
    expect(desktopBrand?.textContent).toContain("MilierX");
    expect(desktopBrand?.querySelector("img")?.getAttribute("alt")).toBe("MilierX");
    expect(desktopBrand?.getAttribute("href")).toBeNull();
    expect(desktopBrand?.querySelector("span")?.classList.contains("max-[760px]:sr-only")).toBe(false);

    unmount();
  });

  it("hides the main-window marker when multi-window tabs are disabled", async () => {
    mockIsTauriRuntime = true;
    const settings = useSettingsStore();
    settings.editorSettings.crossWindowTabDragPreviewEnabled = true;
    const { host, unmount } = mount({ workspaceWindowLabel: "main", workspaceWindowTargets: [{ label: "dbx-tab-child", title: "DBX" }] });
    await nextTick();
    expect(host.querySelector("[data-workspace-window-identity]")).not.toBeNull();
    settings.editorSettings.crossWindowTabDragPreviewEnabled = false;
    await nextTick();
    expect(host.querySelector("[data-workspace-window-identity]")).toBeNull();
    unmount();
  });

  it("hides the main-window menu when no child windows remain", async () => {
    mockIsTauriRuntime = true;
    const { host, unmount } = mount({ workspaceWindowLabel: "main" });
    await nextTick();
    expect(host.querySelector("[data-workspace-window-identity]")).toBeNull();
    unmount();
  });

  it("shows the window menu for an independent window", async () => {
    mockIsTauriRuntime = true;
    const { host, unmount } = mount({ workspaceWindowLabel: "dbx-tab-child", workspaceWindowTargets: [{ label: "main", title: "DBX" }] });
    await nextTick();
    expect(host.querySelector("[data-workspace-window-identity]")).not.toBeNull();
    unmount();
  });

  it("folds and restores labels progressively without changing the user's preference", async () => {
    localStorage.setItem("dbx-right-toolbar-labels", "true");
    const { host, unmount } = mount();
    const toolbar = host.querySelector<HTMLElement>(".app-toolbar")!;
    let width = 900;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      if (this.matches(".app-toolbar")) return parseFloat(this.style.width) || width;
      if (this.matches("[data-toolbar-right-actions]")) return this.closest<HTMLElement>(".app-toolbar")!.clientWidth - 400;
      return 0;
    });
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      if (this.matches(".app-toolbar")) return this.clientWidth;
      if (this.matches("[data-toolbar-right-actions]")) return 250 + this.querySelectorAll('[data-right-toolbar-label-visible="true"]').length * 75;
      return 0;
    });
    window.dispatchEvent(new Event("resize"));
    await vi.waitFor(() => expect(toolbar.dataset.rightToolbarLabels).toBe("partial"));
    const clone = vi.spyOn(toolbar, "cloneNode");
    const narrowCount = toolbar.querySelectorAll('[data-right-toolbar-label-visible="true"]').length;
    expect(localStorage.getItem("dbx-right-toolbar-labels")).toBe("true");
    width = 1150;
    window.dispatchEvent(new Event("resize"));
    await vi.waitFor(() => expect(toolbar.querySelectorAll('[data-right-toolbar-label-visible="true"]').length).toBeGreaterThan(narrowCount));
    expect(toolbar.dataset.rightToolbarLabels).toBe("partial");
    width = 1400;
    window.dispatchEvent(new Event("resize"));
    await vi.waitFor(() => expect(toolbar.dataset.rightToolbarLabels).toBe("true"));
    expect(clone).not.toHaveBeenCalled();
    useSettingsStore().editorSettings.toolbarItems.sqlLibrary = false;
    await vi.waitFor(() => expect(clone).toHaveBeenCalled());
    unmount();
  });

  it("does not observe the action wrapper that changes width during label transitions", async () => {
    const observe = vi.spyOn(ResizeObserver.prototype, "observe");
    const { host, unmount } = mount();
    const toolbar = host.querySelector<HTMLElement>(".app-toolbar")!;
    expect(observe).toHaveBeenCalledWith(toolbar);
    expect(observe).not.toHaveBeenCalledWith(toolbar.querySelector("[data-toolbar-right-actions]"));
    unmount();
  });

  it("keeps the user's icon-only preference when the window grows", async () => {
    const { host, unmount } = mount();
    const toolbar = host.querySelector<HTMLElement>(".app-toolbar")!;
    Object.defineProperties(toolbar, {
      clientWidth: { get: () => 1800 },
      scrollWidth: { get: () => 1800 },
    });
    window.dispatchEvent(new Event("resize"));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await nextTick();
    expect(toolbar.dataset.rightToolbarLabels).toBe("false");
    unmount();
  });

  it("moves primary actions into More when the whole row still overflows, and restores them on growth", async () => {
    const { host, unmount } = mount();
    const toolbar = host.querySelector<HTMLElement>(".app-toolbar")!;
    let width = 760;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.matches(".app-toolbar") ? parseFloat(this.style.width) || width : 0;
    });
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.matches(".app-toolbar") && this.querySelector('[data-toolbar-item="dataTransfer"]') ? Math.max(this.clientWidth, 1000) : this.clientWidth;
    });
    window.dispatchEvent(new Event("resize"));
    await vi.waitFor(() => expect(toolbar.querySelector('[data-toolbar-item="dataTransfer"]')).toBeNull());
    width = 1200;
    window.dispatchEvent(new Event("resize"));
    await vi.waitFor(() => expect(toolbar.querySelector('[data-toolbar-item="dataTransfer"]')).not.toBeNull());
    unmount();
  });
});
