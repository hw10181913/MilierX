<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, computed, shallowReactive, watch } from "vue";
import { uuid } from "@/lib/common/utils";
import { open, save } from "@tauri-apps/plugin-dialog";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { ArrowUp, RefreshCw, Upload, Download, FolderPlus, Folder, FolderOpen, File, Pencil, Trash2, X, Search, List, FolderTree, ChevronRight, House, LoaderCircle } from "@lucide/vue";
import { remoteInvoke, remoteJoin, remoteParent, type RemoteEntry, type TransferEvent, type DirectoryListing } from "@/lib/remote/workspace";

const props = defineProps<{ sessionId: string; sftpPath?: string }>();
const initialPath = props.sftpPath?.trim() || ".";
// Only a successfully listed directory can be a target for file operations.
const path = ref("");
const pathInput = ref(initialPath);
type FileRow = RemoteEntry & { path: string; parent: string; depth: number };
const entries = ref<RemoteEntry[]>([]);
const tree = ref(true);
const expanded = shallowReactive(new Map<string, { entries?: RemoteEntry[] }>());
const selected = ref<string | null>(null);
const search = ref("");
const loading = ref(false);
const error = ref("");
const transfers = ref<(TransferEvent & { name: string })[]>([]);
const action = ref<{ operation: "mkdir" | "rename" | "remove"; parent: string; entry?: FileRow } | null>(null);
const actionValue = ref("");
const actionBusy = ref(false);
let unlisten: UnlistenFn | undefined;
let disposed = false;
let requestSequence = 0;
const rows = computed(() => {
  const visible: FileRow[] = [];
  function append(parent: string, children: RemoteEntry[], depth: number) {
    for (const entry of children) {
      if (!entry.name || entry.name === "." || entry.name === ".." || /[/\0]/.test(entry.name)) continue;
      const childPath = parent.replace(/\/$/, "") + "/" + entry.name;
      visible.push({ ...entry, path: childPath, parent, depth });
      const branch = tree.value && entry.isDir && expanded.get(childPath);
      if (branch && branch.entries) append(childPath, branch.entries, depth + 1);
    }
  }
  append(path.value, entries.value, 0);
  return visible;
});
const filtered = computed(() => {
  const query = search.value.toLowerCase();
  if (!query) return rows.value;
  // Keep the ancestors of matches visible without reading any more directories.
  const matches = new Set<string>();
  for (const row of [...rows.value].reverse()) {
    if (matches.has(row.path) || row.name.toLowerCase().includes(query)) {
      matches.add(row.path);
      matches.add(row.parent);
    }
  }
  return rows.value.filter(row => matches.has(row.path));
});
const current = computed(() => filtered.value.find(e => e.path === selected.value));
const destination = computed(() => !tree.value || !current.value ? path.value : current.value.isDir ? current.value.path : current.value.parent);
watch([tree, search], () => { selected.value = null; });
function collapse(folder: string) {
  for (const key of expanded.keys()) if (key === folder || key.startsWith(folder + "/")) expanded.delete(key);
  if (selected.value?.startsWith(folder + "/")) selected.value = null;
}
async function expand(folder: string) {
  const branch = {};
  expanded.set(folder, branch);
  error.value = "";
  try {
    const result = await remoteInvoke<DirectoryListing>("sftp_list", { sessionId: props.sessionId, path: folder });
    if (disposed || expanded.get(folder) !== branch) return;
    expanded.set(folder, { entries: result.entries });
  } catch (e) {
    if (disposed || expanded.get(folder) !== branch) return;
    collapse(folder);
    error.value = String(e);
  }
}
function toggle(folder: string) {
  if (expanded.has(folder)) collapse(folder);
  else void expand(folder);
}
function refreshParent(parent: string, sequence: number) {
  if (disposed || loading.value || sequence !== requestSequence) return;
  if (parent === path.value) return load();
  if (tree.value && (expanded.has(parent) || selected.value === parent)) {
    collapse(parent);
    return expand(parent);
  }
}
function bytes(size: number) { if (size < 1024) return `${size} B`; if (size < 1048576) return `${(size / 1024).toFixed(1)} KB`; return `${(size / 1048576).toFixed(1)} MB`; }
function date(value: number | null) { return value ? new Date(value * 1000).toLocaleString() : "—"; }
async function load(target = path.value) {
  const seq = ++requestSequence; loading.value = true; error.value = "";
  try {
    const result = await remoteInvoke<DirectoryListing>("sftp_list", { sessionId: props.sessionId, path: target });
    if (disposed || seq !== requestSequence) return;
    if (path.value !== result.path) search.value = "";
    expanded.clear();
    path.value = pathInput.value = result.path; entries.value = result.entries; selected.value = null;
  } catch (e) {
    if (!disposed && seq === requestSequence) {
      pathInput.value = path.value || target;
      error.value = `无法打开 ${target} · ${String(e)}`;
    }
  }
  finally { if (seq === requestSequence) loading.value = false; }
}
async function transfer(direction: "upload" | "download", entry?: FileRow) {
  const seq = requestSequence;
  const parent = direction === "download" && entry ? entry.parent : destination.value;
  error.value = "";
  try {
    let localPath: string | null;
    let name: string;
    if (direction === "upload") {
      const picked = await open({ title: "选择上传文件", multiple: false, directory: false });
      if (!picked || Array.isArray(picked)) return;
      localPath = picked; name = picked.split(/[\\/]/).pop()!;
    } else {
      if (!entry || entry.isDir) return;
      name = entry.name; localPath = await save({ title: "保存下载文件", defaultPath: entry.name });
      if (!localPath) return;
    }
    if (disposed || seq !== requestSequence) return;
    let overwrite = direction === "download";
    const remotePath = remoteJoin(parent, name);
    if (direction === "upload") {
      const siblings = parent === path.value ? entries.value : expanded.get(parent)?.entries ??
        (await remoteInvoke<DirectoryListing>("sftp_list", { sessionId: props.sessionId, path: parent })).entries;
      if (disposed || seq !== requestSequence) return;
      if (siblings.some(e => e.name === name)) {
        if (!window.confirm(`远程文件“${remotePath}”已存在，确定覆盖？`)) return;
        overwrite = true;
      }
    }
    const transferId = uuid();
    transfers.value.unshift({ sessionId: props.sessionId, transferId, transferred: 0, total: entry?.size || 0, state: "running", name });
    try {
      await remoteInvoke("sftp_transfer", { sessionId: props.sessionId, transferId, direction, remotePath, localPath, overwrite });
      if (direction === "upload") await refreshParent(parent, seq);
    } catch (e) {
      const task = transfers.value.find(t => t.transferId === transferId);
      if (task && task.state === "running") { task.state = "failed"; task.message = String(e); }
      error.value = String(e);
    }
  } catch (e) { error.value = String(e); }
}
function startAction(operation: "mkdir" | "rename" | "remove") {
  if (operation !== "mkdir" && !current.value) return;
  error.value = "";
  action.value = { operation, entry: current.value, parent: operation === "mkdir" ? destination.value : current.value!.parent };
  actionValue.value = operation === "rename" ? current.value!.name : "";
}
async function submitAction() {
  const intent = action.value; if (!intent || actionBusy.value) return;
  const seq = requestSequence;
  actionBusy.value = true; error.value = "";
  try {
    const operation = intent.operation === "remove" ? (intent.entry!.isDir ? "removeDir" : "removeFile") : intent.operation;
    const source = remoteJoin(intent.parent, intent.operation === "mkdir" ? actionValue.value : intent.entry!.name);
    await remoteInvoke("sftp_mutate", { sessionId: props.sessionId, operation, path: source, target: intent.operation === "rename" ? remoteJoin(intent.parent, actionValue.value) : null });
    action.value = null;
    await refreshParent(intent.parent, seq);
  } catch (e) { error.value = String(e); }
  finally { actionBusy.value = false; }
}
async function cancel(id: string) { try { await remoteInvoke("transfer_cancel", { transferId: id }); } catch (e) { error.value = String(e); } }
onMounted(async () => {
  try {
    unlisten = await listen<TransferEvent>("milierx-transfer", ({ payload }) => {
      if (payload.sessionId !== props.sessionId || disposed) return;
      const task = transfers.value.find(t => t.transferId === payload.transferId);
      if (task) Object.assign(task, payload);
    });
    if (disposed) { unlisten(); return; }
    if (requestSequence !== 0) return;
    if (initialPath !== "." && !initialPath.startsWith("/")) {
      error.value = "默认 SFTP 目录应为以 / 开头的绝对路径。";
      return;
    }
    await load(initialPath);
  } catch (e) { if (!disposed) error.value = String(e); }
});
onBeforeUnmount(() => { disposed = true; unlisten?.(); });
</script>

<template>
  <section class="relative flex h-full min-h-0 min-w-0 flex-col bg-background text-xs" aria-label="SFTP 文件管理">
    <div class="flex shrink-0 items-center gap-0.5 border-b px-2 py-1.5">
      <button class="sftp-icon" aria-label="目录树" title="目录树" :aria-pressed="tree" @click="tree = true"><FolderTree /></button>
      <button class="sftp-icon" aria-label="列表视图" title="列表视图" :aria-pressed="!tree" @click="tree = false"><List /></button>
      <span class="mx-auto h-4 border-r"></span>
      <button class="sftp-icon" title="上传文件" :disabled="loading || !path" @click="transfer('upload')"><Upload /></button>
      <button class="sftp-icon" title="下载文件" :disabled="loading || !current || current.isDir" @click="transfer('download', current)"><Download /></button>
      <button class="sftp-icon" title="新建文件夹" :disabled="loading || !path" @click="startAction('mkdir')"><FolderPlus /></button>
      <button class="sftp-icon" title="重命名" :disabled="loading || !current" @click="startAction('rename')"><Pencil /></button>
      <button class="sftp-icon hover:text-destructive" title="删除选中项" :disabled="loading || !current" @click="startAction('remove')"><Trash2 /></button>
    </div>
    <form class="flex shrink-0 items-center gap-0.5 px-2 pt-2" @submit.prevent="load(pathInput)">
      <button type="button" title="主目录" class="sftp-icon" @click="load('.')"><House /></button>
      <button type="button" title="上级目录" class="sftp-icon" :disabled="!path || path === '/'" @click="load(remoteParent(path))"><ArrowUp /></button>
      <input v-model="pathInput" aria-label="远程路径" title="输入路径后按 Enter 跳转" class="h-7 min-w-0 flex-1 rounded border bg-muted/30 px-2 font-mono" @keydown.esc="pathInput = path || initialPath" />
      <button type="submit" title="刷新目录" class="sftp-icon"><RefreshCw :class="{ 'animate-spin': loading }" /></button>
    </form>
    <label class="mx-2 my-1.5 flex h-7 shrink-0 items-center gap-1.5 rounded border bg-muted/20 px-2 text-muted-foreground focus-within:border-primary">
      <Search class="size-3.5 shrink-0" /><input v-model="search" type="search" aria-label="筛选文件" :placeholder="tree ? '筛选已展开的文件' : '筛选文件'" class="min-w-0 flex-1 bg-transparent text-foreground outline-none" />
      <span class="shrink-0 text-[10px] tabular-nums">{{ filtered.length }} 项</span>
    </label>
    <div v-if="error && !action" role="alert" class="max-h-[45%] overflow-y-auto break-all border-b border-destructive/20 bg-destructive/5 p-2 text-xs text-destructive">
      {{ error }}
      <button v-if="!path" type="button" class="mt-2 block rounded border bg-background px-2 py-1 text-foreground hover:bg-muted" @click="load('.')">打开主目录</button>
    </div>
    <div class="min-h-0 flex-1 overflow-auto border-t py-1" :aria-busy="loading" @click.self="selected = null">
      <div v-if="!tree" class="sticky top-0 flex justify-between bg-muted px-3 py-1.5 text-muted-foreground"><span>名称</span><span>大小</span></div>
      <div v-for="row in filtered" :key="row.path" :data-file-path="row.path" class="file-row" :class="{ 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300': selected === row.path }" :style="{ paddingLeft: (tree ? 4 + Math.min(7, row.depth) * 14 : 10) + 'px' }">
        <template v-if="tree">
          <button v-if="row.isDir" class="grid size-5 shrink-0 place-items-center rounded hover:bg-muted" :aria-expanded="expanded.has(row.path)" :aria-label="(expanded.has(row.path) ? '折叠 ' : '展开 ') + row.name" @click="toggle(row.path)">
            <LoaderCircle v-if="expanded.has(row.path) && !expanded.get(row.path)?.entries" class="size-3 animate-spin" />
            <ChevronRight v-else class="size-3.5" :class="{ 'rotate-90': expanded.has(row.path) }" />
          </button>
          <span v-else class="w-5 shrink-0"></span>
        </template>
        <button type="button" class="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-1 pr-2 text-left" :title="row.path + ' · ' + date(row.modified)" :aria-pressed="selected === row.path"
          @click="selected = selected === row.path ? null : row.path"
          @dblclick="row.isDir ? load(row.path) : transfer('download', row)"
          @keydown.enter.prevent="row.isDir ? load(row.path) : (selected = row.path)"
          @keydown.right.prevent="tree && row.isDir && !expanded.has(row.path) && expand(row.path)"
          @keydown.left.prevent="tree && row.isDir && collapse(row.path)">
          <component :is="row.isDir ? tree && expanded.has(row.path) ? FolderOpen : Folder : File" class="size-4 shrink-0" :class="row.isDir ? 'fill-amber-300/75 text-amber-500 dark:text-amber-400' : 'text-muted-foreground'" />
          <span class="truncate">{{ row.name }}{{ row.isSymlink ? ' ↗' : '' }}</span>
          <span v-if="!tree" class="ml-auto whitespace-nowrap text-[11px] text-muted-foreground">{{ row.isDir ? '—' : bytes(row.size) }}</span>
          <span v-else-if="expanded.get(row.path)?.entries?.length === 0" class="ml-auto text-[11px] text-muted-foreground">空</span>
        </button>
      </div>
      <p v-if="!loading && !filtered.length && !error" class="p-8 text-center text-xs text-muted-foreground">{{ search ? '没有匹配的文件' : '目录为空' }}</p>
    </div>
    <p v-if="tree && current" class="shrink-0 truncate border-t px-2 py-1 text-[11px] text-muted-foreground" :title="destination">上传和新建至 {{ destination }}</p>
    <div v-if="transfers.length" class="max-h-40 shrink-0 overflow-auto border-t bg-muted/20">
      <div v-for="task in transfers.slice(0, 8)" :key="task.transferId" class="border-b border-border/40 px-3 py-2 text-[11px]">
        <div class="flex items-center gap-2"><span class="min-w-0 flex-1 truncate">{{ task.name }}</span><span :class="task.state === 'failed' ? 'text-destructive' : 'text-muted-foreground'">{{ { running: '传输中', completed: '已完成', canceled: '已取消', failed: '失败' }[task.state] }}</span><button v-if="task.state === 'running'" title="取消传输" @click="cancel(task.transferId)"><X class="h-3 w-3" /></button></div>
        <progress class="mt-1 h-1 w-full accent-primary" :value="task.transferred" :max="task.total || 1" /><span class="text-muted-foreground">{{ bytes(task.transferred) }} / {{ bytes(task.total) }}</span>
        <p v-if="task.message" class="break-all text-destructive">{{ task.message }}</p>
      </div>
    </div>
    <div v-if="action" class="absolute inset-0 z-10 flex items-center justify-center bg-background/90 p-5">
      <form role="dialog" aria-modal="true" aria-label="远程文件操作" class="w-full rounded-xl border bg-background p-4 shadow-xl" @submit.prevent="submitAction">
        <h3 class="mb-3 text-sm font-semibold">{{ { mkdir: '新建文件夹', rename: '重命名', remove: '确认删除' }[action.operation] }}</h3>
        <p v-if="action.operation === 'remove'" class="mb-4 break-all text-xs text-muted-foreground">删除 {{ action.entry?.path }}？{{ action.entry?.isDir ? '仅支持删除空目录。' : '此操作不可撤销。' }}</p>
        <p v-else class="mb-2 break-all text-xs text-muted-foreground">{{ action.parent }}</p>
        <input v-if="action.operation !== 'remove'" v-model="actionValue" aria-label="新名称" required autofocus class="mb-4 h-9 w-full rounded border bg-muted/30 px-2 text-xs" />
        <p v-if="error" role="alert" class="mb-3 break-all text-xs text-destructive">{{ error }}</p>
        <div class="flex justify-end gap-2"><button type="button" class="rounded border px-3 py-1.5 text-xs" :disabled="actionBusy" @click="action = null">取消</button><button class="rounded bg-primary px-3 py-1.5 text-xs text-primary-foreground" :disabled="actionBusy">{{ actionBusy ? '处理中…' : '确认' }}</button></div>
      </form>
    </div>
  </section>
</template>

<style scoped>
@reference "../../styles/globals.css";
.sftp-icon { display: grid; place-items: center; width: 28px; height: 28px; border-radius: 5px; }
.sftp-icon svg { width: 15px; height: 15px; }
.sftp-icon:enabled:hover, .file-row:hover { background: var(--muted); }
.sftp-icon[aria-pressed="true"] { @apply bg-emerald-500/10 text-emerald-700 dark:text-emerald-300; }
.sftp-icon:disabled { opacity: .35; cursor: default; }
.file-row { display: flex; align-items: center; min-width: 0; margin: 0 4px; border-radius: 4px; }
</style>
