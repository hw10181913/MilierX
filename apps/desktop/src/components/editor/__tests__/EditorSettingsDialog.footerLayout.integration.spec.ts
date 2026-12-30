// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DEFAULT_CUSTOM_THEMES, useSettingsStore } from "@/stores/settingsStore";
import { readSyncMethod, writeSyncMethod } from "@/lib/webdav/webdavAutoUploadConfig";
import EditorSettingsDialog from "../EditorSettingsDialog.vue";

const backend = vi.hoisted(() => ({
  saved: null as unknown,
  desktop: false,
  desktopSettings: null as Record<string, unknown> | null,
  supportsDuckDbWorker: false,
}));

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => backend.desktop }));
vi.mock("@tauri-apps/api/event", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/event")>()),
  emit: vi.fn(async () => undefined),
}));

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    loadEditorSettings: async () => {
      if (backend.saved && typeof backend.saved === "object" && !Array.isArray(backend.saved)) {
        return { ...(backend.saved as Record<string, unknown>) };
      }
      return { completionAutoActivationDelayMs: 500 };
    },
    saveEditorSettings: async () => undefined,
    loadHistoryRetentionLimit: async () => 5000,
    saveHistoryRetentionLimit: async () => undefined,
    loadSqlFileUploadMaxBytes: async () => 10 * 1024 * 1024,
    loadMcpHistoryRetentionLimit: async () => 5000,
    loadMcpGlobalPolicy: async () => null,
    listPlugins: async () => [],
    loadMcpAccessPolicy: async () => null,
    loadWebMcpHttpStatus: async () => ({ enabled: false, allowedHosts: [], allowedOrigins: [] }),
    loadMcpHttpServerSettings: async () => ({ enabled: false, allowedHosts: [], allowedOrigins: [] }),
    mcpHttpServerStatus: async () => null,
    loadDesktopSettings: async () => backend.desktopSettings,
    saveDesktopSettings: async () => undefined,
    supportsDuckDbWorker: async () => backend.supportsDuckDbWorker,
    loadAiConfigs: async () => [],
    loadMaxAgentTurns: async () => 20,
    loadMaxRetries: async () => 3,
    loadPromptTemplates: async () => [],
    getAiGlobalCustomInstructions: async () => "",
    loadAiConfig: async () => null,
    loadAiProviderConfigs: async () => ({}),
    loadAiChatSelection: async () => null,
    webdavSyncSecretsStatus: async () => ({}),
    webdavPasswordStatus: async () => ({ hasSavedPassword: false }),
    s3SecretStatus: async () => ({ hasSavedSecret: false }),
    snippetTokenStatus: async () => ({ hasSavedToken: false }),
    snippetPassphraseStatus: async () => ({ hasSavedPassphrase: false }),
    snippetSavedTokenStatus: async () => ({}),
    snippetSyncSettings: async () => ({}),
    getAppSupportInfo: async () => {
      throw new Error("unavailable in tests");
    },
    listInstalledAgentsLocal: async () => [],
    checkMcpServerStatus: async () => {
      throw new Error("unavailable in tests");
    },
  };
});

let app: App | undefined;
let host: HTMLElement;

async function settle() {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

beforeEach(() => {
  backend.saved = null;
  backend.desktop = false;
  backend.desktopSettings = null;
  backend.supportsDuckDbWorker = false;
  localStorage.clear();
});

afterEach(() => {
  app?.unmount();
  host?.remove();
  document.body.innerHTML = "";
  app = undefined;
});

async function mountSettings(variant: "page" | "dialog", options: { workspace?: "database" | "terminal"; background?: boolean; initialTab?: string; initialSection?: string } = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useSettingsStore();
  await store.initEditorSettings();
  await store.initDesktopSettings();
  host = document.createElement("div");
  document.body.append(host);
  app = createApp(
    defineComponent({
      setup: () => () =>
        h(TooltipProvider, {}, () =>
          h(EditorSettingsDialog, {
            variant,
            open: true,
            initialTab: "editor",
            ...options,
            "onUpdate:open": () => undefined,
          }),
        ),
    }),
  );
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  await settle();
  return { store };
}

async function switchTab(labelKey: string) {
  const label = i18n.global.t(labelKey);
  const button = Array.from(host.querySelectorAll(".settings-category-nav button")).find((item) => item.textContent?.trim() === label);
  expect(button, labelKey).toBeTruthy();
  button!.click();
  await settle();
}

async function selectCategory(root: ParentNode, id: string) {
  const button = root.querySelector<HTMLButtonElement>(`button[data-settings-category="${id}"]`);
  expect(button, id).toBeTruthy();
  button!.click();
  await settle();
  expect(button!.getAttribute("aria-current")).toBe("page");
  const panel = root.querySelector<HTMLElement>(`[data-settings-search-id="${id}"]`);
  expect(panel, id).toBeTruthy();
  return panel!;
}

function footerButton(root: ParentNode, key: string) {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('[data-slot="dialog-footer"] button')).find((button) => button.textContent?.trim() === i18n.global.t(key));
}

async function resetCurrentCategory() {
  const reset = footerButton(host, "settings.resetDefaults");
  expect(reset).toBeTruthy();
  reset!.click();
  await settle();
}

function expectFooterOutsideScrollingBody(root: ParentNode) {
  const footers = root.querySelectorAll('[data-slot="dialog-footer"]');
  expect(footers.length).toBe(1);
  const footer = footers[0];
  const layout = root.querySelector(".settings-layout")!;
  expect(layout).toBeTruthy();
  // 核心回归契约：页脚必须在滚动主体（settings-layout）之外——原来它在内容列的
  // flex 堆叠内，搜索框+实时预览+页脚一旦超过视口换算高度就把它挤出窗口。
  expect(footer.closest(".settings-layout")).toBeNull();
  expect(footer.parentElement).toBe(layout.parentElement);
  expect(footer.previousElementSibling).toBe(layout);
}

// 回归（界面缩放 ≥165% 时 恢复默认/关闭/应用/应用并关闭 被挤出窗口外无法点击）：
// 每个分类的页脚都必须固定在滚动主体之外，且同一时刻只渲染一个。
describe("EditorSettingsDialog footer layout", () => {
  it.each([
    ["appearance", "settings.appearanceTab"],
    ["editor", "settings.editorTab"],
    ["ai", "settings.aiTab"],
    ["sync", "settings.syncTab"],
    ["mcp", "settings.mcpTab"],
    ["about", "settings.aboutTab"],
  ])("keeps the %s tab footer outside the scrolling body (page variant)", async (tab, labelKey) => {
    await mountSettings("page");
    if (tab !== "editor") await switchTab(labelKey);
    expectFooterOutsideScrollingBody(host);
  });

  it("keeps the footer outside the scrolling body (dialog variant)", async () => {
    await mountSettings("dialog");
    const dialog = document.querySelector('[data-slot="dialog-content"]');
    expect(dialog).toBeTruthy();
    expectFooterOutsideScrollingBody(dialog!);
    expect(dialog!.classList.contains("grid-rows-[auto_minmax(0,1fr)_auto]")).toBe(true);
  });

  it("lets the editor live preview yield space instead of forcing the footer out", async () => {
    await mountSettings("page");
    const preview = host.querySelector<HTMLElement>("[data-editor-live-preview]")!;
    expect(preview).toBeTruthy();
    expect(preview.classList.contains("shrink-0")).toBe(false);
    expect(preview.classList.contains("min-h-0")).toBe(true);
  });
});

describe("EditorSettingsDialog workspace categories", () => {
  it.each(["nextcloud", "local", "s3", "webdav", "snippet"])("opens the requested %s sync destination even with a different saved choice", async (method) => {
    backend.desktop = true;
    writeSyncMethod(method === "s3" ? "local" : "s3");
    await mountSettings("page", { initialTab: "sync", initialSection: `sync-${method}` });
    await vi.waitFor(() => {
      expect(host.querySelector(`[data-settings-search-id="sync-${method}"][data-state="active"]`)).toBeTruthy();
      expect(readSyncMethod()).toBe(method);
    });
  });

  it("updates shared desktop options in the background without discarding a pending database edit", async () => {
    backend.desktop = true;
    const { store } = await mountSettings("page", { initialTab: "appearance", background: true });
    const tray = host.querySelector<HTMLButtonElement>("#show-tray-icon")!;
    const quit = host.querySelector<HTMLButtonElement>("#quit-on-close")!;
    const original = store.desktopSettings;
    quit.click();
    await settle();
    expect(quit.getAttribute("aria-checked"), "pending edit before the shared change").toBe(String(!original.quit_on_close));
    store.desktopSettings = { ...original, show_tray_icon: !original.show_tray_icon };
    await settle();
    expect(tray.getAttribute("aria-checked")).toBe(String(!original.show_tray_icon));
    expect(quit.getAttribute("aria-checked")).toBe(String(!original.quit_on_close));
  });

  it("opens the new database layout from the legacy welcome link and separates appearance, SQL, results and transfer", async () => {
    await mountSettings("page", { workspace: "database", initialTab: "appearance", initialSection: "welcome-page-settings" });
    expect(host.querySelector('[data-settings-category="workspace"][aria-current="page"]')).toBeTruthy();
    expect(host.querySelector('[data-settings-search-id="workspace"] [data-settings-search-id="welcome-page-settings"]')).toBeTruthy();
    expect(host.querySelector('[data-settings-group="terminal"]')).toBeNull();
    expect(host.querySelector('[data-settings-group="database"] [data-settings-category="data"]')?.textContent?.trim()).toBe(i18n.global.t("settings.tableResultsTab"));
    expect(host.querySelector('[data-settings-category="ai"]')?.textContent?.trim()).toBe(i18n.global.t("settings.aiTab"));
    expect(host.querySelector('[data-settings-group="sql"] [data-settings-category="execution"]')).toBeTruthy();
    const appearance = await selectCategory(host, "appearance");
    expect(appearance.querySelector('[data-settings-search-id="welcome-page-settings"]')).toBeNull();
    expect(appearance.textContent).not.toContain(i18n.global.t("settings.toolbarTitle"));
    const editor = await selectCategory(host, "editor");
    expect(editor.querySelector("#editor-show-line-numbers")).toBeTruthy();
    expect(editor.querySelector("#editor-global-query-timeout")).toBeNull();
    const execution = await selectCategory(host, "execution");
    expect(execution.querySelector("#editor-global-query-timeout")).toBeTruthy();
    expect(execution.querySelector("[data-editor-table-hover-lookup-mode]")).toBeTruthy();
    expectFooterOutsideScrollingBody(host);
    const data = await selectCategory(host, "data");
    expect(data.querySelector("#query-result-max-rows-enabled")).toBeTruthy();
    expect(data.querySelector("#history-retention-limit")).toBeTruthy();
    expect(data.querySelector("#mcp-history-retention-limit")).toBeNull();
    expect(data.querySelector("#csv-without-bom")).toBeNull();
    expect(data.textContent).toContain(i18n.global.t("settings.dataGridFontFamily"));
    const transfer = await selectCategory(host, "transfer");
    expect(transfer.querySelector("#csv-without-bom")).toBeTruthy();
    expect(transfer.querySelector('[data-settings-search-id="data-export-file-name-source"]')).toBeTruthy();
    expect(transfer.querySelector("#query-result-max-rows-enabled")).toBeNull();
    expectFooterOutsideScrollingBody(host);
  });

  it("resets only the requested draft group without persisting or discarding changes in a sibling group", async () => {
    backend.saved = { showLineNumbers: false, continueOnErrorOnBatch: true, csvWithoutBom: true };
    const { store } = await mountSettings("page", { workspace: "database" });
    const checked = (id: string) => host.querySelector(`#${id}`)?.getAttribute("aria-checked");
    expect(checked("editor-show-line-numbers")).toBe("false");
    await resetCurrentCategory();
    expect(checked("editor-show-line-numbers")).toBe("true");
    await selectCategory(host, "execution");
    expect(checked("editor-continue-on-error")).toBe("true");
    await resetCurrentCategory();
    expect(checked("editor-continue-on-error")).toBe("false");
    await selectCategory(host, "data");
    await resetCurrentCategory();
    await selectCategory(host, "transfer");
    expect(checked("csv-without-bom")).toBe("true");
    await resetCurrentCategory();
    expect(checked("csv-without-bom")).toBe("false");
    await selectCategory(host, "editor");
    expect(checked("editor-show-line-numbers")).toBe("true");
    expect(store.editorSettings).toMatchObject({ showLineNumbers: false, continueOnErrorOnBatch: true, csvWithoutBom: true });
  });

  it("falls back to terminal preferences for inaccessible SQL links and exposes only the terminal key bindings", async () => {
    backend.desktop = true;
    await mountSettings("dialog", { workspace: "terminal", initialTab: "execution" });
    const root = document.querySelector<HTMLElement>('[data-slot="dialog-content"]')!;
    expect(root.querySelector('[data-settings-category="terminal"][aria-current="page"]')).toBeTruthy();
    expect(root.querySelector("[data-settings-global-search]")?.getAttribute("aria-controls")).toBe("terminal-settings-search-results");
    expect(root.querySelector('[data-settings-search-id="terminal-host-list"]')).toBeTruthy();
    expect(root.querySelector('[data-settings-search-id="terminal-display"]')).toBeTruthy();
    expect(root.querySelector('[data-settings-group="database"], [data-settings-group="sql"]')).toBeNull();
    expect(root.querySelectorAll('[data-slot="dialog-footer"] button')).toHaveLength(1);
    const panel = await selectCategory(root, "shortcuts");
    const shortcuts = Array.from(panel.querySelectorAll<HTMLElement>("[data-shortcut-input]"), (node) => node.dataset.shortcutInput);
    expect(shortcuts.sort()).toEqual(["closeTab", "closeWindow", "focusSearch", "newQuery", "openSettings", "toggleAiPanel"]);
    expect(panel.textContent).toContain(i18n.global.t("settings.shortcutNewTerminal"));
    expect(panel.textContent).toContain(i18n.global.t("settings.shortcutCloseSession"));
    expect(panel.querySelector('[data-settings-search-id="sql-shortcuts"]')).toBeNull();
    expectFooterOutsideScrollingBody(root);
  });

  it("keeps Nextcloud separate from the database sync choice and hides database-only update, AI, and MCP controls", async () => {
    backend.desktop = true;
    writeSyncMethod("s3");
    await mountSettings("dialog", { workspace: "terminal", initialTab: "sync" });
    const root = document.querySelector<HTMLElement>('[data-slot="dialog-content"]')!;
    expect(root.querySelector('[data-settings-search-id="sync-nextcloud"][data-state="active"]')).toBeTruthy();
    expect(root.querySelector('[data-settings-search-id="sync-s3"]:not([hidden]), [data-settings-search-id="sync"] [role="tab"]')).toBeNull();
    expect(readSyncMethod()).toBe("s3");
    const updates = await selectCategory(root, "updates");
    expect(updates.querySelector("#auto-update-app")).toBeTruthy();
    expect(updates.querySelector("#auto-update-drivers, #auto-update-jdbc, #auto-update-plugins, #auto-update-mcp")).toBeNull();
    const ai = await selectCategory(root, "ai");
    expect(ai.querySelector('[data-settings-search-id="ai-typography"]')).toBeNull();
    expect(ai.textContent).toContain(i18n.global.t("settings.terminalAiHint"));
    const mcp = await selectCategory(root, "mcp");
    expect(footerButton(root, "settings.mcpGuide")).toBeTruthy();
    expect(mcp.querySelector("#mcp-history-retention-limit")).toBeTruthy();
    expect(mcp.querySelector('[data-settings-search-id="mcp-http"][data-state="active"]')).toBeTruthy();
    expect(mcp.querySelector('[data-settings-search-id="mcp-stdio"]:not([hidden]), [id$="-trigger-stdio"], [data-mcp-open-call-history]')).toBeNull();
    expect(readSyncMethod()).toBe("s3");
  });
});

describe("EditorSettingsDialog available controls", () => {
  beforeEach(() => {
    backend.desktop = true;
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
  });

  afterEach(() => vi.restoreAllMocks());

  it("preserves custom themes and AI choices when resetting appearance, navigation and the SQL editor", async () => {
    const editor = {
      theme: "custom", activeCustomThemeId: "custom-test",
      generateSqlIncludeDatabaseName: true, formatSqlOnSqlFileSave: true,
    };
    backend.saved = {
      ...editor, uiScale: 1.25, aiSqlApplyTargetMode: "new",
      customThemes: [{ ...DEFAULT_CUSTOM_THEMES[0], id: "custom-test", name: "Test theme" }],
    };
    const { store } = await mountSettings("page", { initialTab: "appearance" });
    expect(store.editorSettings).toMatchObject(editor);
    await resetCurrentCategory();
    await selectCategory(host, "navigation");
    await resetCurrentCategory();
    footerButton(host, "settings.apply")!.click();
    await vi.waitFor(() => expect(store.editorSettings.uiScale).toBe(1));
    expect(store.editorSettings).toMatchObject(editor);
    await selectCategory(host, "editor");
    await resetCurrentCategory();
    footerButton(host, "settings.apply")!.click();
    await vi.waitFor(() => expect(store.editorSettings.theme).toBe("app"));
    expect(store.editorSettings).toMatchObject({
      aiSqlApplyTargetMode: "new", generateSqlIncludeDatabaseName: false, formatSqlOnSqlFileSave: false,
      activeCustomThemeId: "custom-test", customThemes: [{ id: "custom-test", name: "Test theme" }],
    });
  });

  it("hides the unsupported MCP server updater in the browser", async () => {
    backend.desktop = false;
    await mountSettings("page", { initialTab: "updates" });
    expect(host.querySelector("#auto-update-app")).toBeTruthy();
    expect(host.querySelector("#auto-update-mcp")).toBeNull();
  });

  it.each(["database", "terminal"] as const)("omits duplicate icons and macOS-only font smoothing in the Windows %s workspace", async (workspace) => {
    const terminal = workspace === "terminal";
    await mountSettings(terminal ? "dialog" : "page", { workspace, initialTab: "appearance" });
    const root = terminal ? document.querySelector<HTMLElement>('[data-slot="dialog-content"]')! : host;
    const appearance = root.querySelector('[data-settings-search-id="appearance"]')!;
    expect(appearance.querySelector("#show-tray-icon")).toBeTruthy();
    expect(appearance.querySelector("[data-icon-theme-settings], #font-smoothing, #linux-floating-frame")).toBeNull();
  });

  it("keeps the macOS font smoothing control", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    await mountSettings("page", { initialTab: "appearance" });
    expect(host.querySelector("#font-smoothing")).toBeTruthy();
  });

  it("keeps desktop-only window choices intact when resetting Web layout and navigation", async () => {
    backend.desktop = false;
    const saved = { appLayout: "separated", crossWindowTabDragPreviewEnabled: false, openTablesInDetachedWindow: true };
    backend.saved = saved;
    const { store } = await mountSettings("page", { initialTab: "workspace" });
    expect(store.editorSettings).toMatchObject(saved);
    expect(host.querySelector("#cross-window-tab-drag-preview")).toBeNull();
    await resetCurrentCategory();
    const navigation = await selectCategory(host, "navigation");
    expect(navigation.querySelector("#open-tables-in-detached-window")).toBeNull();
    await resetCurrentCategory();
    footerButton(host, "settings.apply")!.click();
    await vi.waitFor(() => expect(store.editorSettings.appLayout).toBe("classic"));
    expect(store.editorSettings).toMatchObject({ crossWindowTabDragPreviewEnabled: false, openTablesInDetachedWindow: true });
  });

  it("omits unrelated Nextcloud and terminal guides from database sync and MCP settings", async () => {
    writeSyncMethod("snippet");
    await mountSettings("page", { initialTab: "sync" });
    const snippet = host.querySelector('[data-settings-search-id="sync-snippet"][data-state="active"]')!;
    expect(snippet.textContent).toContain(i18n.global.t("settings.syncSnippetTitle"));
    expect(snippet.textContent).not.toContain(i18n.global.t("settings.syncSnippetGuide"));
    await selectCategory(host, "mcp");
    expect(footerButton(host, "settings.mcpGuide")).toBeUndefined();
  });

  it("preserves unsupported desktop options when resetting Windows appearance and results without DuckDB workers", async () => {
    backend.saved = { fontSmoothing: true };
    const hiddenSettings = { icon_theme: "black", linux_floating_frame_enabled: false, duckdb_worker_process_isolation: true, duckdb_worker_max_processes: 8 };
    backend.desktopSettings = { show_tray_icon: false, ...hiddenSettings };
    const { store } = await mountSettings("page", { initialTab: "appearance" });
    expect(store.editorSettings.fontSmoothing).toBe(true);
    expect(store.desktopSettings).toMatchObject(backend.desktopSettings);
    await resetCurrentCategory();
    const data = await selectCategory(host, "data");
    expect(data.querySelector("#duckdb-worker-process-isolation, #duckdb-worker-max-processes")).toBeNull();
    await resetCurrentCategory();
    footerButton(host, "settings.apply")!.click();
    await vi.waitFor(() => expect(store.desktopSettings.show_tray_icon).toBe(true));
    expect(store.editorSettings.fontSmoothing).toBe(true);
    expect(store.desktopSettings).toMatchObject(hiddenSettings);
  });

  it("offers only the concurrency limit when DuckDB workers are available", async () => {
    backend.supportsDuckDbWorker = true;
    await mountSettings("page", { initialTab: "data" });
    await vi.waitFor(() => expect(host.querySelector("#duckdb-worker-max-processes")).toBeTruthy());
    expect(host.querySelector("#duckdb-worker-process-isolation")).toBeNull();
  });
});

describe("EditorSettingsDialog completion delay input", () => {
  it("keeps intermediate edits and normalizes the value on blur", async () => {
    const { store } = await mountSettings("page");
    const input = host.querySelector<HTMLInputElement>("#editor-completion-auto-activation-delay")!;
    expect(input.value).toBe("50");
    input.focus();
    for (const value of ["50", "5", "", "2000", "20000"]) {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
      expect(input.value).toBe(value);
    }
    input.blur();
    await settle();
    expect(input.value).toBe("5000");
    expect(store.editorSettings.completionAutoActivationDelayMs).toBe(50);
  });
});
