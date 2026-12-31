import { base64ToBytes, bytesToBase64 } from "@/lib/remote/workspace";
import type { Conversation, Doc, Entry, Resource } from "./space";
import type { AgentSource } from "./agent";

export async function readResource(file: File): Promise<Resource> {
  if (!file.size) throw new Error("无法添加空文件。");
  if (file.size > 10 * 1024 * 1024) throw new Error("单个文件不能超过 10 MiB。");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const isText = file.type.startsWith("text/") || /\.(txt|md|json|csv|xml|yaml|yml|sql|log|js|ts|py|html)$/i.test(file.name);
  let text = "";
  if (isText) {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, 1024 * 1024), { stream: true });
    } catch {
      throw new Error("无法读取文本，请先转换为 UTF-8 编码。");
    }
  }
  return { name: file.name, text, encoded: bytesToBase64(bytes), bytes: file.size };
}

export function downloadResource(item: Resource) {
  const bytes = item.encoded ? new Uint8Array(base64ToBytes(item.encoded)) : new TextEncoder().encode(item.text);
  const href = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = href;
  a.download = item.name.replace(/[\\/:*?"<>|\p{Cc}]/gu, "_");
  a.click();
  setTimeout(() => URL.revokeObjectURL(href), 2000);
}

export function imageAttachment(source: AgentSource) {
  return (source.kind === "attachment" || (!source.kind && !!(source.id || source.url))) && /\.(?:png|jpe?g|gif|webp)$/i.test(source.title);
}
export function imageKey(id: unknown): id is string {
  return typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
}
export function localImage(value: unknown): value is string {
  return typeof value === "string" && /^data:image\/(?:png|jpeg|webp|gif);base64,[a-zA-Z0-9+/]+={0,2}$/.test(value);
}
export function referenceText(source: AgentSource) {
  if (imageAttachment(source)) return "图片附件，仅引用文件名。";
  return source.partial ? "仅收录附件信息" : source.titleOnly ? "此页面仅有标题" : source.text;
}
export function readingLabel(source: AgentSource) {
  if (imageAttachment(source)) return "查看原图";
  return source.partial || source.titleOnly ? "查看相关资料" : "查看全文";
}

export function snippets(question: string, resources: Doc<Resource>[], selected: string[]) {
  const keys = Array.from(new Set(question.toLowerCase().match(/[a-z0-9_]+|[\u3400-\u9fff]{1,2}/g) ?? [])).slice(0, 64);
  return resources
    .filter((r) => selected.includes(r.id) && r.kind === "file" && r.data.text)
    .map(({ data }) => {
      const lines = data.text.match(/[\s\S]{1,1400}/g) ?? [];
      const candidates = lines
        .map((text, index) => {
          const normalized = text.toLowerCase();
          return { index, text, score: keys.filter((k) => normalized.includes(k)).length };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, 2)
        .sort((a, b) => a.index - b.index);
      return { title: data.name, text: candidates.map((x) => x.text).join("\n…\n") };
    });
}

// Personal file snippets have no knowledge locator. Never classify a file or a user's question by its wording.
export function referenceKey(item: AgentSource) {
  return item.id ? "id:" + item.id : item.url ? "url:" + item.url : item.kind ? "unknown" : "";
}

export function visibleEntry(entry: Entry, allowed?: Set<string>): Entry {
  if (!allowed || !entry.sources?.length) return entry;
  const sources = entry.sources.filter((source) => !referenceKey(source) || allowed.has(referenceKey(source)));
  if (sources.length === entry.sources.length) return entry;
  // Keep the original record untouched. A past model answer may repeat a restricted excerpt verbatim.
  if (entry.role === "user") return { ...entry, sources };
  return { role: entry.role, at: entry.at, model: entry.model, local: true, text: "部分引用已不在当前知识范围内，相关回答已隐藏。", sources };
}

export function modelHistory(session: Conversation, allowed?: Set<string>) {
  // Keep locally retrieved material and incomplete assistant messages out of future requests.
  return session.messages
    .map((m) => visibleEntry(m, allowed))
    .filter((m) => !m.local && (!m.state || m.state === "complete"))
    .map(({ role, text }) => ({ role, text }));
}

export function safeReferences(items: AgentSource[]) {
  let left = 24000;
  return items.slice(0, 16).flatMap((item) => {
    if (!left) return [];
    // OCR can be unreadable. Only the local reader accesses image bytes and recognition text.
    const text = (imageAttachment(item) ? referenceText(item) : item.text).slice(0, Math.min(8000, left));
    left -= text.length;
    // Store the stable knowledge ID, without copying intranet links to new chats.
    const ref: AgentSource = { title: item.title.slice(0, 256), text };
    if (item.id) {
      ref.id = item.id;
      ref.kind = item.kind;
      ref.partial = item.partial;
      ref.titleOnly = item.titleOnly;
    } else if (item.url) ref.url = item.url;
    return [ref];
  });
}
