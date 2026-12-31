import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { uuid } from "@/lib/common/utils";
import { imageKey, localImage, referenceKey } from "./library";
import { bytesToBase64 } from "@/lib/remote/workspace";
import type { AgentModelEntry, AgentServer, AgentSource, AgentStep } from "./agent";

export interface Login {
  mode: "milierx" | "nextcloud";
  serverUrl: string;
  username: string;
  password?: string;
}
export interface Conflict {
  id: string;
  kind: string;
  version: string;
}
export interface SpaceStatus {
  workspace: string;
  mode: "local" | Login["mode"];
  displayName: string;
  account?: { serverUrl: string; username: string };
  profile?: { models?: unknown[]; mcp?: unknown[]; settings?: Record<string, unknown> };
  pending: number;
  lastSync?: number;
  error?: string;
  conflicts: Conflict[];
  logs: { at: number; message: string }[];
}
export interface Knowledge {
  bound: boolean;
  productOnly: boolean;
  checkReferences?: boolean;
  url: string;
  username: string;
  running: boolean;
  phase: string;
  scanned: number;
  updated: number;
  skipped: number;
  failed: number;
  documents: number;
  chunks: number;
  metadataOnly: number;
  lastSuccess: number | null;
  error: string | null;
  ocrPending: number;
  ocrSkipped: number;
  ocrPages: number;
}
export type KnowledgeBlock = { kind: "heading" | "paragraph" | "quote" | "code" | "listItem"; text: string; level?: number; ordered?: boolean } | { kind: "table"; rows: string[][] } | { kind: "image"; id?: string | null; alt: string; filename?: string | null };
export interface KnowledgeDocument {
  id: string;
  title: string;
  text: string;
  kind: string;
  partial: boolean;
  titleOnly: boolean;
  related: AgentSource[];
  blocks?: KnowledgeBlock[];
}
export interface Entry {
  role: "user" | "assistant";
  text: string;
  at: number;
  model?: string;
  steps?: AgentStep[];
  sources?: AgentSource[];
  state?: "working" | "stopped" | "failed" | "complete";
  local?: boolean;
}
export interface Conversation {
  title: string;
  messages: Entry[];
  agentId?: string;
  modelId?: string;
}
export interface Resource {
  name: string;
  text: string;
  bytes?: number;
  encoded?: string;
}
export interface Preferences {
  models?: AgentModelEntry[];
  mcp?: AgentServer[];
  modelId?: string;
  agentId?: string;
  interval?: number;
  autoOcr?: boolean;
}
export type Kind = "session" | "prompt" | "template" | "file" | "preferences" | "usage";
export interface Doc<T = unknown> {
  id: string;
  kind: Kind;
  updatedAt: number;
  data: T;
  deleted?: boolean;
}
export interface Usage {
  model: string;
  tools: number;
  duration: number;
  status: string;
}
export type Resolution = Conflict & { choice: "local" | "cloud" };
export type Space = ReturnType<typeof useAiSpace>;

export const newDoc = <T>(kind: Kind, data: T, id = kind + "-" + uuid()): Doc<T> => ({ id, kind, updatedAt: Date.now(), data });
export const formatDate = (at?: number | null) => (at ? new Date(at).toLocaleString("zh-CN", { hour12: false }) : "暂无");
export function problem(error: unknown) {
  return String(error instanceof Error ? error.message : error)
    .replace(/(https?:\/\/)[^/\s@]*@/gi, "$1")
    .split("?")[0]
    .slice(0, 260);
}
const guest = (): SpaceStatus => ({ workspace: "local", displayName: "本地空间", mode: "local", pending: 0, conflicts: [], logs: [] });

// Browser previews are scoped to this tab. Only the desktop has a private OS profile.
function valid(doc: Doc) {
  const data = doc?.data;
  if (!doc || doc.deleted || typeof doc.id !== "string" || !Number.isFinite(doc.updatedAt) || !data || typeof data !== "object") return false;
  if (doc.kind === "session") {
    const s = data as Conversation;
    return (
      typeof s.title === "string" &&
      Array.isArray(s.messages) &&
      s.messages.every(
        (m) =>
          m &&
          (m.role === "user" || m.role === "assistant") &&
          typeof m.text === "string" &&
          (m.steps == null || (Array.isArray(m.steps) && m.steps.every((t) => typeof t?.text === "string"))) &&
          (m.sources == null || (Array.isArray(m.sources) && m.sources.every((x) => typeof x?.title === "string" && typeof x.text === "string"))),
      )
    );
  }
  if (["file", "template", "prompt"].includes(doc.kind)) return typeof (data as Resource).name === "string" && typeof (data as Resource).text === "string";
  return doc.kind === "usage" || doc.kind === "preferences";
}

export function useAiSpace() {
  const native = isTauriRuntime();
  const status = shallowRef<SpaceStatus>(guest());
  const workspace = computed(() => status.value.workspace);
  const docs = shallowRef<Doc[]>([]);
  const kb = shallowRef<Knowledge>();
  const statusFailed = ref(false);
  const restrictKnowledge = computed(() => native && (statusFailed.value || kb.value?.productOnly !== false || !!kb.value?.checkReferences));
  const knowledgeScope = computed(() => {
    const k = kb.value;
    return JSON.stringify([workspace.value, statusFailed.value, k?.productOnly, k?.checkReferences, k?.url, k?.username, k?.bound, k?.productOnly && k.lastSuccess]);
  });
  const ready = ref(false);
  const error = ref("");
  const syncing = ref(false);
  const switching = ref(false);
  const working = ref(false);
  const online = ref(navigator.onLine !== false);
  const canImportImage = computed(() => native && ready.value && !switching.value && !syncing.value && !!kb.value && !statusFailed.value && !kb.value.running && !status.value.conflicts.length);
  const canRestoreImage = computed(() => canImportImage.value && online.value && !!kb.value?.bound);
  let imageWrites = 0;
  const pick = <T>(kind: Kind) => computed(() => docs.value.filter((d) => d.kind === kind).sort((a, b) => b.updatedAt - a.updatedAt) as Doc<T>[]);
  const sessions = pick<Conversation>("session");
  const resources = computed(() => docs.value.filter((d) => ["file", "template", "prompt"].includes(d.kind)).sort((a, b) => b.updatedAt - a.updatedAt) as Doc<Resource>[]);
  const usage = pick<Usage>("usage");
  const preferences = computed(() => (docs.value.find((d) => d.id === "preferences")?.data ?? {}) as Preferences);
  const label = computed(() => {
    if (!native) return "浏览器预览";
    if (status.value.mode === "local") return "仅本机";
    if (status.value.conflicts.length) return "有同步冲突";
    if (!online.value) return "离线 · 等待联网";
    if (syncing.value) return "同步中";
    if (status.value.error) return "同步待重试";
    return status.value.pending ? status.value.pending + " 项待同步" : "已连接";
  });
  let seq = 0;
  let closed = false;
  let tail: Promise<void> = Promise.resolve();
  let syncTimer: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastSyncAttempt = 0;
  let lastLearnAttempt = 0;
  let lastOcrAttempt = 0;
  let failures = 0;
  let busyLearning = false;
  const validNow = (id: string) => !closed && workspace.value === id;
  function laterSync(delay = 5000) {
    if (!native || closed || status.value.mode === "local") return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => void sync(), delay);
  }
  async function reload(id: string) {
    if (!native) return;
    const generation = seq;
    const result = await invoke<Doc[]>("ai_space_load", { workspace: id });
    if (validNow(id) && generation === seq) docs.value = result.filter(valid);
  }
  function save(...changes: Doc[]) {
    const id = workspace.value;
    if (!ready.value || switching.value) return Promise.reject(new Error("请等待个人空间加载完成。"));
    const batch: Doc[] = JSON.parse(JSON.stringify(changes));
    for (const d of batch) d.updatedAt = Math.max(Date.now(), d.updatedAt + 1);
    seq++;
    const write = tail.then(async () => {
      if (!validNow(id)) throw new Error("个人空间已切换");
      if (native) await invoke("ai_space_save", { workspace: id, documents: batch });
      if (!validNow(id)) return;
      seq++;
      docs.value = [...batch.filter(valid), ...docs.value.filter((d) => !batch.some((b) => b.id === d.id))];
      if (status.value.mode !== "local") {
        status.value = { ...status.value, pending: Math.max(1, status.value.pending) };
        laterSync();
      }
    });
    tail = write.catch((e) => {
      if (validNow(id)) error.value = problem(e);
    });
    return write;
  }
  const prefs = (patch: Preferences) => save(newDoc("preferences", { ...preferences.value, ...patch }, "preferences"));

  async function refreshKnowledge() {
    const id = workspace.value;
    const result = await invoke<Knowledge>("ai_knowledge_status", { workspace: id }).catch((error) => {
      if (validNow(id)) statusFailed.value = true;
      throw error;
    });
    if (!validNow(id)) return;
    statusFailed.value = false;
    if (kb.value?.running && !result.running) laterSync();
    kb.value = result;
  }
  async function control(action: "start" | "cancel" | "unbind" | "ocr", source?: { url: string; username: string; password: string }) {
    const id = workspace.value;
    if (busyLearning || switching.value || !native) return;
    if (imageWrites) throw new Error("正在保存原图，请稍后再试。");
    busyLearning = true;
    if (action === "ocr") lastOcrAttempt = Date.now();
    else lastLearnAttempt = Date.now();
    try {
      const result = await invoke<Knowledge>("ai_knowledge_" + (action === "ocr" ? "start" : action), { workspace: id, source, ocr: action === "ocr" });
      if (!validNow(id)) return;
      statusFailed.value = false;
      kb.value = result;
      if (action === "cancel" && preferences.value.autoOcr) await prefs({ autoOcr: false });
      if (kb.value?.running && !closed) {
        clearTimeout(timer);
        timer = setTimeout(tick, 1500);
      }
    } finally {
      busyLearning = false;
      if (!closed && !ready.value && !syncing.value && !switching.value && !working.value) void open();
    }
  }
  async function search(query: string, limit = 6): Promise<AgentSource[]> {
    const id = workspace.value;
    const scope = knowledgeScope.value;
    if (!native || statusFailed.value || !query.trim() || !kb.value?.chunks) return [];
    const hits = await invoke<AgentSource[]>("ai_knowledge_search", { workspace: id, query: query.trim().slice(0, 500), limit });
    if (!validNow(id) || scope !== knowledgeScope.value) return [];
    return restrictKnowledge.value ? hits.filter((s) => s.id || s.url) : hits;
  }
  async function visibleKnowledge(sources: AgentSource[]) {
    if (!restrictKnowledge.value) return undefined;
    const id = workspace.value;
    const scope = knowledgeScope.value;
    const visible = new Set<string>();
    if ((!kb.value?.productOnly && !kb.value?.checkReferences) || statusFailed.value || !ready.value || switching.value) return visible;
    const unique = new Map(sources.filter((s) => s.id || s.url).map((s) => [referenceKey(s), s]));
    const entries = [...unique.entries()];
    for (let i = 0; i < entries.length; i += 64) {
      const batch = entries.slice(i, i + 64);
      const references = batch.map(([, s]) => (s.id ? { id: s.id } : { url: s.url }));
      const flags = await invoke<boolean[]>("ai_knowledge_visible", { workspace: id, references });
      if (!validNow(id) || scope !== knowledgeScope.value || !ready.value || switching.value) return new Set<string>();
      if (!Array.isArray(flags) || flags.length !== batch.length) throw new Error("无法核对知识引用。");
      batch.forEach(([key], n) => {
        if (flags[n] === true) visible.add(key);
      });
    }
    return visible;
  }
  async function readDocument(source: AgentSource) {
    const id = workspace.value;
    const scope = knowledgeScope.value;
    if (!native || !ready.value || switching.value || (!source.id && !source.url)) return null;
    const result = await invoke<KnowledgeDocument | null>("ai_knowledge_read", {
      workspace: id,
      id: source.id,
      url: source.id ? undefined : source.url,
    });
    return validNow(id) && scope === knowledgeScope.value && ready.value && !switching.value ? result : null;
  }
  async function readImage(id: string) {
    const owner = workspace.value;
    const scope = knowledgeScope.value;
    if (!native || !ready.value || switching.value || !imageKey(id)) return null;
    const image = await invoke<string | null>("ai_knowledge_image", { workspace: owner, id });
    if (!validNow(owner) || scope !== knowledgeScope.value || !ready.value || switching.value) return null;
    return localImage(image) ? image : null;
  }
  async function storeImage(id: string, file?: File) {
    const owner = workspace.value;
    const scope = knowledgeScope.value;
    const valid = () => validNow(owner) && scope === knowledgeScope.value && !switching.value && ready.value;
    const available = () => valid() && !busyLearning && (file ? canImportImage.value : canRestoreImage.value);
    if (!imageKey(id) || !available()) throw new Error("当前无法补充原图，请稍后重试。");
    if (file && (!file.size || file.size > 8 * 1024 * 1024)) throw new Error("请选择不超过 8 MiB 的非空原图。");
    imageWrites++;
    try {
      const bytes = file ? new Uint8Array(await file.arrayBuffer()) : undefined;
      if (!available()) return null;
      const args = { workspace: owner, id };
      const result = file && bytes ? await invoke<string>("ai_knowledge_import_image", { ...args, name: file.name, data: bytesToBase64(bytes) }) : await invoke<string>("ai_knowledge_restore_image", args);
      if (!valid()) return null;
      if (!localImage(result)) throw new Error("原图格式无效，请重新选择。");
      if (status.value.mode !== "local") {
        status.value = { ...status.value, pending: Math.max(1, status.value.pending) };
        laterSync();
      }
      return result;
    } finally {
      imageWrites--;
    }
  }
  const restoreImage = (id: string) => storeImage(id);
  const importImage = (id: string, file: File) => storeImage(id, file);
  async function sync(resolutions?: Resolution[], manual = false) {
    const id = workspace.value;
    if (closed || !ready.value || switching.value || !native || status.value.mode === "local" || syncing.value || (!manual && (!online.value || status.value.conflicts.length))) return;
    if (working.value || kb.value?.running || imageWrites) {
      laterSync(15000);
      return;
    }
    syncing.value = true;
    lastSyncAttempt = Date.now();
    try {
      await tail;
      if (!validNow(id)) return;
      const result = await invoke<SpaceStatus>("ai_space_sync", { workspace: id, resolutions });
      if (!validNow(id) || result.workspace !== id) return;
      status.value = result;
      failures = result.error ? failures + 1 : 0;
      await tail;
      await reload(id);
      await refreshKnowledge();
    } catch (e) {
      failures++;
      if (validNow(id)) error.value = problem(e);
    } finally {
      syncing.value = false;
      if (!validNow(id) && !closed && !ready.value && !working.value) void open();
      if (validNow(id) && status.value.pending && !status.value.conflicts.length) laterSync(Math.min(300000, 10000 * 2 ** Math.min(failures, 5)));
    }
  }
  async function open(request?: Login | "logout") {
    if (switching.value || syncing.value || working.value || busyLearning || kb.value?.running) return;
    switching.value = true;
    error.value = "";
    const original = workspace.value;
    try {
      await tail;
      const next = !native ? guest() : await invoke<SpaceStatus>(!request ? "ai_space_status" : request === "logout" ? "ai_space_logout" : "ai_space_login", request === "logout" ? { workspace: original } : request ? { request } : {});
      if (closed) return;
      seq++;
      ready.value = false;
      docs.value = [];
      kb.value = undefined;
      status.value = next;
      lastLearnAttempt = lastOcrAttempt = 0;
      failures = 0;
      await reload(next.workspace);
      ready.value = true;
      if (native) await refreshKnowledge();
    } catch (e) {
      error.value = problem(e);
    } finally {
      switching.value = false;
    }
    if (ready.value && !closed) laterSync(0);
  }
  async function tick() {
    if (closed) return;
    try {
      if (ready.value && !switching.value && !busyLearning && native) {
        if (kb.value?.running || document.visibilityState === "visible") await refreshKnowledge();
        const interval = preferences.value.interval ?? 360;
        const due = interval > 0 && Date.now() - (kb.value?.lastSuccess ?? 0) > Math.max(15, interval) * 60000;
        if (online.value && kb.value?.bound && !kb.value.running && !syncing.value) {
          if (due && Date.now() - lastLearnAttempt > 900000) await control("start");
          else if (preferences.value.autoOcr && !working.value && kb.value.ocrPending > 0 && !kb.value.error && Date.now() - lastOcrAttempt > 60000) await control("ocr");
        }
        if (Date.now() - lastSyncAttempt > 300000) void sync();
      }
    } catch (e) {
      error.value = problem(e);
    }
    clearTimeout(timer);
    if (!closed) timer = setTimeout(tick, kb.value?.running ? 2500 : 30000);
  }
  const network = () => {
    online.value = navigator.onLine !== false;
    if (online.value) laterSync(500);
  };
  watch(working, (value) => {
    if (!value && !ready.value && !syncing.value && !switching.value && !closed) void open();
  });
  async function checkIdentity() {
    if (closed || !native || switching.value || !ready.value) return;
    try {
      const current = await invoke<SpaceStatus>("ai_space_status");
      if (!closed && !switching.value && current.workspace !== workspace.value) {
        ready.value = false;
        docs.value = [];
        kb.value = undefined;
        status.value = current;
        if (!working.value && !syncing.value) await open();
      }
    } catch (e) {
      error.value = problem(e);
    }
  }
  onMounted(async () => {
    window.addEventListener("online", network);
    window.addEventListener("offline", network);
    window.addEventListener("focus", checkIdentity);
    await open();
    if (native && !closed) timer = setTimeout(tick, 3000);
  });
  onBeforeUnmount(() => {
    closed = true;
    clearTimeout(timer);
    clearTimeout(syncTimer);
    window.removeEventListener("online", network);
    window.removeEventListener("offline", network);
    window.removeEventListener("focus", checkIdentity);
  });
  return reactive({
    native,
    status,
    workspace,
    kb,
    restrictKnowledge,
    knowledgeScope,
    visibleKnowledge,
    ready,
    error,
    syncing,
    switching,
    working,
    online,
    sessions,
    resources,
    usage,
    preferences,
    label,
    open,
    sync,
    control,
    search,
    readDocument,
    readImage,
    canRestoreImage,
    canImportImage,
    restoreImage,
    importImage,
    save,
    prefs,
    refreshKnowledge,
  });
}
