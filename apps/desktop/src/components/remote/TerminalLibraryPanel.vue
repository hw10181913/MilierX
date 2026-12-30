<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, type Component } from "vue";
import {
  BookOpen, ChevronRight, CodeXml, Copy, Download, Ellipsis, FileText, Folder, FolderPlus,
  HardDrive, Maximize, Minimize, NotebookPen, Palette, Pencil, Pin, PinOff, Plus, Search, Server,
  SquareTerminal, Star, Terminal, Trash2, Upload, X,
} from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { useToast } from "@/composables/useToast";
import { copyToClipboard } from "@/lib/common/clipboard";
import { sanitizeExportBaseName, saveTextFile } from "@/lib/export/saveTextFile";
import { terminalLibraryLimits, useTerminalLibrary, type LibraryGroup, type LibraryEntry, type LibraryKind } from "@/lib/remote/terminalLibrary";
import LibraryGroupDialog from "./LibraryGroupDialog.vue";
import LibraryEntryDialog from "./LibraryEntryDialog.vue";
import LibraryNotePreview from "./LibraryNotePreview.vue";
import CommandPreviewDialog from "./CommandPreviewDialog.vue";

const props = defineProps<{
  kind: LibraryKind;
  target?: { id: string; name: string };
  onSend: (id: string, text: string, execute: boolean) => Promise<void>;
  expanded: boolean;
  narrow: boolean;
}>();
const emit = defineEmits<{ close: []; expand: [] }>();
// RemoteWorkspace keys the panel by kind, so drafts and cached data never cross libraries.
const command = props.kind === "command";
const noun = command ? "命令" : "笔记";
const title = command ? "命令管理" : "笔记";
const icons: Record<string, { label: string; icon: Component }> = {
  folder: { label: "文件夹", icon: Folder }, terminal: { label: "终端", icon: SquareTerminal },
  server: { label: "服务器", icon: Server }, code: { label: "代码", icon: CodeXml },
  book: { label: "手册", icon: BookOpen }, star: { label: "星标", icon: Star },
};
const library = useTerminalLibrary(props.kind);
const { data, error } = library;
const { toast } = useToast();
const search = ref<HTMLInputElement>();
const filePicker = ref<HTMLInputElement>();
const query = ref("");
const pinned = ref(false);
const selected = ref(data.value.groups[0]?.id ?? "");
const collapsed = ref(new Set<string>());
const groupDialog = shallowRef<{ group?: LibraryGroup; parentId: string | null; focusIcon?: boolean }>();
const editor = shallowRef<{ groupId: string; entry?: LibraryEntry }>();
const preview = shallowRef<LibraryEntry>();
const readingId = ref<string>();
const reading = computed(() => readingId.value ? data.value.entries.find(item => item.id === readingId.value) : undefined);
const deletion = shallowRef<LibraryGroup | LibraryEntry>();
const failure = ref("");

const index = computed(() => {
  const children = new Map<string | null, LibraryGroup[]>();
  const items = new Map<string, LibraryEntry[]>();
  for (const group of data.value.groups) {
    if (!children.has(group.parentId)) children.set(group.parentId, []);
    children.get(group.parentId)!.push(group);
    items.set(group.id, []);
  }
  for (const entry of data.value.entries) items.get(entry.groupId)!.push(entry);
  for (const list of items.values()) list.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  const paths = new Map<string, { id: string; name: string; ids: string[] }>();
  function visit(parentId: string | null, ids: string[], names: string[]) {
    for (const { id, name } of children.get(parentId) ?? []) {
      paths.set(id, { id, name: [...names, name].join(" / "), ids: [...ids, id] });
      visit(id, [...ids, id], [...names, name]);
    }
  }
  visit(null, [], []);
  return { children, items, paths };
});
const options = computed(() => Array.from(index.value.paths.values()));
const parents = computed(() => {
  const id = groupDialog.value?.group?.id;
  return options.value.filter(p => p.ids.length < terminalLibraryLimits.depth && (!id || !p.ids.includes(id)));
});
type Row = { depth: number } & ({ type: "group"; item: LibraryGroup; count: number } | { type: "entry"; item: LibraryEntry });
const filtering = computed(() => !!query.value.trim() || pinned.value);
const tree = computed(() => {
  const { paths, children, items } = index.value;
  const needle = query.value.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(needle);
  function branch(parentId: string | null, depth: number) {
    const rows: Row[] = [];
    let count = 0;
    for (const group of children.get(parentId) ?? []) {
      const nested = branch(group.id, depth + 1);
      const matchGroup = matches(paths.get(group.id)!.name);
      const entries = items.get(group.id)!.filter(item => (!pinned.value || item.pinned) &&
        (matchGroup || matches(item.name) || matches(item.remark) || matches(item.content)));
      const total = entries.length + nested.count;
      if (!total && !nested.rows.length && (pinned.value || !matchGroup)) continue;
      count += total;
      rows.push({ type: "group", item: group, depth, count: total });
      if (!filtering.value && collapsed.value.has(group.id)) continue;
      rows.push(...nested.rows);
      for (const item of entries) rows.push({ type: "entry", item, depth: depth + 1 });
    }
    return { rows, count };
  }
  return branch(null, 0);
});
function resetFilter() {
  query.value = "";
  pinned.value = false;
}
function reveal(groupId: string) {
  resetFilter();
  selected.value = groupId;
  for (const id of index.value.paths.get(groupId)?.ids ?? []) collapsed.value.delete(id);
}
function activate(row: Row) {
  if (row.type === "entry") {
    selected.value = row.item.groupId;
    if (command) preview.value = row.item;
    else readingId.value = row.item.id;
    return;
  }
  selected.value = row.item.id;
  if (filtering.value) return;
  if (!collapsed.value.delete(row.item.id)) collapsed.value.add(row.item.id);
}
function saveGroup(input: Parameters<typeof library.saveGroup>[0]) {
  reveal(library.saveGroup(input).id);
}
function saveEntry(input: Parameters<typeof library.saveEntry>[0]) {
  const saved = library.saveEntry(input);
  reveal(saved.groupId);
  if (!command) readingId.value = saved.id;
}
function describe(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}
function remove() {
  const item = deletion.value;
  if (!item) return;
  try {
    if ("groupId" in item) {
      library.removeEntry(item.id);
      if (readingId.value === item.id) readingId.value = undefined;
    }
    else {
      library.removeGroup(item.id);
      collapsed.value.delete(item.id);
      if (selected.value === item.id) selected.value = item.parentId ?? data.value.groups[0]!.id;
    }
    deletion.value = undefined;
  } catch (reason) {
    failure.value = describe(reason);
  }
}
async function importFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  try {
    if (file.size > terminalLibraryLimits.bytes) throw new Error("单个分组文件不能超过 2 MiB。");
    const group = library.importGroup(await file.text());
    reveal(group.id);
    toast("已导入分组「" + group.name + "」");
  } catch (reason) { toast(describe(reason), 4500); }
}
async function exportFile(item: LibraryEntry | LibraryGroup) {
  try {
    const note = "content" in item;
    const ext = note ? "md" : "json";
    const name = sanitizeExportBaseName(item.name) || noun;
    if (await saveTextFile(note ? item.content : library.exportGroup(item.id), name + "." + ext, note ? "Markdown" : "MilierX " + noun + "分组", ext)) {
      toast(note ? "已导出笔记" : "已导出分组");
    }
  } catch (reason) { toast("导出失败，" + describe(reason), 4500); }
}

// Share one keyboard-accessible menu across the tree, anchored to either the button or the pointer.
const menu = shallowRef<Row>();
const anchor = shallowRef<HTMLElement | { getBoundingClientRect: () => DOMRect }>();
function showMenu(event: MouseEvent, row: Row) {
  const at = event.currentTarget as HTMLElement;
  const rect = new DOMRect(event.clientX, event.clientY, 0, 0);
  anchor.value = event.type === "contextmenu" && (event.clientX || event.clientY) ? { getBoundingClientRect: () => rect } : at;
  selected.value = row.type === "group" ? row.item.id : row.item.groupId;
  menu.value = row;
}
type Action = { label: string; icon: Component; run: () => unknown; disabled?: boolean; destructive?: boolean; hint?: string };
const actions = computed(() => {
  const row = menu.value;
  if (!row) return [];
  const result: Action[] = [];
  const locked = !!error.value;
  let hint = "";
  if (row.type === "group") {
    const group = row.item;
    result.push(
      { label: "新建" + noun, icon: Plus, disabled: locked, run: () => editor.value = { groupId: group.id } },
      { label: "新建子分组", icon: FolderPlus, disabled: locked || row.depth + 1 >= terminalLibraryLimits.depth, run: () => groupDialog.value = { parentId: group.id } },
      { label: "编辑分组", icon: Pencil, disabled: locked, run: () => groupDialog.value = { parentId: group.parentId, group } },
      { label: "设置分组图标", icon: Palette, disabled: locked, run: () => groupDialog.value = { parentId: group.parentId, group, focusIcon: true } },
      { label: "导出分组", icon: Download, run: () => exportFile(group) },
    );
    if (data.value.groups.length === 1) hint = "至少保留一个分组";
    else if (index.value.children.has(group.id) || index.value.items.get(group.id)?.length) hint = "请先清空分组";
  } else {
    const entry = row.item;
    if (command) result.push({ label: "预览命令", icon: SquareTerminal, run: () => preview.value = entry });
    result.push(
      { label: "编辑" + noun, icon: Pencil, disabled: locked, run: () => editor.value = { groupId: entry.groupId, entry } },
      { label: entry.pinned ? "取消置顶" : "置顶", icon: entry.pinned ? PinOff : Pin, disabled: locked,
        run: () => library.saveEntry({ ...entry, pinned: !entry.pinned }) },
      { label: command ? "复制命令模板" : "复制正文", icon: Copy, run: async () => { await copyToClipboard(entry.content); toast("已复制"); } },
    );
    if (!command) result.push({ label: "导出 Markdown", icon: Download, run: () => exportFile(entry) });
  }
  result.push({ label: "删除" + (row.type === "group" ? "分组" : noun), icon: Trash2, disabled: locked || !!hint, hint, destructive: true,
    run: () => { failure.value = ""; deletion.value = row.item; } });
  return result;
});
async function run(action: Action) {
  menu.value = undefined;
  await nextTick();
  try { await action.run(); }
  catch (reason) { toast(describe(reason), 4500); }
}
function focusSearch() {
  search.value?.focus();
  search.value?.select();
}
defineExpose({ focusSearch });
</script>

<template>
  <aside class="library flex min-h-0 min-w-0 flex-col border-r bg-background text-xs" :aria-label="title" :data-kind="kind"
    @keydown.ctrl.f.exact.stop.prevent="focusSearch" @keydown.meta.f.exact.stop.prevent="focusSearch">
    <header class="flex h-10 shrink-0 items-center gap-1 border-b bg-muted/25 px-2">
      <component :is="command ? SquareTerminal : NotebookPen" class="mx-1 size-4" />
      <h2 class="mr-auto text-[13px] font-semibold">{{ title }}</h2>
      <button v-if="!narrow" type="button" class="tool" :title="(expanded ? '还原' : '放大') + title" :aria-label="(expanded ? '还原' : '放大') + title" @click="emit('expand')">
        <Minimize v-if="expanded" /><Maximize v-else />
      </button>
      <button type="button" class="tool" :title="'关闭' + title" :aria-label="'关闭' + title" @click="emit('close')"><X /></button>
    </header>
    <div class="grid shrink-0 gap-2 border-b p-2.5">
      <div class="flex items-center gap-1">
        <button type="button" class="inline-flex h-8 flex-1 items-center justify-center gap-1 rounded-md bg-emerald-700 px-2 font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
          :disabled="!!error" @click="editor = { groupId: selected }"><Plus class="size-4" />新建{{ noun }}</button>
        <button type="button" class="tool" title="新建分组" aria-label="新建分组" :disabled="!!error" @click="groupDialog = { parentId: null }"><FolderPlus /></button>
        <button type="button" class="tool" title="导入 MilierX 分组 JSON，新增分组并保留原有内容" aria-label="导入分组" :disabled="!!error" @click="filePicker?.click()"><Upload /></button>
        <input ref="filePicker" type="file" hidden accept=".json,application/json" @change="importFile" />
        <button type="button" class="tool" title="仅看置顶" aria-label="仅看置顶" :aria-pressed="pinned" @click="pinned = !pinned"><Pin /></button>
      </div>
      <label class="flex h-8 min-w-0 items-center gap-1.5 rounded-md border bg-muted/20 px-2 focus-within:border-emerald-600">
        <Search class="size-3.5 shrink-0 text-muted-foreground" />
        <input ref="search" v-model="query" type="search" :aria-label="'搜索' + noun" :placeholder="command ? '搜索分组、命令或备注' : '搜索分组、标题或正文'"
          class="h-full min-w-0 flex-1 bg-transparent outline-none" @keydown.esc="resetFilter" />
      </label>
    </div>
    <p v-if="error" role="alert" class="p-3 leading-relaxed text-destructive">{{ error }}</p>
    <div class="min-h-0 flex-1 overflow-y-auto p-1.5" @scroll="menu = undefined">
      <div v-for="row in tree.rows" :key="row.item.id" class="row flex min-w-0 items-center gap-1 rounded-md pr-0.5"
        :class="{ current: row.item.id === (reading?.id ?? selected), highlighted: menu?.item.id === row.item.id }"
        :style="{ paddingLeft: (row.depth * 14 + 4) + 'px' }" @contextmenu.prevent.stop="showMenu($event, row)">
        <button type="button" class="flex h-8 min-w-0 flex-1 items-center gap-1.5 text-left" :aria-label="row.item.name"
          :title="row.type === 'group' ? index.paths.get(row.item.id)?.name : row.item.name + (row.item.remark ? ' · ' + row.item.remark : '')"
          :aria-expanded="row.type === 'group' ? filtering || !collapsed.has(row.item.id) : undefined" @click="activate(row)">
          <template v-if="row.type === 'group'">
            <ChevronRight class="size-3 shrink-0 transition-transform" :class="{ 'rotate-90': filtering || !collapsed.has(row.item.id) }" />
            <component :is="icons[row.item.icon]?.icon" class="size-4 shrink-0" />
            <span class="truncate font-medium">{{ row.item.name }}</span>
            <span class="ml-auto text-[11px] text-muted-foreground tabular-nums">{{ row.count }}</span>
          </template>
          <template v-else>
            <span class="guide" aria-hidden="true"></span>
            <component :is="command ? Terminal : FileText" class="size-3.5 shrink-0 text-muted-foreground" />
            <span class="truncate">{{ row.item.name }}</span>
            <Pin v-if="row.item.pinned" class="ml-auto size-3 shrink-0 text-emerald-700 dark:text-emerald-400" />
          </template>
        </button>
        <button type="button" class="tool more" title="更多操作" :aria-label="'更多操作：' + row.item.name" aria-haspopup="menu"
          :aria-expanded="menu?.item.id === row.item.id" @click="showMenu($event, row)"><Ellipsis /></button>
      </div>
      <div v-if="filtering && !tree.rows.length" class="py-10 text-center text-muted-foreground">
        <p>没有符合条件的{{ noun }}</p>
        <button type="button" class="mt-3 text-emerald-700 hover:underline dark:text-emerald-400" @click="resetFilter">清除筛选</button>
      </div>
      <div v-else-if="!error && !data.entries.length && !filtering" class="mx-auto max-w-60 px-3 py-9 text-center leading-relaxed text-muted-foreground">
        <component :is="command ? SquareTerminal : NotebookPen" class="mx-auto mb-2 size-6 opacity-60" />
        <p class="mb-1 font-medium text-foreground">还没有{{ noun }}</p>
        <p>{{ command ? "新建常用命令，连接后可预览并填入终端。" : "用 Markdown 记录操作步骤和排查过程。" }}</p>
      </div>
    </div>
    <section v-if="reading" aria-label="阅读笔记" class="flex min-h-0 flex-[1.4] flex-col border-t">
      <header class="flex h-10 shrink-0 items-center gap-1 border-b bg-muted/25 px-2">
        <BookOpen class="mx-1 size-4 shrink-0 text-emerald-700 dark:text-emerald-400" />
        <h3 class="mr-auto truncate font-medium" :title="reading.name">{{ reading.name }}</h3>
        <button type="button" class="tool" aria-label="编辑笔记" title="编辑笔记" :disabled="!!error"
          @click="editor = { groupId: reading.groupId, entry: reading }"><Pencil /></button>
        <button type="button" class="tool" aria-label="收起正文" title="收起正文" @click="readingId = undefined"><X /></button>
      </header>
      <LibraryNotePreview :key="reading.id" :content="reading.content" class="min-h-0 flex-1 overflow-auto p-3.5 text-[13px] leading-6" />
    </section>
    <footer class="flex h-8 shrink-0 items-center justify-between gap-2 border-t px-3 text-[11px] text-muted-foreground">
      <span class="inline-flex items-center gap-1" title="请勿记录密码、令牌或密钥"><HardDrive class="size-3.5" />仅本机明文保存</span>
      <span aria-live="polite">{{ filtering ? tree.count + " / " : "" }}{{ data.entries.length }} 条{{ noun }}</span>
    </footer>

    <DropdownMenu v-if="menu" :open="true" @update:open="!$event && (menu = undefined)">
      <DropdownMenuContent :reference="anchor" :aria-label="menu?.item.name" class="w-48" :collision-padding="8">
        <template v-for="action in actions" :key="action.label">
          <DropdownMenuSeparator v-if="action.destructive" />
          <DropdownMenuItem :variant="action.destructive ? 'destructive' : 'default'" :disabled="action.disabled" class="gap-2 px-2 py-1.5 text-xs" @select="run(action)">
            <component :is="action.icon" class="size-3.5" />{{ action.label }}
            <small v-if="action.hint" class="ml-auto">{{ action.hint }}</small>
          </DropdownMenuItem>
        </template>
      </DropdownMenuContent>
    </DropdownMenu>
    <LibraryGroupDialog v-if="groupDialog" v-bind="groupDialog" :icons="icons" :parents="parents" :on-save="saveGroup" @close="groupDialog = undefined" />
    <LibraryEntryDialog v-if="editor" v-bind="editor" :kind="kind" :groups="options" :on-save="saveEntry" @close="editor = undefined" />
    <CommandPreviewDialog v-if="command && preview" :name="preview.name" :content="preview.content" :target="target" :on-send="onSend" @close="preview = undefined" />
    <Dialog v-if="deletion" :open="true" @update:open="!$event && (deletion = undefined)">
      <DialogContent>
        <DialogHeader><DialogTitle>删除{{ "parentId" in deletion ? "分组" : noun }}</DialogTitle></DialogHeader>
        <p class="break-all">确定删除「{{ deletion.name }}」？删除后无法恢复。</p>
        <p v-if="failure" role="alert" class="text-xs text-destructive">{{ failure }}</p>
        <DialogFooter>
          <Button type="button" variant="outline" @click="deletion = undefined">取消</Button>
          <Button type="button" variant="destructive" @click="remove">确认删除</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </aside>
</template>

<style scoped>
@reference "../../styles/globals.css";
.tool {
  @apply flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50;
}
.tool :deep(svg) { @apply size-4; }
.library button:focus-visible { @apply rounded-md outline-2 -outline-offset-2 outline-emerald-600; }
.row:hover, .row:focus-within, .row.highlighted { @apply bg-muted/70; }
.library { --library-color: var(--twb-purple); }
.library[data-kind=command] { --library-color: var(--twb-blue); }
.library > header, .row.current, .tool[aria-pressed=true] {
  color: var(--library-color);
  background: color-mix(in srgb, var(--library-color) 9%, var(--background));
}
.more { @apply size-6; }
.more :deep(svg) { @apply size-3.5; }
.guide { width: 10px; height: 100%; border-left: 1px solid var(--border); margin-left: -8px; flex-shrink: 0; }
.guide::after { display: block; content: ""; margin-top: 16px; border-top: 1px solid var(--border); }
</style>
