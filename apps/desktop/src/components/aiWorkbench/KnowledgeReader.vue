<script setup lang="ts">
import { computed, h, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { ArrowLeft, Check, ChevronDown, ChevronUp, Copy, FileText, Info, Search, X } from "@lucide/vue";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import type { AgentSource } from "@/lib/aiWorkbench/agent";
import type { KnowledgeDocument, Space } from "@/lib/aiWorkbench/space";
import { imageAttachment } from "@/lib/aiWorkbench/library";
import { createPageImages, type PageImages } from "@/lib/aiWorkbench/pageImages";
import KnowledgeImage from "./KnowledgeImage.vue";

const props = defineProps<{ source: AgentSource; space: Space }>();
const emit = defineEmits<{ close: [] }>();
const kinds: Record<string, string> = { page: "页面", blogpost: "博客", attachment: "附件", comment: "评论", space: "知识空间" };
const source = shallowRef(props.source);
const doc = shallowRef<KnowledgeDocument | null>(null);
const loading = ref(false);
const failed = ref(false);
const copied = ref("");
const area = ref<HTMLElement>();
const search = ref<HTMLInputElement>();
const progress = ref(0);
const query = ref("");
const index = ref(0);
const history = shallowRef<AgentSource[]>([]);
const fallback = computed(() => (props.space.restrictKnowledge || props.space.kb?.productOnly ? undefined : source.value));
const heading = computed(() => doc.value?.title || fallback.value?.title || "知识资料");
const photo = computed(() => {
  const item = doc.value ?? fallback.value;
  return !loading.value && item && imageAttachment(item) ? item : undefined;
});
const ocr = ref<HTMLDetailsElement>();
const page = shallowRef<PageImages>();
const picker = ref<HTMLInputElement>();
watch(
  doc,
  (current, _, cleanup) => {
    page.value = undefined;
    const images = current?.blocks?.filter((b) => b.kind === "image");
    if (!current || imageAttachment(current) || !images?.length) return;
    const active = createPageImages(props.space, images);
    page.value = active;
    cleanup(active.close);
  },
  { flush: "sync" },
);
watch(
  () => props.space.canRestoreImage,
  (can) => {
    if (can && page.value?.state.missing.size && !page.value.state.stopped && !page.value.state.rejected) page.value.retry();
  },
);
watch(
  () => props.space.online,
  (online) => {
    if (online) void page.value?.resume();
  },
);
const pageNotice = computed(() => {
  const s = page.value?.state;
  if (!s) return "";
  if (!s.count) return "配图缺少附件编号，请更新知识库。";
  if (!s.missing.size) return "";
  if (s.rejected) return "部分附件未通过索引核对，请重新增量学习。";
  if (!props.space.online) return "当前离线，已缓存配图仍可查看。";
  if (s.stopped) return s.stopped;
  if (!props.space.kb?.bound) return "未绑定知识源，可导入本页配图。";
  if (!props.space.canRestoreImage) return "学习或同步完成后再试，请先处理已有冲突。";
  return "";
});
function selectFiles(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  void page.value?.importFiles(files);
}
function closeReader() {
  page.value?.close();
  emit("close");
}
const text = computed(() => {
  if (loading.value || doc.value?.titleOnly) return "";
  if (photo.value && (photo.value.partial || photo.value.text.trim() === photo.value.title)) return "";
  return (doc.value ?? fallback.value)?.text ?? "";
});
const count = computed(() => {
  let n = 0;
  for (const character of text.value) if (/\S/u.test(character)) n++;
  return n.toLocaleString("zh-CN");
});
const kind = computed(() => kinds[doc.value?.kind ?? fallback.value?.kind ?? ""] || "资料");
const warning = computed(() => {
  if (loading.value) return "";
  if (!doc.value && !fallback.value) return "资料不可用或已不在当前知识范围内。";
  if (failed.value) return "读取失败，当前仅显示已保存的片段。";
  if (!doc.value) return "本地原文已删除或暂不可用，仅显示已保存的片段。";
  if (photo.value) return "";
  if (doc.value.partial) return "仅有元数据，尚未提取正文。";
  if (doc.value.titleOnly) return "此条目仅有标题，暂无正文。";
  return "";
});

// Highlight only the current match so long documents do not create thousands of DOM nodes.
const matches = computed(() => {
  if (!query.value.trim()) return [];
  const literal = query.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return Array.from(text.value.matchAll(new RegExp(literal, "gi")), (m) => m.index!);
});
const offset = computed(() => matches.value[index.value] ?? -1);
type Run = { text: string; start: number };
// The local plain text projection uses one newline per block/row and one tab per cell.
// Images have no text offset. Compute the runs once, independent of the active search.
const blocks = computed(() => {
  let start = 0;
  const run = (text: string) => {
    const segment = { text, start };
    start += text.length + 1;
    return segment;
  };
  type List = { kind: "list"; ordered: boolean; items: Run[] };
  const result: (List | { kind: "image"; id?: string | null; alt: string } | { kind: "table"; rows: Run[][] } | { kind: "text"; tag: string; value: Run })[] = [];
  for (const block of doc.value?.blocks ?? []) {
    if (block.kind === "image") result.push(block);
    else if (block.kind === "table") {
      result.push({ kind: "table", rows: block.rows.map((row) => (row.length ? row.map(run) : [run("")])) });
    } else if (block.kind === "listItem") {
      const last = result[result.length - 1];
      if (last?.kind === "list" && last.ordered === !!block.ordered) last.items.push(run(block.text));
      else result.push({ kind: "list", ordered: !!block.ordered, items: [run(block.text)] });
    } else {
      const level = Math.min(6, Math.max(2, Math.trunc(block.level || 2)));
      const tag = block.kind === "heading" ? "h" + level : block.kind === "quote" ? "blockquote" : block.kind === "code" ? "pre" : "p";
      result.push({ kind: "text", tag, value: run(block.text) });
    }
  }
  return result;
});
function Passage({ value }: { value: Run }) {
  const at = offset.value - value.start;
  if (at < 0 || at >= value.text.length) return value.text;
  const end = at + query.value.length;
  return [value.text.slice(0, at), h("mark", value.text.slice(at, end)), value.text.slice(end)];
}
function measure() {
  const el = area.value;
  if (!el || loading.value) return;
  const end = el.scrollHeight - el.clientHeight;
  progress.value = end > 0 ? Math.min(100, Math.round((el.scrollTop / end) * 100)) : 100;
}
watch(area, measure, { flush: "post" });
function move(delta: number) {
  const n = matches.value.length;
  if (n) index.value = (index.value + delta + n) % n;
  if (n && ocr.value) ocr.value.open = true;
  void nextTick(() => area.value?.querySelector("mark")?.scrollIntoView({ block: "center", inline: "nearest" }));
}
watch([query, text], () => {
  index.value = 0;
  move(0);
});
let version = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
async function read(item: AgentSource) {
  const request = ++version;
  source.value = item;
  doc.value = null;
  loading.value = true;
  failed.value = false;
  query.value = copied.value = "";
  progress.value = 0;
  if (area.value) area.value.scrollTop = 0;
  try {
    const result = await props.space.readDocument(item);
    if (request === version) doc.value = result;
  } catch {
    if (request === version) failed.value = true;
  } finally {
    if (request === version) {
      loading.value = false;
      await nextTick();
      measure();
    }
  }
}
function follow(item: AgentSource) {
  history.value = [...history.value, source.value];
  void read(item);
}
function back() {
  const previous = history.value[history.value.length - 1];
  history.value = history.value.slice(0, -1);
  if (previous) void read(previous);
}
async function copy() {
  const request = version;
  try {
    await navigator.clipboard.writeText(text.value);
    if (request === version) copied.value = "已复制";
  } catch {
    if (request === version) copied.value = "复制失败，请手动选择";
  }
  if (request !== version) return;
  clearTimeout(timer);
  timer = setTimeout(() => {
    copied.value = "";
  }, 2500);
}
watch(
  () => props.source,
  (item) => {
    history.value = [];
    void read(item);
  },
  { immediate: true },
);
watch(
  () => props.space.workspace,
  () => {
    version++;
    doc.value = null;
    loading.value = true;
    emit("close");
  },
);
onBeforeUnmount(() => {
  version++;
  clearTimeout(timer);
});
</script>

<template>
  <Dialog
    :open="true"
    @update:open="
      (open) => {
        if (!open) closeReader();
      }
    "
  >
    <DialogContent :show-close-button="false" class="max-w-4xl p-0" @keydown.ctrl.f.prevent="search?.focus()" @keydown.meta.f.prevent="search?.focus()">
      <section class="reader">
        <header>
          <button v-if="history.length" aria-label="返回上一条资料" @click="back"><ArrowLeft /></button>
          <div class="title">
            <DialogTitle class="truncate text-base" :title="heading">{{ heading }}</DialogTitle>
            <DialogDescription class="text-xs">{{ kind }} · {{ loading ? "正在读取" : count + " 字" }}</DialogDescription>
          </div>
          <button aria-label="关闭阅读器" @click="closeReader"><X /></button>
        </header>
        <div class="toolbar">
          <div class="find">
            <Search />
            <input ref="search" v-model="query" aria-label="文内查找" placeholder="文内查找" maxlength="160" @keydown.enter.prevent="move($event.shiftKey ? -1 : 1)" />
            <span v-if="query.trim()" role="status">{{ matches.length ? index + 1 : 0 }}/{{ matches.length }}</span>
            <button aria-label="上一处" :disabled="!matches.length" @click="move(-1)"><ChevronUp /></button>
            <button aria-label="下一处" :disabled="!matches.length" @click="move(1)"><ChevronDown /></button>
          </div>
          <button :disabled="!text" aria-label="复制正文" @click="copy">
            <Check v-if="copied === '已复制'" /><Copy v-else /><span aria-live="polite">{{ copied || "复制正文" }}</span>
          </button>
          <div v-if="page" data-page-images>
            <span v-if="page.state.count">配图 {{ page.state.count }} 张</span>
            <span v-if="pageNotice" role="status" data-page-error>{{ pageNotice }}</span>
            <span v-else-if="page.state.fetching">正在加载可见配图…</span>
            <button v-if="pageNotice && page.state.count" :disabled="page.state.importing || !!page.state.fetching" aria-label="重试加载配图" @click="page.retry()">重试加载配图</button>
            <template v-if="page.state.canMatch">
              <button aria-label="导入本页配图" :disabled="!space.canImportImage || page.state.importing" @click="picker?.click()">导入本页配图</button>
              <input ref="picker" type="file" data-page-files multiple hidden accept=".png,.jpg,.jpeg,.gif,.webp,.zip" @change="selectFiles" />
              <small v-if="!page.state.result">多选同名原图或 ZIP · {{ space.status.mode === "local" ? "仅保存到本机" : "保存到本机并同步至当前账号" }}</small>
            </template>
            <span v-if="page.state.result" data-page-result role="status">{{ page.state.result }}</span>
          </div>
        </div>
        <div ref="area" class="paper" tabindex="0" :aria-busy="loading" @scroll="measure">
          <p v-if="loading" role="status">正在读取本地资料…</p>
          <p v-if="warning" role="alert"><Info />{{ warning }}<button v-if="failed" @click="read(source)">重试</button></p>
          <article v-if="photo" aria-label="资料正文" class="photo">
            <KnowledgeImage v-if="doc" :space="space" :id="doc.id" :alt="doc.title" :filename="doc.title" @resize="measure" />
            <details v-if="text" data-image-ocr ref="ocr" @toggle="measure">
              <summary>识别文字</summary>
              <p>自动识别结果可能有误，请以原图为准。</p>
              <Passage :value="{ text, start: 0 }" />
            </details>
          </article>
          <article v-else-if="blocks.length" class="rich" aria-label="资料正文">
            <template v-for="(block, i) in blocks" :key="i">
              <KnowledgeImage v-if="block.kind === 'image'" :space="space" :id="block.id" :alt="block.alt" :page="page" @resize="measure" />
              <div v-else-if="block.kind === 'table'" class="grid-wrap" tabindex="0" role="region" aria-label="表格">
                <table>
                  <tbody>
                    <tr v-for="(row, r) in block.rows" :key="r">
                      <td v-for="(cell, c) in row" :key="c"><Passage :value="cell" /></td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <component v-else-if="block.kind === 'list'" :is="block.ordered ? 'ol' : 'ul'">
                <li v-for="item in block.items" :key="item.start"><Passage :value="item" /></li>
              </component>
              <component v-else :is="block.tag"><Passage :value="block.value" /></component>
            </template>
          </article>
          <article v-else-if="text" aria-label="资料正文"><Passage :value="{ text, start: 0 }" /></article>
          <nav v-if="doc?.related.length" aria-label="相关资料">
            <b>相关资料</b>
            <button v-for="(item, i) of doc.related" :key="item.id || i" @click="follow(item)"><FileText />{{ item.title }}</button>
          </nav>
        </div>
        <footer>
          <progress :value="progress" max="100" aria-label="阅读进度" /><span>{{ progress }}%</span>
        </footer>
      </section>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
.reader {
  --ink: light-dark(#6844ad, #c5a8ff);
  display: grid;
  grid-template-rows: auto auto 1fr auto;
  height: min(80vh, 850px);
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  color: var(--foreground);
  background: var(--background);
}
header,
.toolbar,
.find,
button,
footer,
[role="alert"] {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
header {
  padding: 16px 18px 12px;
}
.title,
.find,
input,
progress {
  flex: 1;
  min-width: 0;
}
.toolbar,
footer {
  padding: 8px 18px;
  color: var(--muted-foreground);
  font-size: 12px;
  flex-wrap: wrap;
}
.toolbar {
  padding-top: 0;
  border-bottom: 1px solid var(--border);
}
[data-page-images] {
  display: flex;
  flex: 1 0 100%;
  min-width: 0;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
}
[data-page-images] small {
  font-size: inherit;
}
[data-page-images] button {
  color: var(--ink);
  font-weight: 500;
  padding: 3px 5px;
  background: color-mix(in srgb, var(--ink) 8%, var(--background));
}
[data-page-error] {
  color: var(--foreground);
}
.find {
  background: var(--muted);
  border-radius: 7px;
  gap: 3px;
  padding: 2px 4px 2px 9px;
  flex-basis: 200px;
}
.find:focus-within,
button:focus-visible {
  outline: 2px solid var(--ink);
}
input {
  color: var(--foreground);
  outline: none;
  padding: 4px;
}
button {
  border-radius: 6px;
  padding: 6px;
  cursor: pointer;
}
button:hover:not(:disabled) {
  background: var(--accent);
  color: var(--accent-foreground);
}
button:disabled {
  opacity: 0.45;
  cursor: default;
}
svg {
  width: 16px;
  height: 16px;
  flex: none;
}
.paper {
  overflow: auto;
  overscroll-behavior: contain;
  padding: 20px clamp(18px, 5vw, 54px);
  overflow-wrap: anywhere;
}
article {
  white-space: pre-wrap;
  user-select: text;
  line-height: 1.9;
  font-size: 15px;
}
article :deep(mark) {
  background: #ffdf80;
  color: #271b00;
}
.photo details {
  margin-top: 16px;
  border-top: 1px solid var(--border);
  padding-top: 10px;
}
.photo summary {
  font-weight: 600;
  color: var(--ink);
  cursor: pointer;
}
.photo p {
  color: var(--muted-foreground);
  font-size: 13px;
  margin: 6px 0;
}
.rich > * + * {
  margin-top: 15px;
}
.rich :is(h2, h3, h4, h5, h6) {
  font-weight: 650;
  line-height: 1.45;
}
.rich :is(h2, h3, h4, h5, h6):not(:first-child) {
  margin-top: 26px;
}
.rich h2 {
  font-size: 1.35em;
}
.rich h3 {
  font-size: 1.18em;
}
.rich blockquote {
  padding: 9px 14px;
  background: color-mix(in srgb, var(--ink) 7%, var(--background));
  border-left: 3px solid var(--ink);
  border-radius: 0 6px 6px 0;
}
.rich pre {
  padding: 12px 16px;
  background: var(--muted);
  border-radius: 8px;
  overflow: auto;
  font-size: 13px;
  line-height: 1.65;
}
.rich :is(ol, ul) {
  padding-left: 1.6em;
  list-style: revert;
}
.rich li::marker {
  color: var(--ink);
}
.grid-wrap {
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
}
.grid-wrap:focus-visible {
  outline: 2px solid var(--ink);
}
table {
  border-collapse: collapse;
  width: 100%;
  font-size: 14px;
}
td {
  padding: 8px 12px;
  min-width: 7em;
  vertical-align: top;
}
td + td {
  border-left: 1px solid var(--border);
}
tr + tr {
  border-top: 1px solid var(--border);
}
tr:nth-child(odd) {
  background: color-mix(in srgb, var(--muted) 50%, var(--background));
}
[role="alert"] {
  border-radius: 8px;
  padding: 12px;
  color: var(--ink);
  background: color-mix(in srgb, var(--ink) 10%, var(--background));
  margin-bottom: 16px;
}
[role="alert"] button {
  margin-left: auto;
  flex: none;
  text-decoration: underline;
}
nav {
  margin-top: 20px;
  display: grid;
  gap: 6px;
}
nav button {
  text-align: left;
  color: var(--ink);
}
progress {
  height: 4px;
  accent-color: var(--ink);
}
</style>
