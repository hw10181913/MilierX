<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from "vue";
import { Expand, ImageOff, Maximize2, X, ZoomIn, ZoomOut } from "@lucide/vue";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { problem, type Space } from "@/lib/aiWorkbench/space";
import { imageKey, localImage } from "@/lib/aiWorkbench/library";
import type { PageImages } from "@/lib/aiWorkbench/pageImages";

const props = defineProps<{ space: Space; id?: string | null; alt: string; filename?: string; page?: PageImages }>();
const emit = defineEmits<{ resize: [] }>();
const frame = ref<HTMLElement>();
const viewport = ref<HTMLElement>();
const image = shallowRef("");
const missing = ref(false);
const expanded = ref(false);
const zoom = ref(100);
const picker = ref<HTMLInputElement>();
const busy = ref("");
const failure = ref("");
let version = 0;
let waiting = false;
const reason = computed(() => {
  if (!imageKey(props.id)) return "图片尚未缓存或不可用，可在能访问知识源的设备上增量学习。";
  if (failure.value) return failure.value;
  if (props.space.kb?.running || props.space.syncing) return "正在学习或同步，完成后将重试。";
  if (props.space.status?.conflicts.length) return "请先在账号与同步中处理同步冲突。";
  if (!props.space.kb?.bound) return "本机未绑定知识源，请先绑定后获取原图。";
  if (!props.space.online) return "本机暂无缓存，恢复联网后将自动重试。";
  return "无法读取原图，请稍后重试。";
});

async function load(file?: File) {
  const key = props.id;
  if (!imageKey(key) || busy.value) return;
  const request = ++version;
  failure.value = "";
  waiting = false;
  busy.value = file ? "正在导入本机原图…" : "正在读取本地图片…";
  try {
    let result = file ? await props.space.importImage(key, file) : props.page ? await props.page.load(key) : await props.space.readImage(key);
    if (request !== version) return;
    if (!result && !file && !props.page) {
      if (props.space.canRestoreImage) {
        busy.value = "正在从知识源获取原图…";
        result = await props.space.restoreImage(key);
      } else waiting = true;
    }
    if (request !== version) return;
    if (localImage(result)) image.value = result;
    else missing.value = true;
  } catch (error) {
    if (request !== version) return;
    missing.value = true;
    if (!file && !props.space.online) waiting = true;
    else failure.value = typeof error === "string" && /[\u3400-\u9fff]/.test(error) ? problem(error) : file ? "原图导入失败，请确认文件名和大小。" : "无法获取原图，请检查知识源连接后重试。";
  } finally {
    if (request === version) {
      busy.value = "";
      missing.value = !image.value;
      void nextTick(() => emit("resize"));
    }
  }
}
function choose(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file || !props.filename || !props.space.canImportImage || busy.value) return;
  const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  if (fold(file.name) !== fold(props.filename)) {
    failure.value = "文件名不一致，请选择「" + props.filename + "」原图。";
    return;
  }
  if (!file.size || file.size > 8 * 1024 * 1024) {
    failure.value = "请选择不超过 8 MiB 的非空原图。";
    return;
  }
  void load(file);
}
watch(
  () => props.page?.state.revision,
  () => {
    if (props.page && missing.value && !busy.value) void load();
  },
);
watch(
  () => props.space.online,
  (online) => {
    if (!props.page && !online && missing.value) {
      waiting = true;
      failure.value = "";
    }
  },
);
watch(
  () => props.space.canRestoreImage,
  (can) => {
    if (!props.page && can && waiting && missing.value) void load();
  },
);

watch(
  [frame, () => props.id, () => props.space.knowledgeScope, () => props.page],
  ([el, id], _, onCleanup) => {
    image.value = "";
    expanded.value = false;
    busy.value = failure.value = "";
    waiting = false;
    missing.value = !imageKey(id);
    if (!el || !imageKey(id)) return;
    let disposed = false;
    let observer: IntersectionObserver | undefined;
    onCleanup(() => {
      disposed = true;
      version++;
      observer?.disconnect();
    });
    if (props.filename || typeof IntersectionObserver === "undefined") void load();
    else {
      observer = new IntersectionObserver(
        (entries) => {
          if (!disposed && entries.some((entry) => entry.isIntersecting)) {
            observer?.disconnect();
            void load();
          }
        },
        { rootMargin: "160px" },
      );
      observer.observe(el);
    }
  },
  { flush: "post" },
);

async function scale(value: number) {
  const el = viewport.value;
  if (!el) return;
  const ratio = value / zoom.value;
  const x = (el.scrollLeft + el.clientWidth / 2) * ratio;
  const y = (el.scrollTop + el.clientHeight / 2) * ratio;
  zoom.value = value;
  await nextTick();
  el.scrollLeft = x - el.clientWidth / 2;
  el.scrollTop = y - el.clientHeight / 2;
}
</script>

<template>
  <figure ref="frame" data-knowledge-image :class="{ compact: page && !image }">
    <div v-if="page && !image" :data-image-missing="missing ? '' : undefined" :title="alt">
      <ImageOff v-if="missing" /><span>{{ alt || "文中插图" }}</span>
    </div>
    <div v-else-if="busy || (!missing && !image)" class="loading" aria-busy="true" role="status">{{ busy || "正在读取本地图片…" }}</div>
    <div v-else-if="missing" data-image-missing>
      <ImageOff />
      <p role="status">{{ reason }}</p>
      <template v-if="imageKey(id)">
        <div class="actions">
          <button aria-label="重新获取原图" :disabled="!space.canRestoreImage" @click="load()">重新获取原图</button>
          <button v-if="filename" aria-label="选择本机原图" :disabled="!space.canImportImage" @click="picker?.click()">选择本机原图</button>
          <input v-if="filename" ref="picker" type="file" data-image-file hidden accept=".png,.jpg,.jpeg,.gif,.webp" @change="choose" />
        </div>
        <p v-if="filename">请选择同名原图（最多 8 MiB）。选择即确认保存到本机{{ space.status?.mode === "local" ? "。" : "并同步至当前账号。" }}</p>
      </template>
    </div>
    <Dialog v-else v-model:open="expanded">
      <DialogTrigger as-child>
        <button data-image-open :aria-label="'查看大图 · ' + (alt || '文中插图')" @click="zoom = 100">
          <img
            :src="image"
            :alt="alt || '文中插图'"
            decoding="async"
            @load="emit('resize')"
            @error="
              image = '';
              missing = true;
              failure = '图片无法显示，请选择完整原图。';
            "
          />
          <span><Expand />查看大图</span>
        </button>
      </DialogTrigger>
      <DialogContent v-if="expanded" class="max-w-[96vw] p-0" :show-close-button="false">
        <section aria-label="图片预览" class="preview">
          <header>
            <DialogTitle class="truncate text-sm">{{ alt || "文中插图" }}</DialogTitle>
            <button aria-label="缩小图片" :disabled="zoom <= 50" @click="scale(zoom - 25)"><ZoomOut /></button>
            <output aria-live="polite">{{ zoom }}%</output>
            <button aria-label="放大图片" :disabled="zoom >= 400" @click="scale(zoom + 25)"><ZoomIn /></button>
            <button aria-label="适应窗口" title="适应窗口" @click="scale(100)"><Maximize2 /></button>
            <button aria-label="关闭图片预览" @click="expanded = false"><X /></button>
          </header>
          <div ref="viewport" class="viewport" tabindex="0" aria-label="图片缩放区域">
            <img :src="image" :alt="alt || '文中插图'" :style="{ width: zoom + '%', height: zoom + '%' }" />
          </div>
        </section>
      </DialogContent>
    </Dialog>
    <figcaption v-if="alt && (!page || image)">{{ alt }}</figcaption>
  </figure>
</template>

<style scoped>
figure {
  text-align: center;
  color: var(--muted-foreground);
  font-size: 12px;
}
.compact {
  text-align: left;
  line-height: 1.4;
}
.compact > div {
  display: flex;
  gap: 5px;
  align-items: center;
  justify-content: start;
  flex-direction: row;
  padding: 0;
  border: 0;
  background: transparent;
}
.compact span {
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
}
figcaption {
  margin-top: 6px;
  overflow-wrap: anywhere;
}
[data-image-missing],
.loading,
[data-image-open],
header,
button,
[data-image-open] span {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}
[data-image-missing],
.loading,
[data-image-open] {
  width: 100%;
  padding: 20px;
  background: var(--muted);
  border: 1px dashed var(--border);
  border-radius: 9px;
}
[data-image-missing] {
  flex-direction: column;
  white-space: normal;
}
.actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: center;
  margin: 6px 0;
}
.actions button {
  color: var(--foreground);
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--background);
  padding: 6px 10px;
  cursor: pointer;
}
.actions button:disabled {
  opacity: 0.5;
  cursor: default;
}
.actions button:not(:disabled):hover {
  color: var(--ink);
  border-color: var(--ink);
}
[data-image-open] {
  position: relative;
  border-style: solid;
  padding: 0;
  overflow: hidden;
  cursor: zoom-in;
  background: color-mix(in srgb, var(--muted) 42%, var(--background));
}
[data-image-open]:hover {
  border-color: var(--ink);
}
[data-image-open] img {
  max-width: 100%;
  max-height: 52vh;
  object-fit: contain;
}
[data-image-open] span {
  position: absolute;
  bottom: 8px;
  right: 8px;
  color: white;
  background: #19182bcc;
  padding: 4px 8px;
  border-radius: 6px;
}
svg {
  width: 16px;
  height: 16px;
  flex: none;
}
.preview {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  height: 90vh;
  color: var(--foreground);
  background: var(--background);
}
header {
  gap: 4px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
}
header :first-child {
  margin-right: auto;
}
header button {
  padding: 8px;
  cursor: pointer;
  border-radius: 6px;
}
button:focus-visible,
.viewport:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: -2px;
}
header button:hover {
  background: var(--accent);
}
header button:disabled {
  opacity: 0.4;
  cursor: default;
}
output {
  min-width: 45px;
  text-align: center;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.viewport {
  overflow: auto;
  overscroll-behavior: contain;
  background: var(--muted);
}
.viewport img {
  max-width: none;
  max-height: none;
  object-fit: contain;
  display: block;
}
</style>
