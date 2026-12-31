export const workbenches = [
  { mode: "database", id: "database-workbench", label: "数据库工作台" },
  { mode: "remote", id: "terminal-workbench", label: "终端工作台" },
  { mode: "api", id: "api-workbench", label: "接口工作台" },
  { mode: "ai", id: "ai-workbench", label: "AI 工作台" },
] as const;

export type WorkbenchMode = (typeof workbenches)[number]["mode"];
export type ApiToolbarAction = "new" | "import" | "export" | "environments" | "runner";
export type ApiWorkbenchAction = ApiToolbarAction | "close" | "search";
export type AiToolbarAction = "new" | "knowledge" | "library" | "connections" | "account";
export type AiWorkbenchAction = AiToolbarAction | "close" | "search";
