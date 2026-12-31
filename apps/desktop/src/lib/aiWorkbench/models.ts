import { isCliProvider } from "@/lib/ai/aiConfigCandidates";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { AI_PROVIDER_PRESETS } from "@/stores/settingsStore";
import type { AiConfig, AiConfigItem, AiProvider } from "@/types/ai";

export type AgentModelEntry = Pick<AiConfigItem, "id" | "name" | "provider" | "endpoint" | "model" | "apiStyle" | "authMethod">;

export interface AgentModel {
  id: string;
  name: string;
  config: AiConfig;
  origin: "personal" | "local" | "authorized";
}

export interface AgentServer {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  origin?: "personal" | "authorized";
}

export const agentProviders = Object.values(AI_PROVIDER_PRESETS).filter((preset) => !isCliProvider(preset.provider));

export function isRecord(item: unknown): item is Record<string, unknown> {
  return !!item && typeof item === "object" && !Array.isArray(item);
}

export function endpointUrl(raw: unknown): string {
  if (typeof raw !== "string" || !/^https?:\/\//i.test(raw.trim()) || /[\r\n?#\\]/.test(raw) || raw.length > 2048) return "";
  try {
    const url = new URL(raw.trim());
    if (url.username || url.password || url.search || url.hash) return "";
    return url.href;
  } catch {
    return "";
  }
}

function label(value: unknown, max = 128) {
  if (typeof value !== "string" || /[\p{Cc}\p{Cf}]/u.test(value)) return "";
  return value.trim().slice(0, max);
}

function uniqueRows(items: unknown, prefix: string): Record<string, unknown>[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  return items.filter((item) => {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id.startsWith(prefix) || !/^[\w-]{1,120}$/.test(item.id) || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

// Explicit allowlist: workspace data must never override TLS, proxy, CLI settings or secrets.
export function modelEntry(value: unknown): AgentModelEntry | null {
  if (!isRecord(value) || typeof value.id !== "string") return null;
  const provider = agentProviders.find((preset) => preset.provider === value.provider);
  const model = label(value.model, 256);
  const name = label(value.name) || model;
  const endpoint = endpointUrl(value.endpoint);
  if (!provider || !endpoint || !model || !name) return null;
  const { apiStyle, authMethod } = value;
  return {
    id: value.id,
    name,
    provider: provider.provider,
    endpoint,
    model,
    apiStyle: apiStyle === "responses" || apiStyle === "completions" || apiStyle === "anthropic-messages" ? apiStyle : provider.apiStyle,
    authMethod: authMethod === "api-key" || authMethod === "bearer" ? authMethod : provider.authMethod,
  };
}

export function agentModels(configs: readonly AiConfigItem[], authorized?: unknown, personal?: unknown): AgentModel[] {
  const managed = authorized !== undefined;
  const result: AgentModel[] = [];
  for (const row of uniqueRows(managed ? authorized : personal, managed ? "auth-model-" : "model-")) {
    const entry = modelEntry(row);
    if (!entry) continue;
    const { id, name, ...config } = entry;
    result.push({ id, name, config: { ...config, apiKey: "" }, origin: managed ? "authorized" : "personal" });
  }
  // A missing or empty entitlement list on an authenticated account grants no implicit local fallback.
  if (managed) return result;
  for (const config of configs) {
    if (isCliProvider(config.provider) || !endpointUrl(config.endpoint)) continue;
    const ids = new Set([config.model, ...(config.models ?? []).map((m) => m.name)]);
    for (const model of ids) {
      if (!model?.trim()) continue;
      const id = "local:" + JSON.stringify([config.id, model]);
      const name = config.name && config.name !== model ? config.name + " · " + model : model;
      result.push({ id, name, config: { ...config, model }, origin: "local" });
    }
  }
  return result;
}

export function agentServers(saved: unknown, authorized?: unknown): AgentServer[] {
  const managed = authorized !== undefined;
  const preferences = new Map(uniqueRows(saved, "auth-mcp-").map((item) => [item.id, item]));
  const result: AgentServer[] = [];
  for (const item of uniqueRows(managed ? authorized : saved, managed ? "auth-mcp-" : "mcp-")) {
    const id = item.id as string;
    const name = label(item.name);
    const url = endpointUrl(item.url);
    if (!name || !url) continue;
    const preference = managed ? preferences.get(id) : item;
    const enabled = preference?.enabled === true && endpointUrl(preference.url) === url;
    result.push({ id, name, url, enabled, origin: managed ? "authorized" : "personal" });
  }
  return result;
}

type Binding = AgentModelEntry | AgentServer;

async function credentialKey(entry: Binding) {
  const model = "provider" in entry;
  const url = endpointUrl(model ? entry.endpoint : entry.url);
  if (!url) throw new Error("服务地址无效。");
  if (entry.id.startsWith(model ? "auth-model-" : "auth-mcp-")) return entry.id;
  if (!entry.id.startsWith(model ? "model-" : "mcp-")) throw new Error("配置标识无效。");
  // A synced endpoint change must not send a local key to the new service.
  const binding = [entry.id, url, ...(model ? [entry.provider, entry.authMethod, entry.apiStyle] : [])];
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(binding)));
  return (model ? "model-" : "mcp-") + Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join("");
}

export async function saveCredential(workspace: string, entry: Binding, value: string) {
  if (entry.id.startsWith("auth-")) throw new Error("授权凭据由平台管理。");
  if (!isTauriRuntime()) {
    if (!value) return;
    throw new Error("请在桌面版管理本机凭据。");
  }
  if (/[\r\n]/.test(value) || value.length > 8192) throw new Error("凭据包含换行或长度超过限制。");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("ai_space_secret_set", { workspace, key: await credentialKey(entry), value: value.trim() });
}

export async function loadCredential(workspace: string, entry: Binding): Promise<string> {
  if (!isTauriRuntime()) {
    if (entry.id.startsWith("auth-")) throw new Error("授权服务仅支持桌面版。");
    return "";
  }
  const { invoke } = await import("@tauri-apps/api/core");
  const value = await invoke<string | null>("ai_space_secret_get", { workspace, key: await credentialKey(entry) });
  return value ?? "";
}

export function personalEntry(model: AgentModel) {
  const entry = modelEntry({ ...model.config, id: model.id, name: model.name });
  if (!entry) throw new Error("模型配置不完整。");
  return entry;
}

export async function modelConfig(workspace: string, model: AgentModel): Promise<AiConfig> {
  if (isCliProvider(model.config.provider)) throw new Error("请选择 API 模型。");
  if (model.origin === "local") return { ...model.config, enableThinking: false };
  const entry = personalEntry(model);
  const apiKey = await loadCredential(workspace, entry);
  if (!apiKey && AI_PROVIDER_PRESETS[entry.provider].requiresApiKey) throw new Error("当前设备缺少该模型的密钥，请在连接设置中补充。");
  return { ...entry, apiKey, enableThinking: false };
}

// Reuse the platform's provider adapters without logging raw provider error bodies.
export function modelGateway() {
  return isTauriRuntime() ? import("@/lib/backend/tauri") : import("@/lib/backend/http");
}

export async function testModel(workspace: string, model: AgentModel) {
  const config = await modelConfig(workspace, model);
  const api = await modelGateway();
  const result = await api.aiTestConnection(config).catch(() => null);
  if (!result?.success) throw new Error("连接失败，请检查地址、模型名称、密钥或网络。");
  return result.latencyMs === undefined ? "模型连接正常" : "模型连接正常 · " + result.latencyMs + " ms";
}

export function defaultEntry(provider: AiProvider, id: string): AgentModelEntry {
  const preset = AI_PROVIDER_PRESETS[provider];
  return { id, name: "", provider, endpoint: preset.endpoint, model: preset.model, authMethod: preset.authMethod, apiStyle: preset.apiStyle };
}
