<script setup lang="ts">
import { computed, nextTick, reactive, ref, useId } from "vue";
import LibraryNotePreview from "./LibraryNotePreview.vue";
import { CircleHelp, Eye, Pencil, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { parseCommandTemplate } from "@/lib/remote/commandTemplate";
import { terminalLibraryLimits as limits, type LibraryEntry, type LibraryKind } from "@/lib/remote/terminalLibrary";

type Draft = Pick<LibraryEntry, "groupId" | "name" | "content" | "remark">;
const props = defineProps<{
  kind: LibraryKind;
  entry?: LibraryEntry;
  groupId: string;
  groups: { id: string; name: string }[];
  onSave: (draft: Draft & { id?: string }) => void;
}>();
const emit = defineEmits<{ close: [] }>();
const id = useId();
const note = computed(() => props.kind === "note");
const title = computed(() => (props.entry ? "编辑" : "新建") + (note.value ? "笔记" : "命令"));
const initial: Draft = {
  name: props.entry?.name ?? "",
  content: props.entry?.content ?? "",
  remark: props.entry?.remark ?? "",
  groupId: props.entry?.groupId ?? props.groupId,
};
const draft = reactive({ ...initial });
const dirty = computed(() => (Object.keys(initial) as (keyof Draft)[]).some(key => draft[key] !== initial[key]));
const namedVariable = "${{container}}";
const dateVariable = "${{date:YYYYMMDD}}";
const groupInput = ref<HTMLSelectElement>();
const nameInput = ref<HTMLInputElement>();
const textInput = ref<HTMLTextAreaElement>();
const resume = ref<HTMLButtonElement>();
const help = ref(false);
const preview = ref(false);
const discarding = ref(false);
const error = ref("");
const invalid = ref<keyof Draft>();
function clearError() {
  error.value = "";
  invalid.value = undefined;
}
async function requestClose() {
  if (!dirty.value) return emit("close");
  discarding.value = !discarding.value;
  await nextTick();
  if (discarding.value) resume.value?.focus();
  else (preview.value ? nameInput : textInput).value?.focus();
}
async function reject(field: keyof Draft, message: string) {
  error.value = message;
  invalid.value = field;
  if (field === "content") preview.value = false;
  await nextTick();
  const target = field === "name" ? nameInput : field === "content" ? textInput : groupInput;
  target.value?.focus();
}
function save() {
  if (discarding.value) return;
  clearError();
  if (!props.groups.some(group => group.id === draft.groupId)) return reject("groupId", "请选择有效的分组。");
  if (!draft.name.trim()) return reject("name", note.value ? "请输入笔记标题。" : "请输入命令名称。");
  if (!draft.content.trim()) return reject("content", note.value ? "请输入笔记正文。" : "请输入命令。");
  if (!note.value) {
    try { parseCommandTemplate(draft.content); }
    catch (reason) { return reject("content", reason instanceof Error ? reason.message : String(reason)); }
  }
  try {
    props.onSave({ ...draft, name: draft.name.trim(), ...(props.entry && { id: props.entry.id }) });
    emit("close");
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason);
  }
}
function shortcut(event: KeyboardEvent) {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.isComposing && event.key.toLowerCase() === "s") {
    event.preventDefault();
    event.stopPropagation();
    save();
  }
}

</script>

<template>
  <Dialog :open="true" @update:open="!$event && requestClose()">
    <DialogContent :show-close-button="false" :aria-label="title" class="flex flex-col gap-0 rounded-xl bg-background p-0"
      :class="note ? 'max-w-2xl' : 'max-w-xl'" @open-auto-focus.prevent="nameInput?.focus()" @keydown="shortcut">
      <header class="relative flex h-14 shrink-0 items-center justify-center border-b bg-muted/30">
        <DialogTitle class="font-semibold">{{ title }}</DialogTitle>
        <Button type="button" variant="ghost" size="icon" class="absolute right-3" :aria-label="'关闭' + title" @click="requestClose"><X /></Button>
      </header>
      <form class="flex min-h-0 flex-col text-[13px]" novalidate @input="clearError" @submit.prevent="save">
        <fieldset :disabled="discarding" class="grid min-h-0 min-w-0 gap-4 overflow-y-auto p-5">
          <label class="field">分组
            <select ref="groupInput" v-model="draft.groupId" required aria-label="分组" :aria-invalid="invalid === 'groupId'">
              <option v-for="group in groups" :key="group.id" :value="group.id">{{ group.name }}</option>
            </select>
          </label>
          <label class="field">
            <span><span class="required" aria-hidden="true">*</span>{{ note ? "标题" : "名称" }}</span>
            <input ref="nameInput" v-model="draft.name" :aria-label="note ? '标题' : '名称'" :placeholder="note ? '笔记标题' : '命令名称'"
              :aria-invalid="invalid === 'name'" :maxlength="limits.name" required autocomplete="off" />
          </label>
          <div class="field">
            <div class="flex items-center gap-2">
              <label :for="id + '-content'"><span class="required" aria-hidden="true">*</span>{{ note ? "正文" : "命令" }}</label>
              <button v-if="!note" type="button" class="tool" :aria-controls="id + '-help'" :aria-expanded="help" @click="help = !help">
                支持变量<CircleHelp class="size-3.5" />
              </button>
              <template v-else>
                <span class="text-xs text-muted-foreground">Markdown</span>
                <button type="button" class="tool ml-auto" :aria-pressed="preview" @click="preview = !preview">
                  <Pencil v-if="preview" class="size-3.5" /><Eye v-else class="size-3.5" />{{ preview ? "编辑" : "预览" }}
                </button>
              </template>
            </div>
            <div v-if="!note" v-show="help" :id="id + '-help'" class="rounded-md bg-muted/60 px-3 py-2 text-xs font-normal leading-6">
              <p><code>{{ namedVariable }}</code> 在预览时填写变量，同名变量只需填写一次。</p>
              <p><code>{{ dateVariable }}</code> 使用本机日期，例如 20261212。</p>
            </div>
            <textarea v-show="!preview" :id="id + '-content'" ref="textInput" v-model="draft.content" required
              :aria-label="note ? '正文' : '命令'" :aria-invalid="invalid === 'content'" :maxlength="limits[kind]" spellcheck="false"
              :placeholder="note ? '记录操作步骤、配置说明或排查过程…' : 'docker exec -it ' + namedVariable + ' /bin/bash\nbackup_' + dateVariable + '.sql'"
              :class="note ? 'note-body' : 'command-body'" />
            <LibraryNotePreview v-if="note && preview" class="note-body" :content="draft.content" />
          </div>
          <label v-if="!note" class="field">备注
            <textarea v-model="draft.remark" aria-label="备注" :maxlength="limits.remark" rows="2" placeholder="可选" />
          </label>
        </fieldset>
        <p v-if="error && !discarding" role="alert" class="break-words px-5 pb-3 text-xs text-destructive">{{ error }}</p>
        <footer class="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-5 py-3.5">
          <template v-if="discarding">
            <p role="alert" class="mr-auto text-xs">更改尚未保存，确定放弃吗？</p>
            <button ref="resume" type="button" class="h-8 rounded-md border px-3 hover:bg-muted" @click="requestClose">继续编辑</button>
            <Button type="button" variant="destructive" @click="emit('close')">放弃更改</Button>
          </template>
          <template v-else>
            <Button type="button" variant="outline" class="min-w-20" @click="requestClose">取消</Button>
            <Button type="submit" class="min-w-20 bg-emerald-700 text-white hover:bg-emerald-800" title="保存 (Ctrl+S)">保存</Button>
          </template>
        </footer>
      </form>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
@reference "../../styles/globals.css";
.field { display: grid; gap: 0.45rem; min-width: 0; font-weight: 500; }
.required { color: var(--destructive); margin-right: 0.3rem; }
.field :is(input, select, textarea, article) {
  width: 100%; min-width: 0; border: 1px solid var(--border); border-radius: 0.45rem; padding: 0.5rem 0.7rem;
  background: var(--background); outline: none; font-weight: 400; line-height: 1.45;
}
.field :is(input, select) { height: 2.3rem; }
.field textarea { resize: vertical; max-height: 52vh; }
.field :is(input, select, textarea, article):focus {
  border-color: var(--color-emerald-600); box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-emerald-500) 12%, transparent);
}
.field [aria-invalid="true"] { border-color: var(--destructive); }
.field .command-body { height: clamp(6.5rem, 18vh, 12rem); font-family: var(--font-mono); line-height: 1.65; }
.field .note-body { height: clamp(10rem, 36vh, 26rem); overflow: auto; line-height: 1.7; }
.tool { display: inline-flex; gap: 0.25rem; align-items: center; color: var(--muted-foreground); font-size: 0.75rem; font-weight: 400; }
.tool:hover, .tool[aria-expanded=true], .tool[aria-pressed=true] { @apply text-emerald-700 dark:text-emerald-400; }
</style>
