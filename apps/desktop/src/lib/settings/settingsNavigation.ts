import { ArrowLeftRight, Bot, Braces, Cable, Cloud, DatabaseBackup, FileCode2, FolderTree, Grid2X2, Info, Keyboard, LayoutPanelTop, Palette, Play, PlugZap, RefreshCw, ShieldCheck, SquareTerminal, TextQuote } from "@lucide/vue";
import type { SettingsCategory, SettingsSearchDefinition } from "./settingsSearch";
import type { ShortcutActionId } from "@/lib/editor/shortcutRegistry";

const entries = {
  appearance: [Palette, "settings.appearanceTab"],
  workspace: [LayoutPanelTop, "settings.workspaceTab"],
  navigation: [FolderTree, "settings.navigationTab"],
  editor: [FileCode2, "settings.editorTab"],
  execution: [Play, "settings.executionTab"],
  formatter: [Braces, "settings.sqlFormatterTab"],
  snippets: [TextQuote, "settings.snippetsTab"],
  data: [Grid2X2, "settings.tableResultsTab"],
  transfer: [ArrowLeftRight, "settings.transferTab"],
  backups: [DatabaseBackup, "databaseBackup.title"],
  tunnels: [Cable, "settings.tunnelsTab"],
  terminal: [SquareTerminal, "settings.terminalTab"],
  shortcuts: [Keyboard, "settings.shortcutsTab"],
  sync: [Cloud, "settings.syncTab"],
  ai: [Bot, "settings.aiTab"],
  mcp: [PlugZap, "settings.mcpTab"],
  security: [ShieldCheck, "settings.securityTab"],
  updates: [RefreshCw, "settings.updatesTab"],
  about: [Info, "settings.aboutTab"],
} as const satisfies Record<SettingsCategory, readonly [unknown, string]>;

export function settingsGroups(terminal: boolean, web: boolean, t: (key: string) => string) {
  const groups: [string, SettingsCategory[]][] = terminal
    ? [["terminal", ["terminal", "shortcuts"]], ["general", ["appearance", "sync"]]]
    : [
        ["general", ["appearance", "shortcuts", "sync"]],
        ["database", ["workspace", "navigation", "data", "transfer", "backups", "tunnels"]],
        ["sql", ["editor", "execution", "formatter", "snippets"]],
      ];
  groups.push(["integrations", ["ai", "mcp"]], ["system", web ? ["security", "updates", "about"] : ["updates", "about"]]);
  return groups.map(([id, categories]) => ({
    id, label: t("settings.group_" + id),
    items: categories.map(value => {
      const [icon, labelKey] = entries[value];
      let key: string = labelKey;
      if (terminal && value === "ai") key = "settings.terminalAiTab";
      if (terminal && value === "sync" && !web) key = "settings.nextcloudTab";
      return { value, icon, label: t(key) };
    }),
  }));
}

// Keep in step with the remote branch of App.handleKeydown. The underlying
// bindings are shared, even where the action has a different display name.
export const terminalShortcuts = new Set<ShortcutActionId>([
  "openSettings", "newQuery", "toggleAiPanel", "focusSearch", "closeTab", "closeWindow",
]);

export function terminalShortcutLabel(id: string, defaultKey: string) {
  if (id === "newQuery") return "settings.shortcutNewTerminal";
  if (id === "closeTab") return "settings.shortcutCloseSession";
  return defaultKey;
}

// Search must never navigate into a pane that this workspace cannot render.
export function terminalSearchDefinitions(definitions: readonly SettingsSearchDefinition[], web: boolean) {
  return definitions.filter(item => {
    switch (item.category) {
      case "terminal":
      case "appearance":
        return true;
      case "shortcuts":
        return !!item.shortcutId && terminalShortcuts.has(item.shortcutId as ShortcutActionId);
      case "sync":
        return web || item.id === "sync-nextcloud";
      case "updates":
        return ["updates-app", "updates-channel", "updates-route"].includes(item.id);
      case "ai":
        return item.id === "ai-config";
      case "mcp":
        if (item.targetId === "mcp-history-retention") return true;
        // Keep the shared policy editor reachable. Its individual built-in
        // database tools are not terminal settings.
        return item.targetId === "mcp-http" || item.targetId === "mcp-overrides" ||
          (item.targetId === "mcp-capabilities" && item.route?.mcpCapabilityTarget?.kind !== "tool");
      case "about":
        return item.id !== "about-transfer";
      case "security":
        return web;
      default:
        return false;
    }
  }).map(item => {
    if (item.shortcutId && item.titleKey) return { ...item, titleKey: terminalShortcutLabel(item.shortcutId, item.titleKey) };
    if (item.id === "ai-config") return { ...item, keywordKeys: ["ai.configName", "ai.provider", "ai.customHeaders"], keywordTexts: ["API", "Agent"] };
    return item;
  });
}
